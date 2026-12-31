import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { YahooMail } from "./mail.js";
import { errorMessage } from "./config.js";

export const VERSION = "0.1.0";

const folder = z.string().min(1).optional().describe("IMAP folder path. Defaults to INBOX.");
const uid = z.number().int().positive().describe("IMAP UID of the message within the folder.");
const recipients = z.array(z.string().min(3)).describe("Email addresses.");

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown): ToolResult {
  return { content: [{ type: "text", text: `Error: ${errorMessage(err)}` }], isError: true };
}

async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

export function createServer(mail: () => YahooMail = () => new YahooMail()): McpServer {
  const server = new McpServer({ name: "yahoo-mail-mcp", version: VERSION });

  server.registerTool(
    "search_emails",
    {
      title: "Search Yahoo Mail",
      description: "Search a Yahoo Mail folder over IMAP. Filter by from, to, subject, text, since, before and unread. Returns newest matches first with UID, subject, sender, date and read state.",
      inputSchema: {
        from: z.string().optional().describe("Match the From header."),
        to: z.string().optional().describe("Match the To header."),
        subject: z.string().optional().describe("Match the Subject header."),
        text: z.string().optional().describe("Match anywhere in headers or body."),
        since: z.string().optional().describe("Only messages on or after this date (YYYY-MM-DD)."),
        before: z.string().optional().describe("Only messages before this date (YYYY-MM-DD)."),
        unread: z.boolean().optional().describe("true for unread only, false for read only."),
        folder,
        limit: z.number().int().min(1).max(200).optional().describe("Maximum messages to return (default 20, max 200)."),
      },
      annotations: readOnly,
    },
    (args) => run(() => mail().search(args)),
  );

  server.registerTool(
    "read_email",
    {
      title: "Read a Yahoo Mail message",
      description: "Read one message by UID: headers, plain text, HTML and attachment metadata. Does not mark the message as read unless mark_seen is true.",
      inputSchema: {
        uid,
        folder,
        mark_seen: z.boolean().optional().describe("Mark the message as read after fetching. Default false."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => run(() => mail().read(args.uid, args.folder ?? "INBOX", args.mark_seen ?? false)),
  );

  server.registerTool(
    "get_thread",
    {
      title: "Get a Yahoo Mail thread",
      description: "Return the conversation containing a message, grouped by Message-ID, In-Reply-To and References. Looks in the message's folder plus Sent and Drafts unless folders is given.",
      inputSchema: {
        uid,
        folder,
        folders: z.array(z.string().min(1)).optional().describe("Folders to scan for thread members."),
      },
      annotations: readOnly,
    },
    (args) => run(() => mail().getThread(args.uid, args.folder ?? "INBOX", args.folders)),
  );

  server.registerTool(
    "list_folders",
    {
      title: "List Yahoo Mail folders",
      description: "List all IMAP folders with their special-use role (Sent, Drafts, Trash, and so on).",
      inputSchema: {},
      annotations: readOnly,
    },
    () => run(async () => ({ folders: await mail().listFolders() })),
  );

  server.registerTool(
    "create_draft",
    {
      title: "Create a Yahoo Mail draft",
      description: "Save a draft in the Drafts folder. Nothing is sent.",
      inputSchema: {
        to: recipients.optional(),
        cc: recipients.optional(),
        bcc: recipients.optional(),
        subject: z.string().describe("Subject line."),
        text: z.string().optional().describe("Plain-text body."),
        html: z.string().optional().describe("HTML body."),
        in_reply_to: z.string().optional().describe("Message-ID this draft replies to."),
        references: z.array(z.string()).optional().describe("References header Message-IDs."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      run(() =>
        mail().createDraft({
          to: args.to ?? [],
          cc: args.cc,
          bcc: args.bcc,
          subject: args.subject,
          text: args.text,
          html: args.html,
          inReplyTo: args.in_reply_to,
          references: args.references,
        }),
      ),
  );

  server.registerTool(
    "send_email",
    {
      title: "Send a Yahoo Mail email",
      description: "Sends an email immediately over Yahoo SMTP. This cannot be undone, so confirm with the user before calling. For a reply, set in_reply_to and references to the original Message-ID.",
      inputSchema: {
        to: recipients.min(1),
        cc: recipients.optional(),
        bcc: recipients.optional(),
        subject: z.string().describe("Subject line."),
        text: z.string().optional().describe("Plain-text body."),
        html: z.string().optional().describe("HTML body."),
        in_reply_to: z.string().optional().describe("Message-ID of the message being replied to."),
        references: z.array(z.string()).optional().describe("References header Message-IDs for threading."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      run(() =>
        mail().send({
          to: args.to,
          cc: args.cc,
          bcc: args.bcc,
          subject: args.subject,
          text: args.text,
          html: args.html,
          inReplyTo: args.in_reply_to,
          references: args.references,
        }),
      ),
  );

  const seenTool = (name: "mark_read" | "mark_unread", seen: boolean) =>
    server.registerTool(
      name,
      {
        title: seen ? "Mark a Yahoo Mail message read" : "Mark a Yahoo Mail message unread",
        description: seen ? "Add the \\Seen flag to a message." : "Remove the \\Seen flag from a message.",
        inputSchema: { uid, folder },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      (args) => run(() => mail().setSeen(args.uid, seen, args.folder ?? "INBOX")),
    );
  seenTool("mark_read", true);
  seenTool("mark_unread", false);

  server.registerTool(
    "move_to_folder",
    {
      title: "Move a Yahoo Mail message",
      description: "Move a message by UID from one folder to another existing folder.",
      inputSchema: {
        uid,
        destination: z.string().min(1).describe("Destination folder path, as returned by list_folders."),
        folder,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => run(() => mail().move(args.uid, args.destination, args.folder ?? "INBOX")),
  );

  server.registerTool(
    "trash_email",
    {
      title: "Trash a Yahoo Mail message",
      description: "Moves a message to Trash. If the message is already in Trash, it is deleted permanently. Confirm with the user before calling.",
      inputSchema: { uid, folder },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args) => run(() => mail().trash(args.uid, args.folder ?? "INBOX")),
  );

  return server;
}

export const TOOL_NAMES = [
  "search_emails",
  "read_email",
  "get_thread",
  "list_folders",
  "create_draft",
  "send_email",
  "mark_read",
  "mark_unread",
  "move_to_folder",
  "trash_email",
] as const;
