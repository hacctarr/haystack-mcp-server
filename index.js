#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const os = require('os');

// Read configuration from config.json, with environment overrides
const CONFIG_FILE = path.join(__dirname, 'config.json');
let config = {};
try {
  config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
} catch (error) {
  // config.json is optional if environment variables are set
}

const HAYSTACK_URL = process.env.HAYSTACK_URL || config.haystackUrl;
const OSD_VERSION = process.env.OSD_VERSION || config.osdVersion || '3.5.0';
const COOKIES_FILE = path.join(os.homedir(), '.claude', 'haystack-cookies.json');

// --- Grafana datasource-proxy transport (token auth, no cookies) ----------
// The same OpenSearch log store is registered as a Grafana Elasticsearch
// datasource (haystack-prod). Reaching it through Grafana's datasource proxy
// uses a non-expiring service-account token instead of the browser-harvested
// session cookies that expire ~daily. Grafana is the DEFAULT transport when a
// token resolves; the cookie transport below is preserved untouched as a
// fallback. Force either with HAYSTACK_TRANSPORT=grafana|cookie (default auto).
const GRAFANA_URL = (process.env.GRAFANA_URL || config.grafanaUrl || 'https://example.grafana.net').replace(/\/$/, '');
const GRAFANA_DS_UID = process.env.GRAFANA_DS_UID || config.grafanaDsUid || 'ee1rhbipzx5a8f'; // haystack-prod (elasticsearch)
const GRAFANA_CONFIG_FILE = path.join(os.homedir(), '.claude', 'grafana-config-example.js');

