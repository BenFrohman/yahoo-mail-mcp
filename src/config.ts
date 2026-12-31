// Configuration is read only from environment variables.
// YAHOO_EMAIL and YAHOO_APP_PASSWORD are required. Host and port overrides exist
// so the test suite can point the client at a local mock server.

export interface MailConfig {
  email: string;
  appPassword: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  /** Allow plaintext only for local test servers. Never set for Yahoo. */
  allowInsecureLocal: boolean;
}

export class ConfigError extends Error {}

function boolEnv(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === "") return fallback;
  return /^(1|true|yes)$/i.test(v);
}

function portEnv(v: string | undefined, fallback: number): number {
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new ConfigError("Invalid port in environment");
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MailConfig {
  const email = (env.YAHOO_EMAIL ?? "").trim();
  // Yahoo displays app passwords in groups separated by spaces; spaces are not part of the password.
  const appPassword = (env.YAHOO_APP_PASSWORD ?? "").replace(/\s+/g, "");
  const missing: string[] = [];
  if (!email) missing.push("YAHOO_EMAIL");
  if (!appPassword) missing.push("YAHOO_APP_PASSWORD");
  if (missing.length) {
    throw new ConfigError(`Missing required environment variable(s): ${missing.join(", ")}`);
  }
  const smtpPort = portEnv(env.YAHOO_SMTP_PORT, 465);
  return {
    email,
    appPassword,
    imapHost: env.YAHOO_IMAP_HOST || "imap.mail.yahoo.com",
    imapPort: portEnv(env.YAHOO_IMAP_PORT, 993),
    imapSecure: boolEnv(env.YAHOO_IMAP_SECURE, true),
    smtpHost: env.YAHOO_SMTP_HOST || "smtp.mail.yahoo.com",
    smtpPort,
    smtpSecure: boolEnv(env.YAHOO_SMTP_SECURE, smtpPort === 465),
    allowInsecureLocal: boolEnv(env.YAHOO_ALLOW_INSECURE_LOCAL, false),
  };
}

/** Remove the account email and app password from any text before it is shown or logged. */
export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = String(text ?? "");
  const pw = env.YAHOO_APP_PASSWORD ?? "";
  const variants = new Set<string>();
  if (pw) {
    variants.add(pw);
    variants.add(pw.replace(/\s+/g, ""));
    variants.add(Buffer.from(pw.replace(/\s+/g, "")).toString("base64"));
  }
  const email = (env.YAHOO_EMAIL ?? "").trim();
  for (const v of variants) {
    if (v.length >= 4) out = out.split(v).join("[REDACTED]");
  }
  if (email.length >= 3) out = out.split(email).join("[REDACTED_EMAIL]");
  return out;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const anyErr = err as Error & { responseText?: string; authenticationFailed?: boolean; code?: string };
    let msg = anyErr.message || String(err);
    if (anyErr.authenticationFailed) msg = "Authentication failed. Check YAHOO_EMAIL and that YAHOO_APP_PASSWORD is a Yahoo app password.";
    else if (anyErr.responseText && !msg.includes(anyErr.responseText)) msg += `: ${anyErr.responseText}`;
    if (anyErr.code && !msg.includes(anyErr.code)) msg += ` (${anyErr.code})`;
    return redact(msg);
  }
  return redact(String(err));
}
