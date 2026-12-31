import { ImapFlow, type SearchObject, type ListResponse } from "imapflow";
import { simpleParser, type AddressObject } from "mailparser";
import nodemailer from "nodemailer";
import { loadConfig, type MailConfig, ConfigError } from "./config.js";
import { buildMime, normalizeMessageId, parseReferences, type OutgoingMessage } from "./mime.js";

export interface MessageSummary {
  uid: number;
  folder: string;
  subject: string;
  from: string;
  to: string;
  date: string | null;
  messageId: string | null;
  flags: string[];
  seen: boolean;
  size: number | null;
}

export interface FullMessage extends MessageSummary {
  cc: string;
  replyTo: string;
  inReplyTo: string | null;
  references: string[];
  text: string;
  html: string | null;
  attachments: { filename: string | null; contentType: string; size: number }[];
}

export interface SearchParams {
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string;
  before?: string;
  unread?: boolean;
  folder?: string;
  limit?: number;
}

const MAX_LIMIT = 200;
const MAX_BODY_CHARS = 200_000;

function fmtAddr(a: AddressObject | AddressObject[] | undefined): string {
  if (!a) return "";
  if (Array.isArray(a)) return a.map((x) => x.text).join(", ");
  return a.text ?? "";
}

function parseDate(s: string | undefined, name: string): Date | undefined {
  if (!s) return undefined;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid ${name} date: ${s}. Use YYYY-MM-DD or an ISO 8601 date.`);
  return d;
}

function envelopeAddrs(list: { name?: string; address?: string }[] | undefined): string {
  if (!list) return "";
  return list.map((a) => (a.name ? `${a.name} <${a.address ?? ""}>` : a.address ?? "")).join(", ");
}

export class YahooMail {
  constructor(private readonly cfg: MailConfig = loadConfig()) {}

  private assertTransportSafe(secure: boolean, host: string) {
    if (!secure && !this.cfg.allowInsecureLocal) {
      throw new ConfigError(`Refusing plaintext connection to ${host}. TLS is required unless YAHOO_ALLOW_INSECURE_LOCAL=1 is set for a local test server.`);
    }
  }

  private async withImap<T>(fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    this.assertTransportSafe(this.cfg.imapSecure, this.cfg.imapHost);
    const client = new ImapFlow({
      host: this.cfg.imapHost,
      port: this.cfg.imapPort,
      secure: this.cfg.imapSecure,
      auth: { user: this.cfg.email, pass: this.cfg.appPassword },
      logger: false,
      disableAutoIdle: true,
    });
    client.on("error", () => {});
    await client.connect();
    try {
      return await fn(client);
    } finally {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    }
  }

  async listFolders(): Promise<{ path: string; name: string; specialUse: string | null; delimiter: string; selectable: boolean }[]> {
    return this.withImap(async (c) => {
      const list: ListResponse[] = await c.list();
      return list.map((f) => ({
        path: f.path,
        name: f.name,
        specialUse: f.specialUse ?? null,
        delimiter: f.delimiter,
        selectable: !f.flags.has("\\Noselect") && !f.flags.has("\\NonExistent"),
      }));
    });
  }

  private async specialFolder(c: ImapFlow, use: string, fallbacks: string[]): Promise<string> {
    const list = await c.list();
    const byUse = list.find((f) => f.specialUse === use);
    if (byUse) return byUse.path;
    for (const name of fallbacks) {
      const hit = list.find((f) => f.path.toLowerCase() === name.toLowerCase());
      if (hit) return hit.path;
    }
    return fallbacks[0];
  }

  private async summaries(c: ImapFlow, folder: string, uids: number[]): Promise<MessageSummary[]> {
    if (!uids.length) return [];
    const out: MessageSummary[] = [];
    for await (const m of c.fetch(uids.join(","), { uid: true, envelope: true, flags: true, size: true, internalDate: true }, { uid: true })) {
      const env = m.envelope;
      const flags = [...(m.flags ?? [])];
      const date = env?.date ?? m.internalDate;
      out.push({
        uid: m.uid,
        folder,
        subject: env?.subject ?? "",
        from: envelopeAddrs(env?.from),
        to: envelopeAddrs(env?.to),
        date: date ? new Date(date).toISOString() : null,
        messageId: env?.messageId ?? null,
        flags,
        seen: flags.includes("\\Seen"),
        size: m.size ?? null,
      });
    }
    return out.sort((a, b) => b.uid - a.uid);
  }

  async search(p: SearchParams): Promise<{ folder: string; total: number; returned: number; messages: MessageSummary[] }> {
    const folder = p.folder || "INBOX";
    const limit = Math.min(Math.max(1, p.limit ?? 20), MAX_LIMIT);
    const q: SearchObject = {};
    if (p.from) q.from = p.from;
    if (p.to) q.to = p.to;
    if (p.subject) q.subject = p.subject;
    if (p.text) q.text = p.text;
    const since = parseDate(p.since, "since");
    const before = parseDate(p.before, "before");
    if (since) q.since = since;
    if (before) q.before = before;
    if (p.unread === true) q.seen = false;
    if (p.unread === false) q.seen = true;
    if (Object.keys(q).length === 0) q.all = true;
    return this.withImap(async (c) => {
      const lock = await c.getMailboxLock(folder, { readOnly: true });
      try {
        const res = await c.search(q, { uid: true });
        const uids = Array.isArray(res) ? res : [];
        const newest = [...uids].sort((a, b) => b - a).slice(0, limit);
        const messages = await this.summaries(c, folder, newest);
        return { folder, total: uids.length, returned: messages.length, messages };
      } finally {
        lock.release();
      }
    });
  }

  private async readInLock(c: ImapFlow, folder: string, uid: number): Promise<FullMessage> {
    const m = await c.fetchOne(String(uid), { uid: true, source: true, flags: true, size: true, envelope: true, internalDate: true }, { uid: true });
    if (!m || !m.source) throw new Error(`No message with UID ${uid} in ${folder}`);
    const parsed = await simpleParser(m.source);
    const flags = [...(m.flags ?? [])];
    const date = parsed.date ?? m.envelope?.date ?? m.internalDate;
    let text = parsed.text ?? "";
    if (text.length > MAX_BODY_CHARS) text = text.slice(0, MAX_BODY_CHARS) + "\n[truncated]";
    return {
      uid,
      folder,
      subject: parsed.subject ?? "",
      from: fmtAddr(parsed.from),
      to: fmtAddr(parsed.to),
      cc: fmtAddr(parsed.cc),
      replyTo: fmtAddr(parsed.replyTo),
      date: date ? new Date(date).toISOString() : null,
      messageId: parsed.messageId ?? null,
      inReplyTo: parsed.inReplyTo ?? null,
      references: parseReferences(parsed.references),
      flags,
      seen: flags.includes("\\Seen"),
      size: m.size ?? null,
      text,
      html: typeof parsed.html === "string" ? parsed.html : null,
      attachments: parsed.attachments.map((a) => ({ filename: a.filename ?? null, contentType: a.contentType, size: a.size })),
    };
  }

  async read(uid: number, folder = "INBOX", markSeen = false): Promise<FullMessage> {
    return this.withImap(async (c) => {
      const lock = await c.getMailboxLock(folder, { readOnly: !markSeen });
      try {
        const msg = await this.readInLock(c, folder, uid);
        if (markSeen && !msg.seen) {
          await c.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
          msg.seen = true;
          msg.flags.push("\\Seen");
        }
        return msg;
      } finally {
        lock.release();
      }
    });
  }

  /**
   * Collect the thread that contains the given message. Messages are linked when they share
   * a Message-ID through References or In-Reply-To. Searches the given folder plus Sent and Drafts
   * unless folders are given explicitly.
   */
  async getThread(uid: number, folder = "INBOX", folders?: string[]): Promise<{ rootId: string | null; count: number; messages: FullMessage[] }> {
    return this.withImap(async (c) => {
      let seed: FullMessage;
      {
        const lock = await c.getMailboxLock(folder, { readOnly: true });
        try {
          seed = await this.readInLock(c, folder, uid);
        } finally {
          lock.release();
        }
      }
      const ids = new Set<string>();
      const addId = (x: string | null | undefined) => {
        const n = normalizeMessageId(x ?? undefined);
        if (n) ids.add(n);
      };
      addId(seed.messageId);
      addId(seed.inReplyTo);
      seed.references.forEach(addId);
      const rootId = seed.references[0] ?? normalizeMessageId(seed.inReplyTo) ?? seed.messageId ?? null;

      let scan: string[];
      if (folders && folders.length) scan = folders;
      else {
        const sent = await this.specialFolder(c, "\\Sent", ["Sent"]);
        const drafts = await this.specialFolder(c, "\\Drafts", ["Draft"]);
        scan = [...new Set([folder, sent, drafts])];
      }

      const found: FullMessage[] = [];
      for (const f of scan) {
        let lock;
        try {
          lock = await c.getMailboxLock(f, { readOnly: true });
        } catch {
          continue;
        }
        try {
          // Grow the id set until no new linked messages appear (bounded passes).
          const seenUids = new Set<number>();
          for (let pass = 0; pass < 5; pass++) {
            const candidates = new Set<number>();
            for (const id of ids) {
              const bare = id.replace(/^<|>$/g, "");
              for (const header of ["Message-ID", "References", "In-Reply-To"]) {
                const r = await c.search({ header: { [header]: bare } }, { uid: true });
                if (Array.isArray(r)) r.forEach((u) => candidates.add(u));
              }
            }
            if (f === folder) candidates.add(uid);
            const fresh = [...candidates].filter((u) => !seenUids.has(u));
            if (!fresh.length) break;
            const before = ids.size;
            for (const u of fresh) {
              seenUids.add(u);
              try {
                const msg = await this.readInLock(c, f, u);
                found.push(msg);
                addId(msg.messageId);
                addId(msg.inReplyTo);
                msg.references.forEach(addId);
              } catch {
                /* message vanished between search and fetch */
              }
            }
            if (ids.size === before && pass > 0) break;
          }
        } finally {
          lock.release();
        }
      }
      const uniq = new Map<string, FullMessage>();
      for (const m of found) uniq.set(`${m.folder}:${m.uid}`, m);
      const messages = [...uniq.values()].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.uid - b.uid);
      return { rootId, count: messages.length, messages };
    });
  }

  async setSeen(uid: number, seen: boolean, folder = "INBOX"): Promise<{ uid: number; folder: string; seen: boolean }> {
    return this.withImap(async (c) => {
      const lock = await c.getMailboxLock(folder);
      try {
        const ok = seen
          ? await c.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true })
          : await c.messageFlagsRemove(String(uid), ["\\Seen"], { uid: true });
        if (!ok) throw new Error(`Could not update UID ${uid} in ${folder}`);
        return { uid, folder, seen };
      } finally {
        lock.release();
      }
    });
  }

  async move(uid: number, destination: string, folder = "INBOX"): Promise<{ uid: number; from: string; to: string; newUid: number | null }> {
    return this.withImap(async (c) => {
      const lock = await c.getMailboxLock(folder);
      try {
        const res = await c.messageMove(String(uid), destination, { uid: true });
        if (!res) throw new Error(`Could not move UID ${uid} from ${folder} to ${destination}`);
        const mapped = res.uidMap?.get(uid);
        return { uid, from: folder, to: destination, newUid: mapped ?? null };
      } finally {
        lock.release();
      }
    });
  }

  /** Move to the Trash folder. If the message is already in Trash, delete it permanently. */
  async trash(uid: number, folder = "INBOX"): Promise<{ uid: number; folder: string; action: "moved_to_trash" | "deleted_permanently"; trashFolder: string }> {
    return this.withImap(async (c) => {
      const trashFolder = await this.specialFolder(c, "\\Trash", ["Trash"]);
      const lock = await c.getMailboxLock(folder);
      try {
        if (folder.toLowerCase() === trashFolder.toLowerCase()) {
          const ok = await c.messageDelete(String(uid), { uid: true });
          if (!ok) throw new Error(`Could not delete UID ${uid} from ${folder}`);
          return { uid, folder, action: "deleted_permanently" as const, trashFolder };
        }
        const res = await c.messageMove(String(uid), trashFolder, { uid: true });
        if (!res) throw new Error(`Could not move UID ${uid} from ${folder} to ${trashFolder}`);
        return { uid, folder, action: "moved_to_trash" as const, trashFolder };
      } finally {
        lock.release();
      }
    });
  }

  async createDraft(msg: Omit<OutgoingMessage, "from">): Promise<{ folder: string; uid: number | null; messageId: string }> {
    const { raw, messageId } = await buildMime({ ...msg, from: this.cfg.email }, { draft: true });
    return this.withImap(async (c) => {
      const drafts = await this.specialFolder(c, "\\Drafts", ["Draft"]);
      const res = await c.append(drafts, raw, ["\\Draft", "\\Seen"]);
      if (!res) throw new Error(`Could not append draft to ${drafts}`);
      return { folder: drafts, uid: res.uid ?? null, messageId };
    });
  }

  async send(msg: Omit<OutgoingMessage, "from">): Promise<{ messageId: string; accepted: string[]; rejected: string[]; response: string }> {
    this.assertTransportSafe(this.cfg.smtpSecure || this.cfg.smtpPort === 587, this.cfg.smtpHost);
    const transport = nodemailer.createTransport({
      host: this.cfg.smtpHost,
      port: this.cfg.smtpPort,
      secure: this.cfg.smtpSecure,
      requireTLS: !this.cfg.smtpSecure && !this.cfg.allowInsecureLocal,
      ignoreTLS: this.cfg.allowInsecureLocal && !this.cfg.smtpSecure,
      auth: { user: this.cfg.email, pass: this.cfg.appPassword },
      logger: false,
    });
    try {
      const info = await transport.sendMail({
        from: this.cfg.email,
        to: msg.to,
        cc: msg.cc,
        bcc: msg.bcc,
        subject: msg.subject,
        text: msg.text,
        html: msg.html,
        inReplyTo: normalizeMessageId(msg.inReplyTo),
        references: msg.references?.map((r) => normalizeMessageId(r)).filter(Boolean) as string[] | undefined,
      });
      return {
        messageId: info.messageId,
        accepted: (info.accepted ?? []).map(String),
        rejected: (info.rejected ?? []).map(String),
        response: String(info.response ?? ""),
      };
    } finally {
      transport.close();
    }
  }
}
