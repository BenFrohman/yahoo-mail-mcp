import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { randomBytes } from "node:crypto";

export interface OutgoingMessage {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  inReplyTo?: string;
  references?: string[];
  from: string;
}

export function normalizeMessageId(id: string | undefined | null): string | undefined {
  if (!id) return undefined;
  const t = id.trim();
  if (!t) return undefined;
  return t.startsWith("<") ? t : `<${t}>`;
}

export function newMessageId(from: string): string {
  const domain = from.includes("@") ? from.split("@")[1] : "localhost";
  return `<${Date.now().toString(36)}.${randomBytes(8).toString("hex")}@${domain}>`;
}

export async function buildMime(msg: OutgoingMessage, opts: { draft?: boolean } = {}): Promise<{ raw: Buffer; messageId: string }> {
  const messageId = newMessageId(msg.from);
  const headers: Record<string, string> = {};
  if (opts.draft) headers["X-Unsent"] = "1";
  const composer = new MailComposer({
    from: msg.from,
    to: msg.to,
    cc: msg.cc,
    bcc: msg.bcc,
    subject: msg.subject,
    text: msg.text,
    html: msg.html,
    messageId,
    inReplyTo: normalizeMessageId(msg.inReplyTo),
    references: msg.references?.map((r) => normalizeMessageId(r)).filter(Boolean) as string[] | undefined,
    headers,
  });
  const raw: Buffer = await new Promise((resolve, reject) => {
    composer.compile().build((err: Error | null, message: Buffer) => (err ? reject(err) : resolve(message)));
  });
  return { raw, messageId };
}

/** Split a References header value into normalized message ids. */
export function parseReferences(value: string | string[] | undefined): string[] {
  if (!value) return [];
  const s = Array.isArray(value) ? value.join(" ") : value;
  const ids = s.match(/<[^<>\s]+>/g);
  if (ids) return ids;
  return s.split(/\s+/).filter(Boolean).map((x) => normalizeMessageId(x)!).filter(Boolean);
}
