# Haystack MCP Server

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) server that provides tools for searching Haystack (OpenSearch) production logs.

## Prerequisites

- Node.js 18+ (uses built-in `fetch`)
- Valid Haystack SAML authentication cookies

## Installation

```bash
npm install
```

## Authentication

The server authenticates to Haystack using SAML cookies. Create a JSON file at `~/.claude/haystack-cookies.json`:

```json
{
  "security_authentication_saml1": "<your-saml-cookie-value>",
  "security_authentication": "<your-auth-cookie-value>"
}
```

To obtain these values, log into Haystack in your browser and copy the cookie values from your browser's developer tools (Application > Cookies).

> **Note:** These cookies expire periodically. If searches start failing with 401/403 errors, refresh the cookies.

## MCP Client Configuration

Add the server to your MCP client configuration:

```json
{
  "mcpServers": {
    "haystack": {
      "command": "node",
      "args": ["/path/to/haystack-mcp-server/index.js"],
      "env": {
        "HAYSTACK_URL": "https://your-haystack-instance.example.com"
      }
    }
  }
}
```

The `env` block is optional if you use `config.json` instead.

## Tools

### search_haystack

Search Haystack logs using Lucene query syntax.

| Parameter  | Required | Description |
|------------|----------|-------------|
| `query`    | Yes      | Lucene query string (e.g., `level:ERROR AND service:symxchange`) |
| `timeFrom` | No       | Start time — ISO 8601 or ES relative format (default: `now-24h`) |
| `timeTo`   | No       | End time — ISO 8601 or ES relative format (default: `now`) |
| `index`    | No       | Index pattern (default: `current-logs-production`). Use `*qa*` for QA, `*staging*` for staging. |

Returns up to 500 results sorted by timestamp (newest first).

**Example queries:**
```
level:ERROR AND service:symxchange
CommunicationException AND NOT "timeout"
kubernetes.pod_name:corelation* AND level:WARN
```

### list_haystack_indices

Lists available Haystack index patterns. Takes no parameters.

## Configuration

Create a `config.json` in the project root:

```json
{
  "haystackUrl": "https://your-haystack-instance.example.com",
  "osdVersion": "3.5.0"
}
```

Environment variables override `config.json` values:

| Variable | Config key | Default | Description |
|----------|------------|---------|-------------|
| `HAYSTACK_URL` | `haystackUrl` | *(required)* | Haystack base URL |
| `OSD_VERSION` | `osdVersion` | `3.5.0` | OpenSearch Dashboards version header |

## License

[ISC](LICENSE)
