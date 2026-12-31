# Streamable HTTP on localhost, protected by a bearer token.
# Replace the placeholder values in your shell; do not commit real values.
export YAHOO_EMAIL="you@yahoo.com"
export YAHOO_APP_PASSWORD="your-app-password"
export MCP_HTTP_TOKEN="choose-a-long-random-token"
node dist/cli.js --http --port 3000
# MCP endpoint: http://127.0.0.1:3000/mcp
