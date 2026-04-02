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

if (!HAYSTACK_URL) {
  console.error('Error: HAYSTACK_URL must be set via environment variable or haystackUrl in config.json');
  process.exit(1);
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

  async searchHaystack(query, timeRange = {}, index = 'current-logs-production') {
    // index can be: 'current-logs-production', '*qa*', '*staging*', etc.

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

    // Wrap in dashboard API format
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

  async listIndices() {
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
                description: 'Index pattern to search (default: "current-logs-production"). Use "*qa*" for QA environments, "*staging*" for staging.'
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

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(results, null, 2)
              }
            ]
          };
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
              text: `Error: ${error.message}`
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
    console.error('Haystack MCP server running on stdio');
  }
}

const server = new HaystackServer();
server.run().catch(console.error);
