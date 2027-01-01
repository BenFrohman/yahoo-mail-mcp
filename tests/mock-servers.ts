// Local mock IMAP and SMTP servers for tests. No network calls leave the machine.
import net from "node:net";
import type { AddressInfo } from "node:net";

export interface MockMessage {
  uid: number;
  raw: string;
  flags: Set<string>;
  date: Date;
}

export interface MockFolder {
  messages: MockMessage[];
  nextUid: number;
  specialUse?: string;
}

export class Mailbox {
  folders = new Map<string, MockFolder>();
  commands: string[] = [];
  constructor() {
    this.folders.set("INBOX", { messages: [], nextUid: 1 });
    this.folders.set("Sent", { messages: [], nextUid: 1, specialUse: "\\Sent" });
    this.folders.set("Draft", { messages: [], nextUid: 1, specialUse: "\\Drafts" });
    this.folders.set("Trash", { messages: [], nextUid: 1, specialUse: "\\Trash" });
    this.folders.set("Archive", { messages: [], nextUid: 1, specialUse: "\\Archive" });
  }
  add(folder: string, raw: string, flags: string[] = [], date = new Date("2026-12-01T12:00:00Z")): number {
    const f = this.folders.get(folder)!;
    const uid = f.nextUid++;
    f.messages.push({ uid, raw: raw.replace(/\r?\n/g, "\r\n"), flags: new Set(flags), date });
    return uid;
  }
}

export function makeMessage(o: { from: string; to: string; subject: string; body: string; id: string; inReplyTo?: string; references?: string[]; date?: string }): string {
  const lines = [
    `From: ${o.from}`,
    `To: ${o.to}`,
    `Subject: ${o.subject}`,
    `Date: ${o.date ?? "Tue, 01 Dec 2026 12:00:00 +0000"}`,
    `Message-ID: ${o.id}`,
  ];
  if (o.inReplyTo) lines.push(`In-Reply-To: ${o.inReplyTo}`);
  if (o.references) lines.push(`References: ${o.references.join(" ")}`);
  lines.push("MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", o.body, "");
  return lines.join("\r\n");
}

function headerValue(raw: string, name: string): string {
  const head = raw.split("\r\n\r\n")[0].replace(/\r\n[ \t]+/g, " ");
  const re = new RegExp(`^${name}:[ \\t]*(.*)$`, "im");
  return re.exec(head)?.[1] ?? "";
}

function bodyText(raw: string): string {
  return raw.split("\r\n\r\n").slice(1).join("\r\n\r\n");
}

// Tokenize an IMAP command line into strings, lists and literals placeholders.
type Tok = string | Tok[];
function tokenize(line: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const parseList = (): Tok[] => {
    const list: Tok[] = [];
    i++; // (
    while (i < line.length && line[i] !== ")") {
      if (line[i] === " ") { i++; continue; }
      list.push(parseOne());
    }
    i++; // )
    return list;
  };
  const parseOne = (): Tok => {
    if (line[i] === "(") return parseList();
    if (line[i] === '"') {
      let s = "";
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\") i++;
        s += line[i++];
      }
      i++;
      return s;
    }
    let s = "";
    while (i < line.length && line[i] !== " " && line[i] !== ")" && line[i] !== "(") s += line[i++];
    return s;
  };
  while (i < line.length) {
    if (line[i] === " ") { i++; continue; }
    out.push(parseOne());
  }
  return out;
}

function expandSet(set: string, all: number[]): number[] {
  const max = all.length ? Math.max(...all) : 0;
  const res = new Set<number>();
  for (const part of set.split(",")) {
    const [a, b] = part.split(":");
    const lo = a === "*" ? max : Number(a);
    const hi = b === undefined ? lo : b === "*" ? max : Number(b);
    for (const u of all) if (u >= Math.min(lo, hi) && u <= Math.max(lo, hi)) res.add(u);
  }
  return [...res];
}

