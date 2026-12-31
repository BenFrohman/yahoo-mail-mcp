#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, TOOL_NAMES, VERSION } from "./server.js";
import { loadConfig, errorMessage, redact } from "./config.js";
import { YahooMail } from "./mail.js";

const HELP = `yahoo-mail-mcp ${VERSION} - MCP server for Yahoo Mail over IMAP and SMTP

Usage:
  yahoo-mail-mcp                 Start the MCP server on stdio (default)
  yahoo-mail-mcp --http          Start Streamable HTTP on http://127.0.0.1:3000/mcp
  yahoo-mail-mcp check           Connect to Yahoo IMAP and list folders (read-only)
  yahoo-mail-mcp tools           Print the tool names
  yahoo-mail-mcp --version
  yahoo-mail-mcp --help

Options for --http:
  --port <n>    Port (default 3000, or PORT)
  --host <h>    Bind address (default 127.0.0.1, or HOST)

Environment:
  YAHOO_EMAIL          Yahoo Mail address (required)
  YAHOO_APP_PASSWORD   Yahoo app password, not your normal password (required)
  MCP_HTTP_TOKEN       Required bearer token for --http on a non-loopback host
`;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function authorized(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const h = req.headers.authorization ?? "";
  const got = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 5_000_000) throw new Error("Request body too large");
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function startHttp(host: string, port: number, token: string | undefined) {
  const http = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, version: VERSION }));
      return;
    }
    if (path !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (!authorized(req, token)) {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    try {
      const body = req.method === "POST" ? await readBody(req) : undefined;
      // Stateless: one server and transport per request.
      const server = createServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: redact(err instanceof Error ? err.message : String(err)) }));
    }
  });
  await new Promise<void>((resolve) => http.listen(port, host, resolve));
  return http;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(VERSION + "\n");
    return;
  }
  if (argv[0] === "tools") {
    process.stdout.write(TOOL_NAMES.join("\n") + "\n");
    return;
  }
  if (argv[0] === "check") {
    loadConfig();
    const folders = await new YahooMail().listFolders();
    process.stdout.write(`Connected. ${folders.length} folders: ${folders.map((f) => f.path).join(", ")}\n`);
    return;
  }
  if (argv.includes("--http")) {
    loadConfig();
    const host = arg("--host") ?? process.env.HOST ?? "127.0.0.1";
    const port = Number(arg("--port") ?? process.env.PORT ?? 3000);
    const token = process.env.MCP_HTTP_TOKEN || undefined;
    if (!isLoopback(host) && !token) {
      throw new Error("Refusing to listen on a non-loopback host without MCP_HTTP_TOKEN. Anyone who can reach the port could read and send your mail.");
    }
    const http = await startHttp(host, port, token);
    process.stderr.write(`yahoo-mail-mcp ${VERSION} Streamable HTTP listening on http://${host}:${port}/mcp${token ? " (bearer token required)" : ""}\n`);
    const stop = () => http.close(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }
  loadConfig();
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((err) => {
    process.stderr.write(`yahoo-mail-mcp: ${errorMessage(err)}\n`);
    process.exit(1);
  });
}
