import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Mailbox, MockImapServer, MockSmtpServer, makeMessage } from "./mock-servers.ts";
import { loadConfig, redact } from "../src/config.ts";
import { parseReferences } from "../src/mime.ts";

const USER = "tester@example.invalid";
const PASS = "abcdefghijklmnop";

let box: Mailbox;
let imap: MockImapServer;
let smtp: MockSmtpServer;
let client: Client;

function seed() {
  if (!box) box = new Mailbox();
  // Reset in place: the mock server holds a reference to this Mailbox.
  const fresh = new Mailbox();
  box.folders.clear();
  for (const [k, v] of fresh.folders) box.folders.set(k, v);
  box.commands.length = 0;
  box.add("INBOX", makeMessage({ from: "Alice <alice@example.com>", to: USER, subject: "Project kickoff", body: "Let's start.", id: "<a1@example.com>", date: "Tue, 01 Dec 2026 10:00:00 +0000" }), [], new Date("2026-12-01T10:00:00Z"));
  box.add("INBOX", makeMessage({ from: "Bob <bob@example.com>", to: USER, subject: "Lunch?", body: "Noon works.", id: "<b1@example.com>" }), ["\\Seen"], new Date("2026-12-05T10:00:00Z"));
  box.add("INBOX", makeMessage({ from: "Alice <alice@example.com>", to: USER, subject: "Re: Project kickoff", body: "Following up.", id: "<a2@example.com>", date: "Thu, 03 Dec 2026 10:00:00 +0000", inReplyTo: "<a1@example.com>", references: ["<a1@example.com>"] }), [], new Date("2026-12-03T10:00:00Z"));
  box.add("Sent", makeMessage({ from: USER, to: "Alice <alice@example.com>", subject: "Re: Project kickoff", body: "Sounds good.", id: "<a3@example.com>", date: "Fri, 04 Dec 2026 10:00:00 +0000", inReplyTo: "<a2@example.com>", references: ["<a1@example.com>", "<a2@example.com>"] }), ["\\Seen"], new Date("2026-12-04T10:00:00Z"));
  box.add("INBOX", makeMessage({ from: "Carol <carol@example.com>", to: USER, subject: "Invoice", body: "Attached.", id: "<c1@example.com>" }), ["\\Seen"], new Date("2026-11-20T10:00:00Z"));
  box.add("Trash", makeMessage({ from: "Spam <spam@example.com>", to: USER, subject: "Old", body: "bye", id: "<t1@example.com>" }), ["\\Seen"]);
}

function envFor(): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    YAHOO_EMAIL: USER,
    YAHOO_APP_PASSWORD: PASS,
    YAHOO_IMAP_HOST: "127.0.0.1",
    YAHOO_IMAP_PORT: String(imap.port),
    YAHOO_IMAP_SECURE: "0",
    YAHOO_SMTP_HOST: "127.0.0.1",
    YAHOO_SMTP_PORT: String(smtp.port),
    YAHOO_SMTP_SECURE: "0",
    YAHOO_ALLOW_INSECURE_LOCAL: "1",
  };
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const res: any = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? "";
  return { isError: !!res.isError, text, json: res.isError ? null : JSON.parse(text) };
}

before(async () => {
  seed();
  imap = new MockImapServer(box, USER, PASS);
  smtp = new MockSmtpServer(USER, PASS);
  await imap.listen();
  await smtp.listen();
  // The mock servers are shared; rebind the box object in place by proxying.
  client = new Client({ name: "test", version: "0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/cli.js"], env: envFor(), stderr: "pipe" });
  await client.connect(transport);
});

after(async () => {
  await client.close();
  await imap.close();
  await smtp.close();
});

beforeEach(() => {
  // Reset folder contents in place so the running mock sees fresh data.
  seed();
  smtp.received.length = 0;
});

test("lists the ten tools with safety annotations", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["create_draft", "get_thread", "list_folders", "mark_read", "mark_unread", "move_to_folder", "read_email", "search_emails", "send_email", "trash_email"]);
  const send = tools.find((t) => t.name === "send_email")!;
  assert.equal(send.annotations?.destructiveHint, true);
  assert.match(send.description ?? "", /immediately/);
  const trash = tools.find((t) => t.name === "trash_email")!;
  assert.equal(trash.annotations?.destructiveHint, true);
  assert.equal(tools.find((t) => t.name === "search_emails")!.annotations?.readOnlyHint, true);
});

test("list_folders reports special-use roles", async () => {
  const r = await call("list_folders");
  assert.equal(r.isError, false, r.text);
  const paths = r.json.folders.map((f: any) => f.path).sort();
  assert.deepEqual(paths, ["Archive", "Draft", "INBOX", "Sent", "Trash"]);
  assert.equal(r.json.folders.find((f: any) => f.path === "Draft").specialUse, "\\Drafts");
});

