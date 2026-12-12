# Clients

A client is a machine that backs up its own folders to an Arca server: a laptop, a VPS, a box behind NAT,
anything the server cannot reach over SSH. It runs the same `arca` binary as a small service, `arca-client`.

How it works:

- The client calls the server, never the other way round, so it needs no open port. It asks for jobs with a long poll.
- Schedules, the queue, the run history, retention, prune and check stay on the server, exactly as for other sources.
  In the web UI and over MCP a client source looks like any other: start it, watch it live, cancel it.
- For a backup the client reads its folder, splits files into chunks, deduplicates and encrypts them **on the machine**,
  and sends only new, already sealed chunks. A changed byte in a large file costs one chunk, not the whole file.
- The client reaches the repository only through the server, and the server lets it only append: it may add data, index
  and snapshot files (their names are the sha256 of their contents, and the server checks that) and manage locks.
  It cannot delete or overwrite anything, read or change the keys, or touch the storage between jobs. A stolen client
  token cannot destroy existing backups.
- The repository password comes with each job and stays in memory. On disk the client keeps only the server address
  and its token (`/etc/arca/client.json`, mode 600).

Whoever controls the client can read what the client backs up, as on any machine with a backup key. **The key is the
repository's password, and it opens every snapshot in that repository**, not only the client's own: a client that
shares a repository with the server's sources or with other machines can read all of them. Arca does not forbid this
(a set of machines you trust alike may share one repository and gain deduplication across them), and the source
wizard warns when a client's repository already holds other sources. For a machine you do not fully trust, give it a
repository of its own, so that a compromised machine sees only its own snapshots. Deduplication then works within a
machine but not across machines.

## Setup

Below, `http://backup.lan:7350` is the Arca server and `laptop` is the name of the client.

**1. On the server**, create the client. In the web UI: **Clients → New client**. It shows the install command once
and tells you when the machine has connected. On the command line:

```sh
arca client add laptop --server http://backup.lan:7350
systemctl restart arca
```

It prints the client token (once) and the install command. A restart is needed only after this command: changes made in
the web UI apply at once.

**2. On the machine**, run the printed command:

```sh
curl -fsSL https://raw.githubusercontent.com/sanyadez/Arca/main/install.sh | sudo sh -s -- \
  --client --server http://backup.lan:7350 --token arca_…
```

No curl on the machine (a fresh Debian has only wget)? Use `wget -qO- …/install.sh | sudo sh -s -- …` instead.
It installs Arca, checks the token against the server, saves `/etc/arca/client.json` and starts `arca-client`.
With Arca already installed, `arca client enroll --server … --token …` does the same without the service.

**3. On the server**, create a repository for the client and add its folders as sources. In the web UI:
**Sources → New source → A client on the machine**. The wizard reads the folder on the machine (it needs the client online
and not in the middle of a backup), so you can pick what to include; a source can also be created while the machine is
offline. In the config file, the path of such a source is `client://<client>/<folder>`:

```json
"repos": {
  "laptop": { "url": "sftp://arca@nas.lan/data/laptop", "passwordFile": "/etc/arca/laptop.pass" }
},
"sources": {
  "laptop-home": {
    "path": "client://laptop/home/me",
    "repo": "laptop",
    "schedule": "0 13 * * *",
    "exclude": [".cache/", "node_modules/"],
    "skipCaches": true,
    "retention": { "daily": 14, "monthly": 6 }
  }
}
```

## Database dumps and hooks

A client source can also be a command (a database dump) and have before/after commands. The client runs only what
`/etc/arca/client.json` allows: `allowDumps` (patterns such as `postgres:gitea-db`) and `allowCommands` (exact command
lines). A database password, if one is needed, stays on the client: `dumpPasswords` names a password file per
dump target (one per host or container, shared by its databases). See [dumps.md](dumps.md#commands-on-a-client).

## When the client is offline

A run that starts while the client is offline fails at once with "Client laptop is offline (last seen …)", and the
Overview shows it. The next scheduled run tries again. A client that goes silent in the middle of a backup fails the
run after three minutes; the half-written data is not referenced by any snapshot and the next prune removes it.

## Commands

On the server (`--config`, default `/etc/arca/config.json`):

| Command | |
|---|---|
| `arca client add <name> [--server URL]` | create a client token and print the install command |
| `arca client list` | clients, when each was last seen, and their sources |
| `arca client remove <name>` | remove the client token (sources must not use it) |

The **Clients** page of the web UI does the same and shows each machine's state, host name, version and sources.

On the machine (`--client-config`, default `/etc/arca/client.json`):

| Command | |
|---|---|
| `arca client enroll --server URL --token T` | check the token and save the config |
| `arca client run` | wait for jobs and run them (what the `arca-client` service does) |

Restoring happens on the server (web UI, MCP, `arca restore`) or anywhere with `arca-restore` and the repository password.
Restoring straight onto the client is planned.
