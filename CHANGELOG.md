# Changelog

Versions follow [semver](https://semver.org/). While on 0.x, the storage format and the API may change;
a format change always bumps `FORMAT_VERSION` and is mentioned here.

## Unreleased

### A second copy in another repository

- Snapshots can be copied to another repository, after every backup or on a schedule, without reading the sources
  again (repository ⋯ → Copy to another repository…): all sources or some, the whole history or only new snapshots, with its
  own retention there. Forget and retention in the first repository delete nothing in the copy. The card says how far
  behind the copy is, copied snapshots are marked, a failed copy is notified as `run-failed`. `arca copy` does the
  same on the command line. Restoring from a copy needs only the second repository, also with older versions of
  `arca-restore`. See [docs/copies.md](docs/copies.md).
- Format: a copied snapshot records where it came from (optional `origin` field); `FORMAT_VERSION` is unchanged.
- Fixed: after a cancelled or failed backup the next job on the same repository could fail with "There are unwritten
  blobs" until the server was restarted.

### When the server is down

- Backups and checks missed while the server was off or asleep (or its clock jumped forward) run once each when it is
  back, marked "caught up, was due at 03:30". A source on a client that is not back yet waits for it. On by default;
  Settings → Server → Missed runs.
- A scheduled backup, check or copy that was cut off when the server went down (a power cut, a shutdown) runs once more
  after the start, marked "run again, #123 was cut off"; a second cut is not repeated. The lock such a run left in the
  repository no longer holds up the next ones.
- Heartbeat (Settings): Arca calls an address, such as Healthchecks.io or an Uptime Kuma push monitor, every few
  minutes while its scheduler works, so that someone else tells you when the server is dead. Optionally only while no
  source is failing. See [docs/notifications.md](docs/notifications.md#when-the-server-itself-is-down).
- A clock set back by less than a day no longer runs schedules a second time. When daylight saving time begins or
  ends, a schedule with a set hour runs exactly once that day (it was skipped or ran twice).

### Notifications, offline, tests

- Restore tests on, but no channel that is on gets "Restore test failed": the restore test settings (with a link to
  the channels) and each channel (with Add the event) say a failed test is seen only in Arca. The event is not
  added for you.
- A tab opened while the server is away retries every few seconds and comes alive by itself (also Retry now). A
  page shown from memory while offline says when that data is from ("Showing data from 06:05").
- Tests no longer leave folders and pid files in /tmp; the code itself leaves nothing there.

### What a source leaves out

- Skip caches: what is in folders marked with `CACHEDIR.TAG` (the signature is checked, not only the name) is left
  out; the folder and the tag stay. On for new sources, off for existing ones; local, SSH and client folders.
- Stay on one file system: a backup of `/` or `/srv` does not enter a NAS share, another disk or `/proc` mounted below
  it. Off by default; local and client folders.
- Both are in the source's Excludes; `arca backup --exclude-caches --one-file-system` on the command line. The run's
  log names what was skipped.

### S3: protection from deletion

- Buckets with object lock: objects are written with `Content-MD5`, which AWS asks for there. Checked on a test server
  and MinIO, not on AWS itself.
- Test connection (Add repository, Edit connection) and the repository card show whether the bucket has versioning and
  object lock (mode and default retention). A key that may not read these settings shows "unknown", not an error.
  With neither, the card says the key Arca holds can delete every backup.
- Prune on a bucket with versioning or object lock says the space is freed later, when the bucket's lifecycle rule
  removes the old versions (web UI runs and the CLI).
- [docs/s3.md](docs/s3.md): a versioned bucket, a key for Arca without `DeleteObjectVersion` and without rights to
  change the bucket (policy for AWS and MinIO), a lifecycle rule for old versions, object lock; what this protects
  against and what not; recovery after a malicious deletion (rewind the prefix to the moment before it, then
  `check --read-data`), tried on MinIO. Object lock is tried on MinIO only, so press Test connection after
  turning it on elsewhere.
- Versioning suspended without object lock is a yellow warning on the card too: new backups are not protected.

### Web UI fixes after the beta.6 review

- The user menu (Sign out) opens again on a desktop; Back up again / Run again work again after a failure. A test
  finds any event handler that reads `e.currentTarget` after an `await`.
- The "Lost connection" banner no longer comes back after "Connection restored" when a slow retry finishes late.
- Unsaved input is what differs from what the form started with: Edit source opened and left unchanged does not
  ask, a change made with − / + or a preset does. Leaving is undone the way it came, so Stay keeps the wizard's step
  and the browser history, and a second Back while the question is open does not open a second dialog.
- After the connection comes back: a cron typed offline says "Could not check the schedule" (not "not valid") and is
  checked again; Settings opened offline wait for the connection instead of drawing without fields.
- Recovery kit: a new pinned fingerprint or CA, not only a new address, clears the "saved" mark, and the toast says
  to print the sheet again.
- Phone: on Review the "Back up now after saving" checkbox is a full-width row above Back and Create, so the footer
  takes far less of the screen; a field reached with Tab scrolls clear of the footer and the bottom menu (the
  Settings save bar too).
- Compare on a dump: a What row shows each dump's command, with a yellow note when the other snapshot was made by
  another command or is not a dump. The change in Took is the difference of the times as shown (8s and 1s: +7s).
- A language switch with unsaved input asks "Leave without saving?" before saving the language; Stay keeps the old
  one, Leave reloads without a second question from the browser.

## 0.1.0-beta.6 — 2026-12-12

### Web UI audit fixes

- Copy works over plain http too: a hidden field inside the open dialog, and if the browser still refuses, the text
  is selected with "press Ctrl+C". No Copy button stays silent.
- Settings › listen address: the server checks that it can listen there (an address of this machine, a free port, or
  the current one) before saving; the change is confirmed first, with a warning for loopback. Reload from disk warns
  the same way. Starting on an address that cannot be used is still an error.
- After a lost connection comes back, pages with forms and open dialogs are not redrawn.
- The `authorized_keys` line: Copy only takes the full line from the server, and the text says whether to replace a
  line or add one.
- Leaving Settings or the source wizard, or closing Add repository / Edit connection with unsaved input asks first;
  Back in the wizard goes to the previous step. Settings: Save works again after a refused save; a session length not
  in the list is kept.
- WebDAV: a changed certificate shows the pinned and the new fingerprint with a Replace button, in Add repository and
  Edit connection; a fingerprint that is not 64 hex digits is pointed out at its field. Add repository keeps a refusal
  in the dialog next to its field, drops a test result once the settings change, and says "No Arca repository here"
  for Connect existing on a folder without one.
- Edit connection: the saved WebDAV password is not reused when the same host moves to plain http or the pinned
  certificate is removed. A new address clears the repository's "saved" mark in the recovery kit.
- Source wizard: a typed exclude pattern is never lost; a name the server would refuse and an invalid cron block Next
  with the reason; Review names a folder Arca could not read and Create asks first; Create cannot be sent twice. On a
  phone the footer sits above the bottom menu. A WebDAV repository is labelled WebDAV; a client dump password gives
  the single line to add when `dumpPasswords` is already in client.json.
- The installer downloads into /var/tmp (or `TMPDIR`), not into a /tmp held in memory: on a 1 GB machine the
  download no longer fails half way. SFTP storage stages its packs there too.
- A wrong cron is explained in the reader's language (the field, the value and the allowed range).
- Snapshots: the file search applies the Host, Tag and Date range filters. Compare with two dump snapshots shows size,
  lines and time side by side.

### Review fixes (secrets, locks, owners, cancel)

- Hooks and dumps no longer see per-repository passwords (`ARCA_PASSWORD_<NAME>`); a test checks every secret the
  code reads from the environment against what commands get.
- Locks: before writing a snapshot and before prune or repair-index deletes or rewrites anything, the holder checks
  its lock is still there and stops if it is not; a refresh does not write back a removed lock. Another machine's lock
  counts as abandoned only once it has stayed unchanged for 30 minutes as this process saw it, or is a day old, so a
  clock running behind no longer frees a live lock. A dead pid frees a lock at once only when the lock's new optional
  `machine` tag (machine id and pid namespace) is the reader's own: two machines or containers with the same hostname
  no longer free each other's locks. Locks without the tag (older versions) wait like another machine's; older
  versions read the new locks as before.
- A token with an owner reads only that owner's data everywhere: snapshot details, files, browse and compare
  (`?against=`), restore, download, sources, runs and their live events, overview, problems and the MCP tools. Repository
  wide check and prune runs and the integrity report are for tokens without an owner.
- Cancelling a dump in a Docker container stops the dump inside the container: it runs under a small wrapper that
  keeps its pid in a per-run file there, and a cancel stops exactly that process and its children, nothing by name.
  `arca-src` 4 does the same when the SSH connection goes; version 3 still works but leaves such a dump running.
  Reinstall `arca-src` on SSH hosts that dump from containers; the page of an SSH source whose `arca-src` is older
  says so and gives the command.
- A cancelled dump backup ends only after the dump has stopped, so stopping the server or a client does not exit
  before it.
- The source wizard warns when a client's repository already holds other sources: the repository password the client
  gets with each job opens all of them (docs/clients.md).
- Editing a repository's connection keeps a saved WebDAV password or S3 secret key only for the same host; for another
  host it must be typed again, and the saved one is never sent there.
- repair-index uses damaged blobs only from a check made after the last repair: a second repair no longer drops data
  a backup has uploaded again since.
- A download the browser stops is recorded as interrupted, not as an error; a stopped raw download no longer stays
  running.

## 0.1.0-beta.5 — 2026-12-12

### Review fixes (integrity, access, secrets, paths, long work)

- Prune reads the index again under its lock (an index read earlier may miss another process's prune) and refuses
  when a blob a snapshot uses is not in the index: an index file left out of a listing, or entries dropped by a
  repair, no longer turn into deleted packs. Repacking stops if a pack does not yield every blob the index places
  there. Backups also read the index under the lock.
- `repair-index` drops a pack's entries only when asking for the pack says it is gone, not because one listing
  left it out.
- A lock that cannot be read (the storage failed, or the file is cut short) makes the repository busy instead of
  being ignored; a lock refresh still on its way no longer writes the lock back after release.
- Restore stays inside its target: no mode or time is set through a symbolic link, unknown node types are refused,
  a target that is a link or runs through one (left by an earlier restore) is refused; the tar download leaves out a
  second entry of the same name and unknown types.
- Clients: the storage proxy opens what a client writes and takes only a snapshot of the job's own source, not dated
  in the future, and only shared locks dated now; a client deletes only locks its job wrote. A stolen client token
  can no longer hide another source's snapshots from retention or hold the repository with an everlasting lock.
- Cancel and timeouts stop a command's whole process group (a shell pipeline too), a dump that prints nothing yet
  and a before hook at once. After hooks still run to their end (they often restart what the before hook stopped).
- Hooks and dumps on the server no longer inherit storage keys from its environment (`AWS_*` keys,
  `ARCA_WEBDAV_*`, `ARCA_PASSWORD`).
- The SSH socket folder in /tmp must belong to the server's user and is closed to others; closing a source's SSH
  connection lets other jobs' sessions on the same host finish (`ssh -O stop`).
- `arca client list` no longer marks the server's running jobs as interrupted.
- Webhooks do not follow redirects (headers such as an API key stay with the configured address).
- An inbox-only token no longer sees the server's version, paths and address in `GET /api/session`.

### New

- WebDAV storage (Nextcloud, ownCloud, NAS servers, Apache, rclone; docs/webdav.md): `webdav://host/path`
  (`webdav+http://` for plain HTTP). The login lives in a file of its own (`webdav.keysFile`, mode 600), never in the
  address, the API or the logs. Uploads go to a temporary name and are moved into place (`MOVE`); without `MOVE` the
  size is read back. A server that ignores `Range` works (slower). Network trouble, 429 and 5xx are retried, after
  `Retry-After`; a refused login, no access (401/403) and a full disk (507) are storage errors, not damage. A server's
  own certificate is trusted by pinning its CA (`webdav.caFile`) or its SHA-256 fingerprint (`webdav.fingerprint`,
  `?fingerprint=` for arca-restore); there is no "ignore TLS". arca-restore takes the login from `ARCA_WEBDAV_USER`
  and `ARCA_WEBDAV_PASSWORD`. FORMAT.md says what locks rely on there.
- Web UI for WebDAV: Add repository has a WebDAV type (address, login, password, a pinned fingerprint or CA) with a
  warning for plain http; Test connection points at the field to fix and, for an untrusted certificate, shows it with
  a button to pin its fingerprint. Edit connection handles WebDAV; the repository card shows how the certificate is
  pinned; the Recovery kit says the login (and a CA file) must be kept with the password. A missing repository folder
  is created on the first write.
- WebDAV hardening: an answer cut off mid-body or a listing without its end is retried, never read as fewer files;
  listing paths are compared decoded (`%7E` = `~`), and hrefs outside the address (a path-rewriting proxy) are an
  error; a subfolder that answers 404 while its parent lists it is an error; a failed certificate read is not
  remembered; a `MOVE` refused by a TLS proxy (502 "different scheme") switches to in-place writes at once, and
  Test connection says so. docs/webdav.md lists what in-place writes cannot protect.
- Dump passwords on a client: the wizard and docs say the password is one per host or container (the dump target),
  shared by its databases. Ukrainian: «Дампи на хості дозволено».

- Database passwords for dumps on a client: `dumpPasswords` in `client.json` maps a dump pattern to a password file
  on that machine (mode 600, refused otherwise). The client passes it in the dump's environment only; the server, its
  API and logs never get it. The wizard shows how to set it and whether the client has one (docs/dumps.md).
- The source wizard offers the SSH hosts other sources already use (user, host, port, with their sources) in a list;
  **New host…** gives the fields as before.
- Test command shows how long it has run and how much output came so far, and Cancel stops the command where it runs,
  on a client too (`POST /api/commands/test?stream=1` answers JSON lines; clients report progress through
  `POST /api/client/requests/:id/progress` and stop when told to). Older clients finish the test on their own.

## 0.1.0-beta.4 — 2026-12-12

- Installer: an upgrade also restarts `arca-client` where it runs (it stayed on the old version), and on a machine set
  up as a client only, running the installer without `--client` upgrades the client instead of adding a server.
- Restore test. On a schedule (off by default; monthly, 200 random files and up to 5 GiB per source) or on demand, a
  repository restores files of the newest snapshot of each source from the storage into its own mode-700 folder,
  compares content (chunk hashes), size, permissions, times and, as root, owners with the snapshot, and removes them
  again, also on failure, cancel or a server restart. Different content or size, or data missing from the storage, is
  an error with a `restore-test-failed` notification; different permissions only are a warning for the weekly summary.
  Web UI: a row and a failure strip on the repository card, settings with the space it needs, a card on the source
  page with As in / Skip, and a run page with the files that did not match and what to do. MCP: `restore_test_run`.
  See [docs/restore-test.md](docs/restore-test.md).
- Damage found by a restore test, or by a check that reads data, pauses prune until a clean Read all check; a clean
  Quick or Read 10% check no longer lifts it.
- A restore test tells damage from failure by the type of the error: a missing pack, a blob not in the index, data
  that does not decrypt, is cut short or does not match its id is damage; a storage, network or temporary folder
  error stops the test as "not finished" without marking anything damaged or pausing prune. Damage found before the
  stop is kept.
- `arca-restore` over SFTP says why it could not connect (an unknown host key, a refused key, a network error) instead
  of "Connection closed". New: [docs/disaster-recovery.md](docs/disaster-recovery.md), restoring with only the
  password and the storage access.

- Repository ⋯ menu: Edit connection changes the S3 endpoint and keys, the SFTP host, port or path, or the folder of a
  repository without losing its snapshots. A test reads the repository id at the new address and opens it with the
  password; Save stays off until that test passes for the values in the form, and another repository, an empty bucket
  or one the password does not open are refused. Passwords lists the repository's passwords with name, date and host,
  adds one (a generated passphrase, shown once) and removes one, but never the last one or the one the server opens it
  with. Unlock lists the locks with who holds them and since when, marks stale ones, and removes one after a warning.
  API: `/api/repos/<repo>/connection` (GET, PUT, POST `/test`), `/keys` (GET, POST, DELETE `/<id>`), `/locks` (GET,
  DELETE `/<id>`), admin only. A key file may carry an optional `label` (FORMAT.md).

- Web UI, low-priority audit fixes: dialogs have a close button (a back arrow on a phone) and close with the page on
  Back; lists close too, keep their width while searching, turn their chevron, take Home/End with a search field,
  hold the page still under a phone sheet and group the Snapshots filters ("Sources · 6 sources", "All sources");
  the week starts on Monday; times read "Today 22:03" and name the server's zone where it differs; running backups
  show the time left (Overview) and sit under Today (Snapshots); failed backups name the cause ("Host unreachable");
  repository cards show the check mode, the next prune and the passwords per repository; SSH sources show the key
  fingerprint; run pages lead with a plain headline; More counts repositories with problems, tokens and clients;
  a wrong schedule time is marked in its field and in the footer. On a phone the top bar reads "Arca | page", inbox
  pages keep ⋯ beside the title, and code blocks fit their Copy button.

- Web UI fixes from a second audit: an inbox with no uploads opens again (it stayed a skeleton), and a page whose own
  code fails now says so instead of waiting forever. A click outside an open list only closes the list: it no longer
  closes the dialog under it or opens the row under it. Tab from a list's search field goes on to the next field, and
  the focus returns to the list's button after a click elsewhere. Pages that refresh on a timer wait while a list on
  them is open. A wrong or empty schedule time keeps Next and Save off (Enter no longer takes the highlighted time
  instead). Sources and run pages fit a 390 px phone in Ukrainian and with a long time zone name. The details of an
  upload span the whole table; on a phone an upload opens as a sheet with a grabber, `⋯` and ×.
- Dumps, hooks and restore test, fixes from a review: the source wizard shows one `allowDumps` / `allowCommands` pair
  for a client's `client.json`, with what its other sources need (the second key used to replace the first). A skipped
  test holds only for the command it was skipped for; a change or a failed test asks again, also when editing. Hooks
  over SSH on an old `arca-src`, or a dump the client does not allow yet, block the wizard instead of failing every run.
  A failed dump says why and what to do next. When After fails and no snapshot was made, the run no longer says the
  backup is saved. A restore test stopped by the storage or the folder without finding damage shows as **Not
  finished** (yellow) on the repository and source cards, the run page and in the notification; the run stays Error.
  Each source card shows its own result. Overview lists a failed or stopped restore test and a paused prune.
- Web UI, medium audit items: Inter and a monospace font (latin and cyrillic, only the weights in use) ship inside the
  binary with their licenses; no request leaves for a font CDN. Until the first backup, Overview shows a first-run
  checklist (repository, source, recovery kit) with Back up now. When the server does not answer, a page keeps its
  title and the last data it showed, says it is waiting, and its buttons are off until the server is back. The source
  chart has round axis steps and points; on a phone the source page has Snapshots / Runs / Settings tabs and a notice
  for a failed last run. A run page has Open snapshot, Back up again, Copy path for a failed file, links in its details
  and what retention and prune did after it. Repositories, Access and Runs (Filters) fit a phone. Snapshots has a date
  range, select all shown, busy days that fold into "N more", and Compare for two snapshots of one source
  (`browse?against=`; it also lists what only the older one has as removed, and says when the two are of different
  sources or folders). Overview names the cause for an inbox: "Upload token expired", "Last upload rejected".
- Settings can be edited: name, time zone, listen address and session length (new optional config keys `name`,
  `timeZone`, `sessionDays`; `GET/PUT /api/settings`). The config can be downloaded (`GET /api/config/file`) and
  reloaded from disk after a check (`POST /api/config/reload`). HTTPS stays outside: put a reverse proxy in front.
- Source wizard: a folder tree with select all, schedule cards with the cron line and the next five runs, a timeline of
  what retention keeps (the retention preview also returns `points`), a review with the repository and Back up now
  after saving. A client that cannot list containers says why; the restore test settings fit a phone.
- Edit connection: when the server has no record of the repository id and the old address does not answer, it says it
  cannot confirm the repository is the same one and asks for an explicit confirmation of the id.

- Database dumps and hooks. A new source type, **command**, stores the output of a command as one file of the snapshot:
  presets for PostgreSQL (`pg_dump --no-owner`, or `pg_dumpall`), MySQL / MariaDB, SQLite and a custom command line. It
  runs on the server, over SSH through `arca-src` (in a Docker container or on the host) or on a client. A non-zero
  exit, too little output, a missing closing line (a cut-off dump, even with exit 0) or the time limit fail the run
  with no snapshot. A password is kept in a 600 file and passed only in an environment variable (over SSH, on stdin).
  Any source except an inbox can have **before** and **after** commands with time limits; after runs also after a
  failure, and when it fails the run is a warning with an "After command failed" notification and a button to run it
  again. `arca-src` 3 allows dumps by pattern (`--dump postgres:<container>`, `mysql:@host`, `sqlite:<path>`) and exact
  commands (`--run`); the server serves it at `/arca-src.sh` with a sha256-checked install command, and Test connection
  tells an old script apart (including version 2 from a dev build, which let a request with a line break run a second
  command: update it). Clients allow commands in `client.json` (`allowDumps`, `allowCommands`). Web UI: the
  wizard with presets, container list, test run and the `authorized_keys` line; a run page with stages; a dump
  snapshot page with Load it back and a raw download. See [docs/dumps.md](docs/dumps.md).

- Web UI: one dropdown in place of the browser's `<select>` everywhere (Snapshots filters, the source wizard, token
  expiry, the language, notification options). It looks the same in light and dark, opens in the page's top layer
  (a dialog does not clip it), flips above its button when there is no room below, searches long lists, shows meta
  such as snapshot counts, storage types and expiry dates, and on a phone opens as a bottom sheet that stays above
  the on-screen keyboard. Keyboard and ARIA follow the select-only combobox pattern (arrows, Home/End, PgUp/PgDn,
  Enter, Escape, Tab, type-ahead in any script). An applied filter is tinted and has its own ×; on a phone the
  filters are one row that scrolls sideways, applied ones first. The schedule time is an editable field with a list
  in 30-minute steps and says how to fix a wrong value. New token: Name and Expires side by side, a 7-day option.

- Web UI fixes from a design audit: a folder in the snapshot browser can be ticked again (the row click cancelled
  the checkbox); a picked table row no longer takes the filter-label style. Every time on screen is in the server's
  time zone, the one schedules run in, with the zone named next to schedules when the browser is elsewhere. No page
  is wider than a 390 px phone (Sources, Recovery kit, the snapshot browser with two-line rows); touch targets are
  44 px on a phone; Settings puts labels above values there. Keyboard: table rows are reachable with Tab and open
  with Enter; the `⋯` menu takes arrows, Home/End, Enter and Escape and gives focus back; dialogs keep Tab inside,
  start on the first field or Cancel (never a danger button), return focus when closed, and keep their title and
  buttons in view while the body scrolls. Forgetting a repository asks for its name. Sources shows the last 14 runs;
  an Overview row opens the source and has a `⋯` menu; More shows who is signed in and Recovery kit steps left.
  A browser test (headless Chromium, skipped without it) checks phone widths and the folder checkbox.

- Inbox sources for agents ([docs/inbox.md](docs/inbox.md)): `inbox://<name>`, no schedule; each upload is a snapshot
  tagged `agent:<token>`, `session:<label>` and `mcp`, with the agent's note in the new optional snapshot field `note`
  (FORMAT.md; older readers ignore it). MCP tools `inbox_put` (inline, up to 8 MiB), `inbox_upload_url` + `inbox_commit`
  (one-time PUT links, 15 minutes) and `inbox_list`. Limits per inbox (`inbox: { maxBytes, maxFiles, allowedExt }`);
  a refused upload stores nothing and says why with a code (`too_large`, `too_many_files`, `type_not_allowed`,
  `no_access`, `repo_full`, `invalid`). A new token scope `inbox` with the list of inboxes a token may write to (no
  reading, no deleting). Web UI: Inbox type in the source wizard (Where → Keep → Review), the inbox page (uploads with
  Uploading / OK / Rejected / Interrupted, connect an agent, keep and limits, upload tokens), Inbox filter in Sources,
  inbox access for tokens in Access. API: `GET /api/sources/:name/uploads`, `PUT /api/tokens/:name/inbox`.
- `restore_get` (MCP, scope restore): a restored file up to 8 MiB comes back in the reply (text or base64); a folder or a
  bigger file as a one-time link to a `.tar.zst` (one download, 15 minutes). Every delivery is a `download` run in the
  history with the token's name. The web UI's Download .tar.zst uses the same links
  (`POST /api/repos/:name/snapshots/:id/download`).

- S3-compatible storage (AWS S3, Backblaze B2, Cloudflare R2, Hetzner, Wasabi, MinIO…) through Bun's built-in S3 client:
  `s3://endpoint/bucket/prefix` (`s3+http://` for plain http). In the config: `s3: { region, pathStyle, keysFile }`, the
  keys in a separate file; on the command line `?region=…&path-style=1` and `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`.
  Clients back up through the server to S3 like to any other storage. Web UI: S3 in Add repository with provider
  presets, the address preview and Test connection (writes, reads and deletes a test object; explains the error and
  points at the field). `softLimit` gives a bucket a size for the card and the "almost full" notification
  (Set soft limit… in the card menu). New S3 repositories check 2% of the data by default (reads are billed).

## 0.1.0-beta.3 — 2026-12-11

- Installer: after the first install it points to the web UI (address and token) instead of manual config steps. The
  client install command falls back to wget where curl is missing (a fresh Debian has only wget).
- Notifications (docs/notifications.md): webhook (JSON or plain text for ntfy, optional HMAC signature and extra headers) and Telegram
  channels, each with its own events: `run-failed`, `check-failed`, `client-offline`, `repo-full`, `weekly-summary`
  (own schedule per channel). A failure alerts once, then at most every 6 hours while it lasts; "works again" goes once to the
  same channels. Retries with backoff in the background; deliveries kept for 30 days. Config `notifications`; API
  `GET/POST /api/notifications`, `PUT/DELETE /api/notifications/:name`, `POST /api/notifications/:name/test`; web UI
  Settings → Notifications (send a test before saving, pause, Telegram chat detection).
- What is failing now: `GET /api/problems` and the MCP tool `problems_list`. The Overview shows a banner while
  sources are failing.
- Clients in the web UI: a **Clients** page (state, host, version, last seen, sources; add with the install command, waits
  for the machine to connect; remove), a client type in the source wizard that reads the folder on the machine, the client's
  state on the source page, a Clients filter in Sources. API: `GET/POST /api/clients`, `DELETE /api/clients/:name`.
- `GET /api/client/poll` now answers `{ job, request }`: the server can ask a client to read a folder. Clients older than
  this version ignore `request`; the wizard then says so, and backups work as before.
- A damaged snapshot file no longer stops every backup of its repository. Unreadable snapshots are left out of the
  list (the previous snapshot becomes the parent); the backup run ends with a warning that names them, `check` reports
  each one as an error with the reason (contents changed after writing, or intact but sealed with another key), and
  `prune` refuses to run until they are removed. `arca forget --id <id>` and `POST /api/repos/:name/forget` remove
  them.
- `check` reports structured problems (missing or damaged pack, blob that fails authentication, data not in the index,
  unreadable tree or snapshot file, unreferenced pack) with the snapshots and files each one reaches. The last result is
  kept per repository: `GET /api/integrity`, MCP `repo_integrity`, and `integrity` in `/api/overview`. Prune stays paused
  until a check comes back without errors.
- **Repair index** (`arca repair-index [--read-data] [--dry-run]`, `POST /api/repos/:name/repair-index`, run kind
  `repair`): drops index entries for missing or damaged data, so the next backup uploads those files again.
- Web UI: Snapshots shows unreadable snapshot files ("Cannot be read") and snapshots with damaged files, a problems
  banner and a Status filter; forgetting an unreadable snapshot asks to type `forget`. Repositories shows the check
  result: counters, the steps to take in order (forget, repair index, back up, check again) with what is already done,
  and every problem with its advice. The snapshot browser marks files whose data is damaged.
- SFTP: every upload is fsynced on the server (`fsync@openssh.com`) before it gets its final name, and its size is
  checked. Before, a power cut a few seconds after a backup could leave an empty snapshot file under a valid name.

## 0.1.0-beta.2 — 2026-10-30

- Clients (`arca client`, docs/clients.md): a machine backs up its own folders to the server. Sources
  `client://<client>/<folder>`; the client long-polls for jobs (works behind NAT), chunks, deduplicates and
  encrypts locally, and writes through an append-only storage proxy on the server (new content-named files and
  locks only, checked by hash). Schedules, history, live progress, cancel and retention work as for other sources.
  `arca client add|list|remove` on the server, `arca client enroll|run` on the machine, `install.sh --client`,
  the `arca-client` systemd unit. Client tokens (scope `client`) work only for the client API.
- Web UI in the same binary: sign-in with a token (session cookie), overview, sources, snapshots with a file
  browser (new/changed against the parent), restore of selected files with verification, runs with live
  progress (server-sent events), repositories (create, check, prune with a preview), tokens with scopes and
  expiry, a five-step source wizard with SSH setup, recovery kit, settings; light/dark, desktop and phone,
  English and Ukrainian (picked from the browser, switchable on the sign-in page and in Settings).
- The config file can be changed through the API (admin): atomic write, full validation, applied live.
- File search across snapshots, forget by id, restore of several paths, prune dry-run, run log and
  queued status in the history, triggers carry the token name, snapshots are tagged scheduled/manual/mcp.

## 0.1.0-beta.1 — 2026-10-30

First beta. Repository format v1.

- One-line installer (`install.sh`): downloads and verifies the release, installs it into `/opt/arca`,
  writes a minimal config with an admin token on the first run, starts the systemd service; updates and uninstalls.
- Core: directory snapshots with exclusions, content-defined chunk deduplication (FastCDC), zstd,
  AES-256-GCM, a separate password-protected key per repository (scrypt), multiple passwords.
- Storage: local folder, SFTP (via the system OpenSSH).
- Sources: local folders and folders on other machines over SSH (`ssh://user@host/path`): the server pulls
  the state with a single `find` and the contents of changed files in a single `tar` stream. The forced command
  `arca-src` limits a key to reading selected folders (docs/ssh-sources.md).
- Maintenance: retention (`forget`), garbage collection (`prune`), integrity check (`check --read-data`), locks in storage.
- Server (`arca serve`): scheduled backups, prune and check, run history, HTTP API with tokens and scopes.
- MCP for agents: browsing sources and snapshots, starting a backup and a check, restoring on the server.
- `arca-restore`: a separate binary that restores without the server or a config, only reading the storage.
