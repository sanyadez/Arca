# Files from and to agents

Agents usually run on other machines than the Arca server. Two things let them move files across:

- an **inbox** source takes files an agent uploads and backs them up, one snapshot per upload;
- **`restore_get`** gives restored files back to an agent, in the reply or as a one-time download link.

Both go through the MCP server at `http://<server>:7350/mcp`, with a Bearer token.

## Inbox sources

An inbox is a source with the path `inbox://<name>` and no schedule: an upload starts its backup. Create one in
the web UI (Sources → New source → Inbox for agents), or in the config:

```json
"sources": {
  "agent-reports": {
    "path": "inbox://agent-reports",
    "repo": "main",
    "inbox": { "maxBytes": 536870912, "maxFiles": 10000, "allowedExt": ["md", "pdf", "gz"] },
    "retention": { "withinDays": 90, "last": 20 }
  }
}
```

`inbox` limits one upload: bytes (default 512 MiB), files (default 10 000) and, optionally, the allowed file
extensions (lowercase, without the dot; absent means any). Retention runs after every upload, prune with the
repository, as for any source.

Each upload becomes a snapshot of the source, tagged `agent:<token name>`, `session:<label>` (when the agent
gives one) and `mcp`; the agent's note is kept in the snapshot. Browsing, restore and forget work as for any
other snapshot. A refused or unfinished upload stores nothing.

### Who may upload

A token with the scope `inbox` lists the inboxes it may write to:

```json
{ "name": "n8n-invoices", "sha256": "<…>", "scopes": ["inbox"], "inbox": ["agent-reports"] }
```

Such a token can upload into those inboxes and see its own uploads there (`inbox_list`). It cannot read
snapshots, restore, delete or sign in to the web UI. The token's name is shown as the agent. `inbox` can be
added to other scopes (`["read", "backup", "inbox"]`); an admin token may upload anywhere. In the web UI:
New upload token on the inbox page, or Access → a token's menu → Inboxes….

### Uploading

Small files go inline (`inbox_put`, at most 8 MiB per call, base64 or UTF-8 text):

```json
{
  "source": "agent-reports",
  "note": "Nightly report",
  "session": "homelab-ops",
  "files": [
    { "path": "report.md", "content": "# Report\n…", "encoding": "utf-8" },
    { "path": "data/dump.sql.gz", "content": "H4sIAAAA…" }
  ]
}
```

The reply has the snapshot, the number of files, their size and how much of it was new to the repository.

Big files go through one-time links:

1. `inbox_upload_url` with `source`, `note`, `session` and `files: [{ path, size }]` (exact sizes) returns an
   `uploadId` and a PUT address per file, valid for 15 minutes.
2. Send each file's bytes to its address, for example `curl -T dump.sql.gz '<url>'`. An address takes one file
   once; a wrong size is refused and the same address can be used again.
3. `inbox_commit` with the `uploadId` makes the snapshot. Only the token that started the upload can commit it.

An upload that is not committed in 15 minutes ends as *Interrupted* and its files are dropped. The addresses are
the credentials for their file: anyone who has one can send that file, so treat them like the token. They are
built from the address the agent used to reach the server (or the `X-Forwarded-Proto`/`X-Forwarded-Host` of a
reverse proxy).

### Refusals

A refused upload is recorded (the inbox page shows it, and the source turns Warning until the same agent gets an
upload through or someone dismisses it) and the agent gets the reason with a code:

| Code | Meaning |
|---|---|
| `no_access` | the token may not upload into this inbox |
| `too_large` | more bytes than the inbox allows per upload |
| `too_many_files` | more files than the inbox allows per upload |
| `type_not_allowed` | a file extension the inbox does not allow |
| `repo_full` | the repository's storage (or its soft limit) has no room for it |
| `invalid` | no files, an absolute path, `.` or `..` in a path, or a path given twice |

## Restored files back to agents

`restore_get` needs the `restore` scope (the same that restores onto the server's disk). Arguments: `repo`,
`snapshot` (id, prefix or `latest`), `path` inside the snapshot (default: all of it).

- A file up to 8 MiB comes in the reply: `content` as UTF-8 text when it is text, otherwise base64
  (`encoding: "base64"` forces base64).
- A folder, a bigger file, or `link: true` gives a one-time link to a `.tar.zst` of it: one download, within
  15 minutes, no token needed for the link itself. Unpack with `tar --zstd -xf file.tar.zst`.

A token that is not admin gets only its owner's snapshots. Every delivery is a run of kind `download` in the
history, started by `mcp:<token name>`: inline replies, downloaded links, and links that expired unused.
The web UI's Download .tar.zst (in the menu of an upload) uses the same links.
