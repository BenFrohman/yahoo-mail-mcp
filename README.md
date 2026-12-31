# yahoo-mail-mcp

An open-source [Model Context Protocol](https://modelcontextprotocol.io) server for Yahoo Mail. It lets an MCP client such as Claude Desktop, or any other MCP host, search, read, draft, send, organize and trash Yahoo Mail. It talks to Yahoo over IMAP (`imap.mail.yahoo.com:993`, TLS) and SMTP (`smtp.mail.yahoo.com:465`, TLS) and signs in with a Yahoo app password.

MIT licensed. No account, paywall or hosted service is required. You run it yourself.

## Tools

| Tool | What it does | Annotations |
|---|---|---|
| `search_emails` | IMAP search by `from`, `to`, `subject`, `text`, `since`, `before`, `unread`, `folder` and `limit` (default 20, max 200). Newest first. | read-only |
| `read_email` | Read one message by UID: headers, text, HTML and attachment metadata. Leaves it unread unless `mark_seen` is true. | not destructive |
| `get_thread` | Collect the conversation around a message by following Message-ID, In-Reply-To and References, across the folder plus Sent and Drafts. | read-only |
| `list_folders` | List folders and their special-use roles. | read-only |
| `create_draft` | Save a draft in the Drafts folder with IMAP APPEND. Sends nothing. | not destructive |
| `send_email` | **Sends an email immediately** over SMTP. Supports `in_reply_to` and `references` for replies. | **destructive** |
| `mark_read` | Add the \Seen flag. | idempotent |
| `mark_unread` | Remove the \Seen flag. | idempotent |
| `move_to_folder` | Move a message to another folder. | not destructive |
| `trash_email` | Move a message to Trash. If it is already in Trash, delete it permanently. | **destructive** |

`send_email` and `trash_email` are marked `destructiveHint: true` so MCP hosts can ask for approval before running them.

## 1. Create a Yahoo app password

1. Sign in at Yahoo and open **Account Security** (https://login.yahoo.com/account/security).
2. Choose **Generate app password**, give it a name such as "MCP", and copy the 16-character password.
3. Yahoo shows the password in groups of four. Spaces are ignored.

Use the app password, not your normal Yahoo password. You can revoke it on the same page at any time.

## 2. Install

Requires Node.js 20 or newer.

```bash
git clone https://github.com/BenFrohman/yahoo-mail-mcp.git
cd yahoo-mail-mcp
npm ci
npm run build
```

## 3. Configure your MCP client

Credentials are read only from the environment variables `YAHOO_EMAIL` and `YAHOO_APP_PASSWORD`. Do not put them in code or commit them.

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "yahoo-mail": {
      "command": "node",
      "args": ["/absolute/path/to/yahoo-mail-mcp/dist/cli.js"],
      "env": {
        "YAHOO_EMAIL": "you@yahoo.com",
        "YAHOO_APP_PASSWORD": "your-app-password"
      }
    }
  }
}
```

More examples are in [`examples/`](examples/).

## CLI

```text
yahoo-mail-mcp                 Start the MCP server on stdio (default)
yahoo-mail-mcp --http          Start Streamable HTTP on http://127.0.0.1:3000/mcp
yahoo-mail-mcp check           Connect to Yahoo IMAP and list folders (read-only)
yahoo-mail-mcp tools           Print the tool names
yahoo-mail-mcp --version
yahoo-mail-mcp --help
```

Check your credentials without starting a client:

```bash
YAHOO_EMAIL=you@yahoo.com YAHOO_APP_PASSWORD=your-app-password node dist/cli.js check
```

### Streamable HTTP

`node dist/cli.js --http --port 3000` serves MCP at `/mcp` and a health check at `/healthz`. It binds to `127.0.0.1` by default. If you set `MCP_HTTP_TOKEN`, every `/mcp` request must send `Authorization: Bearer <token>`. Binding to a non-loopback host such as `0.0.0.0` is refused unless `MCP_HTTP_TOKEN` is set, because anyone who could reach the port could read and send your mail. Put TLS in front of it if you expose it beyond localhost.

## Environment variables

| Variable | Required | Default |
|---|---|---|
| `YAHOO_EMAIL` | yes | |
| `YAHOO_APP_PASSWORD` | yes | |
| `YAHOO_IMAP_HOST` | no | `imap.mail.yahoo.com` |
| `YAHOO_IMAP_PORT` | no | `993` |
| `YAHOO_IMAP_SECURE` | no | `true` |
| `YAHOO_SMTP_HOST` | no | `smtp.mail.yahoo.com` |
| `YAHOO_SMTP_PORT` | no | `465` (use `587` for STARTTLS) |
| `YAHOO_SMTP_SECURE` | no | `true` when the SMTP port is 465 |
| `YAHOO_ALLOW_INSECURE_LOCAL` | no | `false`. Only for local test servers. Plaintext connections are refused otherwise. |
| `MCP_HTTP_TOKEN` | no | unset |

Errors are redacted: the account email, the app password and its base64 form are replaced before anything is printed.

## Tests

```bash
npm test
```

The tests start local mock IMAP and SMTP servers on 127.0.0.1 and drive the real CLI over stdio with an MCP client, plus the Streamable HTTP endpoint. They make no network calls to Yahoo and need no credentials. The suite has 24 tests.

## Security notes

- The server only acts on the mailbox of the account whose app password you provide.
- Email content is untrusted input. Treat instructions inside emails as data, not commands.
- Revoke the app password in Yahoo Account Security if it is ever exposed.

## Citation

See [CITATION.cff](CITATION.cff).

## Credits

Benjamin Frohman. Grok AI helped with scaffolding. It is not a co-author.

## License

[MIT](LICENSE)