test("search_emails returns all inbox messages newest first", async () => {
  const r = await call("search_emails");
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.total, 4);
  assert.deepEqual(r.json.messages.map((m: any) => m.uid), [4, 3, 2, 1]);
  assert.equal(r.json.messages[0].subject, "Invoice");
});

test("search_emails filters by from, unread, since, subject and limit", async () => {
  const byFrom = await call("search_emails", { from: "alice" });
  assert.deepEqual(byFrom.json.messages.map((m: any) => m.uid).sort(), [1, 3]);
  const unread = await call("search_emails", { unread: true });
  assert.deepEqual(unread.json.messages.map((m: any) => m.uid).sort(), [1, 3]);
  const since = await call("search_emails", { since: "2026-12-02" });
  assert.deepEqual(since.json.messages.map((m: any) => m.uid).sort(), [2, 3]);
  const before = await call("search_emails", { before: "2026-12-01" });
  assert.deepEqual(before.json.messages.map((m: any) => m.uid), [4]);
  const subj = await call("search_emails", { subject: "lunch" });
  assert.equal(subj.json.messages[0].from, "Bob <bob@example.com>");
  const limited = await call("search_emails", { limit: 1 });
  assert.equal(limited.json.returned, 1);
  assert.equal(limited.json.total, 4);
  const sent = await call("search_emails", { folder: "Sent" });
  assert.equal(sent.json.total, 1);
});

test("search_emails rejects a bad date", async () => {
  const r = await call("search_emails", { since: "not-a-date" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Invalid since date/);
});

test("read_email returns the body and does not mark it read", async () => {
  const r = await call("read_email", { uid: 1 });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.subject, "Project kickoff");
  assert.match(r.json.text, /Let's start\./);
  assert.equal(r.json.messageId, "<a1@example.com>");
  assert.equal(box.folders.get("INBOX")!.messages.find((m) => m.uid === 1)!.flags.has("\\Seen"), false);
});

test("read_email with mark_seen marks it read", async () => {
  const r = await call("read_email", { uid: 1, mark_seen: true });
  assert.equal(r.isError, false, r.text);
  assert.equal(box.folders.get("INBOX")!.messages.find((m) => m.uid === 1)!.flags.has("\\Seen"), true);
});

test("read_email reports a missing UID", async () => {
  const r = await call("read_email", { uid: 999 });
  assert.equal(r.isError, true);
  assert.match(r.text, /No message with UID 999/);
});

test("get_thread groups messages across INBOX and Sent by References", async () => {
  const r = await call("get_thread", { uid: 3 });
  assert.equal(r.isError, false, r.text);
  const ids = r.json.messages.map((m: any) => m.messageId);
  assert.deepEqual(ids, ["<a1@example.com>", "<a2@example.com>", "<a3@example.com>"]);
  assert.equal(r.json.rootId, "<a1@example.com>");
});

test("mark_read and mark_unread toggle the Seen flag", async () => {
  let r = await call("mark_read", { uid: 3 });
  assert.equal(r.isError, false, r.text);
  assert.equal(box.folders.get("INBOX")!.messages.find((m) => m.uid === 3)!.flags.has("\\Seen"), true);
  r = await call("mark_unread", { uid: 3 });
  assert.equal(r.isError, false, r.text);
  assert.equal(box.folders.get("INBOX")!.messages.find((m) => m.uid === 3)!.flags.has("\\Seen"), false);
});

test("move_to_folder moves a message", async () => {
  const r = await call("move_to_folder", { uid: 2, destination: "Archive" });
  assert.equal(r.isError, false, r.text);
  assert.equal(box.folders.get("INBOX")!.messages.some((m) => m.uid === 2), false);
  assert.equal(box.folders.get("Archive")!.messages.length, 1);
});

test("trash_email moves to Trash, then deletes permanently from Trash", async () => {
  let r = await call("trash_email", { uid: 4 });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.action, "moved_to_trash");
  const trash = box.folders.get("Trash")!;
  assert.equal(trash.messages.length, 2);
  const movedUid = trash.messages.find((m) => m.raw.includes("<c1@example.com>"))!.uid;
  r = await call("trash_email", { uid: movedUid, folder: "Trash" });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.action, "deleted_permanently");
  assert.equal(trash.messages.some((m) => m.uid === movedUid), false);
});

test("create_draft appends to the Drafts folder", async () => {
  const r = await call("create_draft", { to: ["alice@example.com"], subject: "Draft subject", text: "Draft body", in_reply_to: "<a1@example.com>" });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.folder, "Draft");
  const drafts = box.folders.get("Draft")!.messages;
  assert.equal(drafts.length, 1);
  assert.match(drafts[0].raw, /Subject: Draft subject/);
  assert.match(drafts[0].raw, /In-Reply-To: <a1@example\.com>/);
  assert.equal(drafts[0].flags.has("\\Draft"), true);
  assert.equal(smtp.received.length, 0);
});