function monthDay(d: Date): number {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function parseImapDate(s: string): number {
  return monthDay(new Date(s));
}

export class MockImapServer {
  server: net.Server;
  port = 0;
  box: Mailbox;
  user: string;
  pass: string;
  constructor(box: Mailbox, user: string, pass: string) {
    this.box = box;
    this.user = user;
    this.pass = pass;
    this.server = net.createServer((sock) => this.handle(sock));
  }
  async listen(): Promise<number> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
    return this.port;
  }
  async close() {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private handle(sock: net.Socket) {
    let buf = Buffer.alloc(0);
    let selected: string | null = null;
    let pendingLiteral: { line: string; size: number } | null = null;
    const send = (s: string | Buffer) => sock.write(s);
    send("* OK [CAPABILITY IMAP4rev1 MOVE UIDPLUS SPECIAL-USE] mock ready\r\n");

    const respond = (tag: string, cmd: string, args: Tok[], literal: Buffer | null) => {
      const C = cmd.toUpperCase();
      const folder = () => this.box.folders.get(selected!)!;
      if (C === "CAPABILITY") {
        send("* CAPABILITY IMAP4rev1 MOVE UIDPLUS SPECIAL-USE\r\n");
        return send(`${tag} OK CAPABILITY done\r\n`);
      }
      if (C === "ID") {
        send('* ID ("name" "mock")\r\n');
        return send(`${tag} OK ID done\r\n`);
      }
      if (C === "LOGIN") {
        const [u, p] = args as string[];
        if (u === this.user && p === this.pass) return send(`${tag} OK LOGIN done\r\n`);
        return send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
      }
      if (C === "AUTHENTICATE") return send(`${tag} NO unsupported\r\n`);
      if (C === "NAMESPACE") {
        send('* NAMESPACE (("" "/")) NIL NIL\r\n');
        return send(`${tag} OK NAMESPACE done\r\n`);
      }
      if ((C === "LIST" || C === "LSUB") && args[1] === "") {
        send(`* ${C} (\Noselect) "/" ""\r\n`);
        return send(`${tag} OK LIST done\r\n`);
      }
      if (C === "LIST" || C === "LSUB") {
        for (const [name, f] of this.box.folders) {
          const flags = f.specialUse ? `(${f.specialUse})` : "()";
          send(`* ${C} ${flags} "/" "${name}"\r\n`);
        }
        return send(`${tag} OK LIST done\r\n`);
      }
      if (C === "SELECT" || C === "EXAMINE") {
        const name = args[0] as string;
        const f = this.box.folders.get(name);
        if (!f) return send(`${tag} NO [NONEXISTENT] no such folder\r\n`);
        selected = name;
        send(`* ${f.messages.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT ${f.nextUid}] ok\r\n* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)\r\n`);
        return send(`${tag} OK [READ-WRITE] selected\r\n`);
      }
      if (C === "CLOSE" || C === "UNSELECT") {
        selected = null;
        return send(`${tag} OK closed\r\n`);
      }
      if (C === "LOGOUT") {
        send("* BYE bye\r\n");
        send(`${tag} OK LOGOUT\r\n`);
        sock.end();
        return;
      }
      if (C === "NOOP") return send(`${tag} OK NOOP\r\n`);
      if (C === "APPEND") {
        const name = args[0] as string;
        const f = this.box.folders.get(name);
        if (!f || !literal) return send(`${tag} NO append failed\r\n`);
        const flagsTok = args.find((a) => Array.isArray(a)) as string[] | undefined;
        const uid = f.nextUid++;
        f.messages.push({ uid, raw: literal.toString("utf8"), flags: new Set(flagsTok ?? []), date: new Date() });
        return send(`${tag} OK [APPENDUID 1 ${uid}] appended\r\n`);
      }
      if (!selected) return send(`${tag} BAD no mailbox\r\n`);

      let uidMode = false;
      let CC = C;
      let A = args;
      if (C === "UID") {
        uidMode = true;
        CC = String(args[0]).toUpperCase();
        A = args.slice(1);
      }
      const f = folder();
      const ids = f.messages.map((m, idx) => (uidMode ? m.uid : idx + 1));
      const bySeq = (n: number) => (uidMode ? f.messages.find((m) => m.uid === n) : f.messages[n - 1]);

      if (CC === "SEARCH") {
        const matched = f.messages.filter((m) => matchSearch(m, A));
        const out = matched.map((m) => (uidMode ? m.uid : f.messages.indexOf(m) + 1));
        send(`* SEARCH${out.length ? " " + out.join(" ") : ""}\r\n`);
        return send(`${tag} OK SEARCH done\r\n`);
      }
      if (CC === "FETCH") {
        const set = A[0] as string;
        const items = JSON.stringify(A.slice(1)).toUpperCase();
        const targets = expandSet(set, ids);
        for (const n of targets) {
          const m = bySeq(n);
          if (!m) continue;
          const seq = f.messages.indexOf(m) + 1;
          const parts: (string | Buffer)[] = [`UID ${m.uid}`];
          if (items.includes("FLAGS")) parts.push(`FLAGS (${[...m.flags].join(" ")})`);
          if (items.includes("RFC822.SIZE")) parts.push(`RFC822.SIZE ${Buffer.byteLength(m.raw)}`);
          if (items.includes("INTERNALDATE")) parts.push(`INTERNALDATE "${imapDate(m.date)}"`);
          if (items.includes("ENVELOPE")) parts.push(`ENVELOPE ${envelope(m.raw)}`);
          const wantBody = /BODY\.PEEK\[\]|BODY\[\]|RFC822(?!\.)/.test(items);
          let tail: Buffer | null = null;
          if (wantBody) {
            const b = Buffer.from(m.raw, "utf8");
            parts.push(`BODY[] {${b.length}}\r\n`);
            tail = b;
          }
          let head = `* ${seq} FETCH (`;
          const chunks: (string | Buffer)[] = [head];
          parts.forEach((p, i) => {
            if (i > 0 && !(typeof parts[i - 1] === "string" && (parts[i - 1] as string).endsWith("}\r\n"))) chunks.push(" ");
            chunks.push(p);
          });
          if (tail) chunks.push(tail);
          chunks.push(")\r\n");
          for (const c of chunks) send(c);
          if (/BODY\[\](?!\.PEEK)/.test(items) && !items.includes("BODY.PEEK[]")) m.flags.add("\\Seen");
        }
        return send(`${tag} OK FETCH done\r\n`);
      }
      if (CC === "STORE") {
        const set = A[0] as string;
        const op = String(A[1]).toUpperCase();
        const flags = (Array.isArray(A[2]) ? A[2] : [A[2]]) as string[];
        for (const n of expandSet(set, ids)) {
          const m = bySeq(n);
          if (!m) continue;
          if (op.startsWith("+")) flags.forEach((x) => m.flags.add(x));
          else if (op.startsWith("-")) flags.forEach((x) => m.flags.delete(x));
          else m.flags = new Set(flags);
          if (!op.includes("SILENT")) send(`* ${f.messages.indexOf(m) + 1} FETCH (UID ${m.uid} FLAGS (${[...m.flags].join(" ")}))\r\n`);
        }
        return send(`${tag} OK STORE done\r\n`);
      }
      if (CC === "MOVE" || CC === "COPY") {
        const set = A[0] as string;
        const dest = A[1] as string;
        const d = this.box.folders.get(dest);
        if (!d) return send(`${tag} NO [TRYCREATE] no dest\r\n`);
        const moving = expandSet(set, ids).map(bySeq).filter(Boolean) as MockMessage[];
        const srcUids: number[] = [];
        const dstUids: number[] = [];
        for (const m of moving) {
          const nu = d.nextUid++;
          d.messages.push({ ...m, uid: nu, flags: new Set(m.flags) });
          srcUids.push(m.uid);
          dstUids.push(nu);
        }
        if (CC === "MOVE") {
          for (const m of moving) {
            const idx = f.messages.indexOf(m);
            f.messages.splice(idx, 1);
            send(`* ${idx + 1} EXPUNGE\r\n`);
          }
        }
        return send(`${tag} OK [COPYUID 1 ${srcUids.join(",")} ${dstUids.join(",")}] ${CC} done\r\n`);
      }
      if (CC === "EXPUNGE") {
        const set = A[0] as string | undefined;
        const allowed = set ? new Set(expandSet(set, ids)) : null;
        for (let i = f.messages.length - 1; i >= 0; i--) {
          const m = f.messages[i];
          if (m.flags.has("\\Deleted") && (!allowed || allowed.has(uidMode ? m.uid : i + 1))) {
            f.messages.splice(i, 1);
            send(`* ${i + 1} EXPUNGE\r\n`);
          }
        }
        return send(`${tag} OK EXPUNGE done\r\n`);
      }
      return send(`${tag} BAD unknown ${CC}\r\n`);
    };

    const processLine = (line: string, literal: Buffer | null) => {
      this.box.commands.push(line);
      const sp = line.indexOf(" ");
      const tag = sp < 0 ? line : line.slice(0, sp);
      const rest = sp < 0 ? "" : line.slice(sp + 1);
      const toks = tokenize(rest.replace(/\{\d+\+?\}$/, "").trim());
      const cmd = String(toks[0] ?? "");
      try {
        respond(tag, cmd, toks.slice(1), literal);
      } catch (e) {
        send(`${tag} BAD ${(e as Error).message}\r\n`);
      }
    };

    sock.on("data", (d) => {
      buf = Buffer.concat([buf, Buffer.from(d)]);
      for (;;) {
        if (pendingLiteral) {
          if (buf.length < pendingLiteral.size) return;
          const lit = Buffer.from(buf.subarray(0, pendingLiteral.size));
          buf = buf.subarray(pendingLiteral.size);
          // consume trailing CRLF after literal
          const nl = buf.indexOf("\r\n");
          const extra = nl >= 0 ? buf.subarray(0, nl).toString() : "";
          if (nl >= 0) buf = buf.subarray(nl + 2);
          const line = pendingLiteral.line;
          pendingLiteral = null;
          processLine(line + extra, Buffer.from(lit));
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString("utf8");
        buf = buf.subarray(nl + 2);
        const lit = /\{(\d+)\+?\}$/.exec(line);
        if (lit) {
          pendingLiteral = { line, size: Number(lit[1]) };
          if (!/\+\}$/.test(line)) send("+ go ahead\r\n");
          continue;
        }
        processLine(line, null);
      }
    });
    sock.on("error", () => {});
  }
}

function imapDate(d: Date): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

function q(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function addrList(v: string): string {
  if (!v) return "NIL";
  const parts = v.split(",").map((x) => x.trim()).filter(Boolean);
  return "(" + parts.map((p) => {
    const m = /^(.*?)\s*<([^>]+)>$/.exec(p);
    const name = m ? m[1].replace(/^"|"$/g, "") : "";
    const addr = m ? m[2] : p;
    const [mailbox, host] = addr.split("@");
    return `(${name ? q(name) : "NIL"} NIL ${q(mailbox)} ${q(host ?? "")})`;
  }).join("") + ")";
}

function envelope(raw: string): string {
  const date = headerValue(raw, "Date");
  const subject = headerValue(raw, "Subject");
  const from = headerValue(raw, "From");
  const to = headerValue(raw, "To");
  const irt = headerValue(raw, "In-Reply-To");
  const id = headerValue(raw, "Message-ID");
  return `(${date ? q(date) : "NIL"} ${q(subject)} ${addrList(from)} ${addrList(from)} ${addrList(from)} ${addrList(to)} NIL NIL ${irt ? q(irt) : "NIL"} ${id ? q(id) : "NIL"})`;
}

function matchSearch(m: MockMessage, criteria: Tok[]): boolean {
  let i = 0;
  const one = (): boolean => {
    const t = criteria[i++];
    if (Array.isArray(t)) return matchSearch(m, t);
    const k = String(t).toUpperCase();
    switch (k) {
      case "ALL": return true;
      case "SEEN": return m.flags.has("\\Seen");
      case "UNSEEN": return !m.flags.has("\\Seen");
      case "DELETED": return m.flags.has("\\Deleted");
      case "FLAGGED": return m.flags.has("\\Flagged");
      case "DRAFT": return m.flags.has("\\Draft");
      case "FROM": return headerValue(m.raw, "From").toLowerCase().includes(String(criteria[i++]).toLowerCase());
      case "TO": return headerValue(m.raw, "To").toLowerCase().includes(String(criteria[i++]).toLowerCase());
      case "SUBJECT": return headerValue(m.raw, "Subject").toLowerCase().includes(String(criteria[i++]).toLowerCase());
      case "TEXT": {
        const s = String(criteria[i++]).toLowerCase();
        return m.raw.toLowerCase().includes(s);
      }
      case "SINCE": return monthDay(m.date) >= parseImapDate(String(criteria[i++]));
      case "BEFORE": return monthDay(m.date) < parseImapDate(String(criteria[i++]));
      case "HEADER": {
        const name = String(criteria[i++]);
        const val = String(criteria[i++]).toLowerCase();
        return headerValue(m.raw, name).toLowerCase().includes(val);
      }
      case "NOT": return !one();
      case "OR": { const a = one(); const b = one(); return a || b; }
      case "UID": {
        const set = String(criteria[i++]);
        return expandSet(set, [m.uid]).includes(m.uid);
      }
      case "CHARSET": i++; return true;
      default:
        if (/^\d/.test(k)) return true; // sequence set
        return true;
    }
  };
  let ok = true;
  while (i < criteria.length) ok = one() && ok;
  return ok;
}

export interface SmtpRecord {
  from: string;
  rcpt: string[];
  data: string;
  authUser?: string;
}

export class MockSmtpServer {
  server: net.Server;
  port = 0;
  received: SmtpRecord[] = [];
  user: string;
  pass: string;
  constructor(user: string, pass: string) {
    this.user = user;
    this.pass = pass;
    this.server = net.createServer((sock) => this.handle(sock));
  }
  async listen(): Promise<number> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
    return this.port;
  }
  async close() {
    await new Promise<void>((r) => this.server.close(() => r()));
  }
  private handle(sock: net.Socket) {
    let buf = "";
    let state: "cmd" | "user" | "pass" | "data" = "cmd";
    let rec: SmtpRecord = { from: "", rcpt: [], data: "" };
    let authed = false;
    sock.write("220 mock ESMTP\r\n");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (state === "data") {
          if (line === ".") {
            rec.data = rec.data.replace(/^\.\./gm, ".");
            this.received.push(rec);
            rec = { from: "", rcpt: [], data: "", authUser: rec.authUser };
            state = "cmd";
            sock.write("250 2.0.0 Ok: queued\r\n");
          } else rec.data += line + "\r\n";
          continue;
        }
        if (state === "user") {
          rec.authUser = Buffer.from(line, "base64").toString();
          state = "pass";
          sock.write("334 UGFzc3dvcmQ6\r\n");
          continue;
        }
        if (state === "pass") {
          const p = Buffer.from(line, "base64").toString();
          state = "cmd";
          authed = rec.authUser === this.user && p === this.pass;
          sock.write(authed ? "235 2.7.0 Authentication successful\r\n" : "535 5.7.8 Authentication failed\r\n");
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith("EHLO") || up.startsWith("HELO")) sock.write("250-mock\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n");
        else if (up.startsWith("AUTH LOGIN")) {
          const parts = line.split(" ");
          if (parts[2]) {
            rec.authUser = Buffer.from(parts[2], "base64").toString();
            state = "pass";
            sock.write("334 UGFzc3dvcmQ6\r\n");
          } else {
            state = "user";
            sock.write("334 VXNlcm5hbWU6\r\n");
          }
        } else if (up.startsWith("AUTH PLAIN")) {
          const b = Buffer.from(line.split(" ")[2] ?? "", "base64").toString().split("\u0000");
          rec.authUser = b[1];
          authed = b[1] === this.user && b[2] === this.pass;
          sock.write(authed ? "235 2.7.0 ok\r\n" : "535 5.7.8 Authentication failed\r\n");
        } else if (up.startsWith("MAIL FROM")) {
          rec.from = /<([^>]*)>/.exec(line)?.[1] ?? "";
          sock.write(authed ? "250 2.1.0 Ok\r\n" : "530 5.7.0 Authentication required\r\n");
        } else if (up.startsWith("RCPT TO")) {
          rec.rcpt.push(/<([^>]*)>/.exec(line)?.[1] ?? "");
          sock.write("250 2.1.5 Ok\r\n");
        } else if (up === "DATA") {
          state = "data";
          sock.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (up === "QUIT") {
          sock.write("221 2.0.0 Bye\r\n");
          sock.end();
        } else if (up === "RSET") {
          rec = { from: "", rcpt: [], data: "" };
          sock.write("250 2.0.0 Ok\r\n");
        } else sock.write("250 2.0.0 Ok\r\n");
      }
    });
    sock.on("error", () => {});
  }
}