function resolveGrafanaToken() {
  // Precedence: explicit env > haystack config.json > parsed from the shared
  // Grafana config, so the token has a single rotation point in normal use.
  if (process.env.GRAFANA_TOKEN) return process.env.GRAFANA_TOKEN;
  if (config.grafanaToken) return config.grafanaToken;
  try {
    const src = fs.readFileSync(GRAFANA_CONFIG_FILE, 'utf8');
    const match = src.match(/API_TOKEN\s*=\s*['"`](glsa_[^'"`]+)['"`]/);
    if (match) return match[1];
  } catch (error) {
    // Grafana config unreadable -- fall back to cookie transport below.
  }
  return null;
}

const GRAFANA_TOKEN = resolveGrafanaToken();
const TRANSPORT = (process.env.HAYSTACK_TRANSPORT || 'auto').toLowerCase();
const USE_GRAFANA = TRANSPORT === 'grafana' || (TRANSPORT === 'auto' && !!GRAFANA_TOKEN);

if (!HAYSTACK_URL && !USE_GRAFANA) {
  console.error('Error: HAYSTACK_URL must be set via environment variable or haystackUrl in config.json');
  process.exit(1);
}

// --- Diagnostics: help the calling model understand + recover from failures --
// Every failure path returns actionable guidance, not just a raw status, so the
// caller knows WHAT broke and HOW to fix it (auth vs network vs upstream vs a
// silent false-zero) instead of guessing or reporting "no results" incorrectly.

const TRANSPORT_RECOVERY = {
  grafana:
    'Active transport: grafana-token. If this is an auth failure, the Grafana ' +
    'service-account token is likely revoked/rotated or lacks datasource access — ' +
    'update API_TOKEN in ~/.claude/grafana-config-example.js, OR set ' +
    'HAYSTACK_TRANSPORT=cookie to use the cookie fallback, then restart Claude Code.',
  cookie:
    'Active transport: cookie. If this is an auth failure (401), the session ' +
    'cookies expired — run ./scripts/haystack-cookies.sh (or --login for a full ' +
    'Entra re-auth). Cookies are re-read per request, so no restart is needed.',
};

function classifyHttpStatus(status) {
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 500) return 'UPSTREAM';
  return 'HTTP';
}

async function grafanaHttpError(prefix, response) {
  let detail = '';
  try { detail = (await response.text()).slice(0, 500); } catch { detail = '(could not read response body)'; }
  const hint = {
    AUTH: 'Grafana rejected the service-account token (revoked, rotated, or missing datasource access). ',
    UPSTREAM: 'Grafana proxy or the OpenSearch datasource is unavailable; likely transient — retry shortly. ',
    NOT_FOUND: `Datasource uid "${GRAFANA_DS_UID}" was not found in Grafana; verify GRAFANA_DS_UID. `,
    RATE_LIMIT: 'Grafana is rate-limiting; back off and retry. ',
  }[classifyHttpStatus(response.status)] || '';
  return new Error(`${prefix} [${response.status} ${response.statusText}]: ${hint}${detail}`);
}

// A zero-hit result is HTTP 200 but can be a false negative. Return guidance so
// the caller verifies coverage before reporting "no matching logs exist".
function zeroHitAdvisory(results, index) {
  const total = results && results.hits && results.hits.total;
  const count = (total && typeof total === 'object') ? total.value : total;
  if (count !== 0) return null;

  const idx = index || '*logs-production*';
  const shortRetention = /current-logs|hot-logs/.test(idx);
  return [
    'ADVISORY: 0 hits. This may be a REAL zero or a FALSE zero — verify before concluding no matching logs exist:',
    `- Index/retention: searched "${idx}". ` + (shortRetention
      ? 'This is a SHORT-RETENTION index (~24h) and FALSE-ZEROS any window older than ~1 day. Re-run with "*logs-production*".'
      : 'For prod use "*logs-production*" (full retention across warm indices); "current-logs-*"/"hot-logs-*" only cover ~24h.'),
    '- Field names: an unmatched field yields a silent 0 (e.g. wrong service/namespace field). Try a broader query first, then narrow.',
    '- Time window: widen timeFrom/timeTo; the event may fall outside the range.',
    '- Environment: prod vs "*qa*" / "*staging*".',
  ].join('\n');
}

// Turn any thrown error into caller-facing text: surface the undici network
// cause (otherwise just "fetch failed"), then append transport recovery steps.
function buildErrorText(error) {
  let msg = error && error.message ? error.message : String(error);
  const cause = error && error.cause;
  if (cause && (cause.code || cause.message)) {
    msg += ` (cause: ${cause.code || cause.message})`;
  }
  const networky = /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(msg);
  const lines = [`Error: ${msg}`, '', (USE_GRAFANA ? TRANSPORT_RECOVERY.grafana : TRANSPORT_RECOVERY.cookie)];
  if (networky) {
    lines.push(
      `Reachability: could not reach ${USE_GRAFANA ? GRAFANA_URL : HAYSTACK_URL}. ` +
      'Check VPN/Netskope connectivity and DNS. This is an environment issue, not a query problem — do not retry the query with different terms.'
    );
  }
  return lines.join('\n');
}

// MCP Protocol imports
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');

class HaystackServer {
  constructor() {
    this.server = new Server(
      {
        name: 'haystack-mcp-server',
        version: '1.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupHandlers();
    this.server.onerror = (error) => console.error('[MCP Error]', error);
    process.on('SIGINT', async () => {
      await this.server.close();
      process.exit(0);
    });
  }

  readCookies() {
    try {
      const cookieData = fs.readFileSync(COOKIES_FILE, 'utf8');
      const cookies = JSON.parse(cookieData);
      return {
        saml: cookies.security_authentication_saml1,
        auth: cookies.security_authentication
      };
    } catch (error) {
      throw new Error(`Failed to read cookies from ${COOKIES_FILE}: ${error.message}`);
    }
  }

  async makeRequest(url, options = {}) {
    const cookies = this.readCookies();
    const cookie = `security_authentication_saml1=${cookies.saml}; security_authentication=${cookies.auth}`;

    return fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'osd-version': OSD_VERSION,
        'osd-xsrf': 'osd-fetch',
        'Cookie': cookie,
        ...options.headers,
      },
    });
  }

  async searchHaystack(query, timeRange = {}, index = '*logs-production*') {
    // DEFAULT IS *logs-production* (full retention), NOT current-logs-production.
    // current-logs-production only holds ~24h and FALSE-ZEROS any query older than ~1 day
    // (it also covers fewer shards). *logs-production* (leading + trailing wildcard) reaches
    // back across warm indices. For non-prod: '*qa*', '*staging*'.

    // Build time filter
    const timeFilter = {
      range: {
        '@timestamp': {
          gte: timeRange.gte || 'now-24h',
          lte: timeRange.lte || 'now',
          format: 'strict_date_optional_time'
        }
      }
    };

    // Build search body with Lucene query_string syntax
    const searchBody = {
      query: {
        bool: {
          must: [
            {
              query_string: {
                query: query,
                analyze_wildcard: true,
                default_field: '*'
              }
            }
          ],
          filter: [timeFilter]
        }
      },
      size: 500,
      sort: [{ '@timestamp': { order: 'desc' } }]
    };

    // Grafana datasource-proxy transport: same searchBody, shipped as an
    // Elasticsearch _msearch through Grafana's token-authenticated proxy.
    if (USE_GRAFANA) {
      return this.grafanaSearch(index, searchBody);
    }

    // Cookie transport (fallback): wrap in the OpenSearch Dashboards API format.
    const dashboardSearchBody = {
      params: {
        index: index,
        body: searchBody
      }
    };

    const response = await this.makeRequest(
      `${HAYSTACK_URL}/_dashboards/internal/search/opensearch-with-long-numerals`,
      {
        method: 'POST',
        body: JSON.stringify(dashboardSearchBody),
      }
    );

    if (!response.ok) {
      let detail = '';
      try {
        const body = await response.text();
        const parsed = JSON.parse(body);
        detail = parsed.message || body.slice(0, 500);
      } catch { detail = '(could not read response body)'; }
      throw new Error(`Haystack search failed: ${response.status} ${response.statusText} -- ${detail}`);
    }

    const data = await response.json();
    return data.rawResponse;
  }

  async grafanaSearch(index, searchBody) {
    // Elasticsearch _msearch: ndjson header line (index selector) + query line.
    const ndjson =
      JSON.stringify({ index, ignore_unavailable: true }) + '\n' +
      JSON.stringify(searchBody) + '\n';

    const response = await fetch(
      `${GRAFANA_URL}/api/datasources/proxy/uid/${GRAFANA_DS_UID}/_msearch`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${GRAFANA_TOKEN}`,
          'Content-Type': 'application/x-ndjson',
        },
        body: ndjson,
      }
    );

    if (!response.ok) {
      throw await grafanaHttpError('Grafana proxy search failed', response);
    }

    const data = await response.json();
    if (data.error) {
      throw new Error(`Grafana proxy error: ${JSON.stringify(data.error).slice(0, 400)}`);
    }
    // _msearch returns one response per query line; we send exactly one.
    const result = data.responses && data.responses[0];
    if (result && result.error) {
      throw new Error(`OpenSearch query error: ${JSON.stringify(result.error).slice(0, 400)}`);
    }
    // Same shape as the Dashboards API's rawResponse (hits/total/aggregations).
    return result;
  }

  async grafanaListIndices() {
    // Aliases are the stable "index pattern" analog (e.g. current-logs-production).
    const response = await fetch(
      `${GRAFANA_URL}/api/datasources/proxy/uid/${GRAFANA_DS_UID}/_cat/aliases/*logs*?format=json&h=alias`,
      {
        headers: { 'Authorization': `Bearer ${GRAFANA_TOKEN}` },
      }
    );

    if (!response.ok) {
      throw await grafanaHttpError('Grafana proxy list-indices failed', response);
    }

    const rows = await response.json();
    const seen = new Set();
    const patterns = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const title = row.alias;
      if (title && !seen.has(title)) {
        seen.add(title);
        patterns.push({ attributes: { title } });
      }
    }
    return patterns;
  }

  async listIndices() {
    if (USE_GRAFANA) {
      return this.grafanaListIndices();
    }

    const response = await this.makeRequest(
      `${HAYSTACK_URL}/_dashboards/api/saved_objects/_find?type=index-pattern&fields=title&per_page=50`,
      {
        method: 'GET',
      }
    );

    if (!response.ok) {
      let detail = '';
      try {
        const body = await response.text();
        const parsed = JSON.parse(body);
        detail = parsed.message || body.slice(0, 500);
      } catch { detail = '(could not read response body)'; }
      throw new Error(`Failed to list indices: ${response.status} ${response.statusText} -- ${detail}`);
    }

    const data = await response.json();
    return data.saved_objects || [];
  }

  setupHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'search_haystack',
          description: 'Search Haystack logs using Lucene query syntax. Supports time ranges, field filtering, and index selection.',
          inputSchema: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                description: 'Lucene query string (e.g., "level:ERROR AND service:symxchange", "CommunicationException", etc.)'
              },
              timeFrom: {
                type: 'string',
                description: 'Start time in ISO 8601 format or Elasticsearch relative format (e.g., "now-24h", "2025-11-03T00:00:00Z")'
              },
              timeTo: {
                type: 'string',
                description: 'End time in ISO 8601 format or Elasticsearch relative format (e.g., "now", "2025-11-03T23:59:59Z")'
              },
              index: {
                type: 'string',
                description: 'Index pattern to search. DEFAULT is "*logs-production*" (full retention across warm indices). DO NOT use "current-logs-production" for anything older than ~24h — it only holds ~1 day and returns FALSE ZEROS for prior dates. Use "*qa*" for QA, "*staging*" for staging.'
              }
            },
            required: ['query']
          }
        },
        {
          name: 'list_haystack_indices',
          description: 'List available Haystack index patterns',
          inputSchema: {
            type: 'object',
            properties: {}
          }
        }
      ]
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        if (request.params.name === 'search_haystack') {
          const { query, timeFrom, timeTo, index } = request.params.arguments;

          const timeRange = {};
          if (timeFrom) timeRange.gte = timeFrom;
          if (timeTo) timeRange.lte = timeTo;

          const results = await this.searchHaystack(query, timeRange, index);

          const content = [];
          // Prepend a false-zero advisory when the search returned nothing, so
          // the caller verifies coverage instead of reporting a silent 0.
          const advisory = zeroHitAdvisory(results, index);
          if (advisory) content.push({ type: 'text', text: advisory });
          content.push({ type: 'text', text: JSON.stringify(results, null, 2) });

          return { content };
        } else if (request.params.name === 'list_haystack_indices') {
          const indices = await this.listIndices();

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(indices, null, 2)
              }
            ]
          };
        } else {
          throw new Error(`Unknown tool: ${request.params.name}`);
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: buildErrorText(error)
            }
          ],
          isError: true
        };
      }
    });
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error(
      `Haystack MCP server running on stdio (transport: ${USE_GRAFANA ? `grafana-token ds=${GRAFANA_DS_UID}` : 'cookie'})`
    );
  }
}

const server = new HaystackServer();
server.run().catch(console.error);