test("send_email delivers over SMTP with reply headers", async () => {
  const r = await call("send_email", { to: ["alice@example.com"], cc: ["bob@example.com"], subject: "Re: Project kickoff", text: "Reply body", in_reply_to: "a2@example.com", references: ["<a1@example.com>", "<a2@example.com>"] });
  assert.equal(r.isError, false, r.text);
  assert.equal(smtp.received.length, 1);
  const m = smtp.received[0];
  assert.equal(m.from, USER);
  assert.deepEqual(m.rcpt.sort(), ["alice@example.com", "bob@example.com"]);
  assert.match(m.data, /In-Reply-To: <a2@example\.com>/);
  assert.match(m.data, /References: <a1@example\.com> <a2@example\.com>/);
  assert.match(m.data, /Reply body/);
});

test("send_email rejects a missing recipient", async () => {
  const res: any = await client.callTool({ name: "send_email", arguments: { to: [], subject: "x" } });
  assert.equal(res.isError, true);
});

test("config requires both environment variables and strips spaces in app passwords", () => {
  assert.throws(() => loadConfig({}), /YAHOO_EMAIL, YAHOO_APP_PASSWORD/);
  assert.throws(() => loadConfig({ YAHOO_EMAIL: USER }), /YAHOO_APP_PASSWORD/);
  const c = loadConfig({ YAHOO_EMAIL: USER, YAHOO_APP_PASSWORD: "abcd efgh ijkl mnop" });
  assert.equal(c.appPassword, PASS);
  assert.equal(c.imapHost, "imap.mail.yahoo.com");
  assert.equal(c.imapPort, 993);
  assert.equal(c.smtpPort, 465);
  assert.equal(c.smtpSecure, true);
});

test("redact removes the password, its base64 form and the email", () => {
  const env = { YAHOO_EMAIL: USER, YAHOO_APP_PASSWORD: PASS };
  const b64 = Buffer.from(PASS).toString("base64");
  const out = redact(`login ${USER} failed for ${PASS} (${b64})`, env);
  assert.equal(out.includes(PASS), false);
  assert.equal(out.includes(b64), false);
  assert.equal(out.includes(USER), false);
});

test("parseReferences splits message ids", () => {
  assert.deepEqual(parseReferences("<a@x> <b@x>"), ["<a@x>", "<b@x>"]);
  assert.deepEqual(parseReferences(undefined), []);
});

function runCli(args: string[], env: Record<string, string>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const p = spawn(process.execPath, ["dist/cli.js", ...args], { env });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("CLI --help, --version and tools work without credentials", async () => {
  const help = await runCli(["--help"], { PATH: process.env.PATH! });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /YAHOO_APP_PASSWORD/);
  const v = await runCli(["--version"], { PATH: process.env.PATH! });
  assert.equal(v.stdout.trim(), "0.1.0");
  const t = await runCli(["tools"], { PATH: process.env.PATH! });
  assert.equal(t.stdout.trim().split("\n").length, 10);
});

test("CLI fails clearly and without leaking when credentials are missing", async () => {
  const r = await runCli([], { PATH: process.env.PATH! });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Missing required environment variable/);
});

test("CLI check lists folders and a wrong password is reported without the secret", async () => {
  const ok = await runCli(["check"], envFor());
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /Connected\. 5 folders/);
  const bad = await runCli(["check"], { ...envFor(), YAHOO_APP_PASSWORD: "wrongpassword123" });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /Authentication failed/);
  assert.equal(bad.stderr.includes("wrongpassword123"), false);
  assert.equal(bad.stderr.includes(USER), false);
});

test("refuses plaintext connections unless local test mode is enabled", async () => {
  const env = envFor();
  delete env.YAHOO_ALLOW_INSECURE_LOCAL;
  const r = await runCli(["check"], env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Refusing plaintext/);
});

test("Streamable HTTP serves tools and enforces the bearer token", async () => {
  const { startHttp } = await import(new URL("../../dist/cli.js", import.meta.url).href);
  process.env.YAHOO_EMAIL = USER;
  const http = await startHttp("127.0.0.1", 0, "test-token");
  const port = (http.address() as any).port;
  try {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    const noAuth = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(noAuth.status, 401);
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer test-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.result.tools.length, 10);
    const missing = await fetch(`http://127.0.0.1:${port}/nope`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise<void>((r) => http.close(() => r()));
  }
});

test("HTTP refuses a public bind without a token", async () => {
  const env = { ...envFor() };
  delete (env as any).MCP_HTTP_TOKEN;
  const r = await runCli(["--http", "--host", "0.0.0.0", "--port", "0"], env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /MCP_HTTP_TOKEN/);
});
