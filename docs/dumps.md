# Database dumps and commands

A **command source** backs up the output of a command instead of a folder. Its stdout becomes one file in the snapshot:
a `pg_dump` becomes `gitea-db.sql`. **Hooks** are commands that run before and after the backup of any source, for
example to stop an app while its folder is copied.

## Command sources

In the web UI: **Sources → New source → A command**. Pick where it runs and what it runs:

| Preset | Runs | File |
| --- | --- | --- |
| PostgreSQL | `pg_dump -U <user> -d <db> --no-owner` (or `pg_dumpall -U <user>` for all databases) | `<source>.sql` |
| MySQL / MariaDB | `mariadb-dump` (or `mysqldump`) `--single-transaction --quick --routines --skip-dump-date -u <user> <db>` | `<source>.sql` |
| SQLite | `sqlite3 -readonly <file> .dump` | `<source>.sql` |
| Custom | one command line of your own | `<source>.out` |

PostgreSQL and MySQL run either in a Docker container (`docker exec <container> …`) or on the host itself. The wizard
lists the running containers and reads a container's `POSTGRES_DB` / `POSTGRES_USER` (or the MySQL / MariaDB ones) to
fill in the database and the user. **Test** runs the command once, counts the output and checks it, and stores nothing.

The command runs in one of three places:

- **this server** (`command://local`): presets start as argv, never through a shell; a custom command goes to `sh -c`;
- **over SSH** (`ssh://user@host`): through the forced command `arca-src` on that machine, see below;
- **a client** (`client://<client>/`): the client builds the same commands, if its `client.json` allows them.

A run fails, and no snapshot is made, when:

- the command exits with a non-zero code;
- it prints less than the minimum (1 KiB by default): an empty dump is not a backup;
- a preset's dump has no closing line (`-- PostgreSQL database dump complete`, `-- Dump completed`, `COMMIT;`), even
  with exit code 0: a dump cut off in the middle is an error, not a smaller backup;
- it runs longer than the limit (1 hour by default) and is stopped.

### Passwords

PostgreSQL in its official image trusts local connections, so usually no password is needed. When one is, the wizard
keeps it on the server in a file of its own (mode 600) next to the config. It is passed only in an environment variable
(`PGPASSWORD`, `MYSQL_PWD`, forwarded with `docker exec -e`), never in argv or the logs. Over SSH it is the first line
of stdin. On a client the password stays on that machine, see [Commands on a client](#commands-on-a-client).

### Restoring a dump

A snapshot of a command source opens as the dump itself: size, the closing line, the first lines, and **Load it back**,
which shows the command to load it into a database:

```sh
psql -v ON_ERROR_STOP=1 -U gitea -d gitea_check < gitea-db.sql
mariadb -u shop shop_check < shop-db.sql
sqlite3 app-check.db < app-db.sql
```

Load into a new, empty database first and look at it before replacing anything. `--no-owner` keeps the PostgreSQL dump
free of `ALTER … OWNER TO`, so it loads as whatever user you run `psql` as. **Download raw** gives the `.sql` file as is
(not a `.tar.zst`).

pg_dump 16.10 and later wraps the dump in `\restrict <key>` / `\unrestrict <key>` with a random key (a fix for
CVE-2025-8714). Arca does not pass `--restrict-key`: those lines are harmless to `psql`, and Arca looks for the closing
line within the last 4 KiB, after them.

### Deduplication

A dump is cut into chunks like any file, but it is one file that changes every time. A small dump (one chunk) is stored
whole on each run. In a large one, unchanged tables mostly give the same chunks, and only the changed parts and the
edges (the random `\restrict` key) are new.

## Commands over SSH: arca-src

Over SSH the server never sends a command line to a shell. The key is tied to the forced command `arca-src`, and the
line in `authorized_keys` says what it may run:

```
restrict,from="192.0.2.10",command="/usr/local/bin/arca-src --dump postgres:gitea-db --dump mysql:@host" ssh-ed25519 AAAA… arca-src
```

| Argument | Allows |
| --- | --- |
| `<directory>` | reading a folder (folder sources, see [ssh-sources.md](ssh-sources.md)) |
| `--dump postgres:<container>` | pg_dump / pg_dumpall in that container |
| `--dump postgres:@host` | pg_dump on the host itself |
| `--dump mysql:<container>`, `--dump mysql:@host` | the same for MySQL / MariaDB |
| `--dump sqlite:<absolute path>` | `sqlite3 -readonly <path> .dump` |
| `--run '<command>'` | exactly this command line (custom commands and hooks) |

A `--dump` is a pattern: the server asks for `dump postgres:gitea-db db=gitea user=gitea`, and arca-src checks the
names (letters, digits, `_ . -`), builds the command itself and runs it without a shell. Any database in that container
can be dumped, but nothing else can be run. A `--run` must match the requested line exactly. The wizard builds the
whole line from every source on that `user@host` and marks what is new; copy it over the old one.

### Installing arca-src

The Arca server serves the script at `/arca-src.sh` (no token needed). The wizard shows one command that downloads it
from the server's address, checks its sha256 and installs it:

```sh
f=$(mktemp) && curl -fsSL http://backup.lan:7350/arca-src.sh -o "$f" && echo "<sha256>  $f" | sha256sum -c && sudo install -m 755 "$f" /usr/local/bin/arca-src
```

**Test connection** asks `arca-src version`. A script from before command sources does not know it, and version 2
compared allowed commands as grep patterns (a request with a line break could run a second command): for both the
wizard says the script is old and offers the same command. Update version 2 wherever it is installed. The new script reads folders exactly as the old one did, so
replacing it does not break folder sources.

A dump in a container runs under a small `sh` wrapper that keeps its pid in `/tmp/arca-dump-<tag>.pid` inside the
container (`<tag>` is random per run). `docker exec` does not stop what it started when its client goes, so a cancel
(or a dropped SSH connection) then stops exactly that process and its children, and nothing else. Version 3 of
`arca-src` still works but leaves such a dump running in the container until it ends; version 4 stops it.

### Docker

For `docker exec` the `arca-src` user must be in the `docker` group: `usermod -aG docker arca-src`. **Membership in
the docker group is as good as root** on that machine. arca-src limits what the key can ask for, but whoever gets a
shell as `arca-src` can do anything. Keep the key on the Arca server only, keep `from=` in the line, and prefer a
database server on the host (`@host`) with a database user that can only read, if root access is a concern.

### New lines need a new connection

sshd reads the options of a key (the `command=` line) only when a connection is made. The server opens a fresh SSH
connection for the wizard and at the start of each run with commands, so a changed line is used at once.

## Commands on a client

A client runs only what its `/etc/arca/client.json` allows, so a server (or a stolen server token) cannot make it run
anything else:

```json
{
  "server": "http://backup.lan:7350",
  "token": "arca_…",
  "allowDumps": ["postgres:gitea-db", "sqlite:/var/lib/app/app.db"],
  "allowCommands": ["systemctl stop app", "systemctl start app"]
}
```

`allowDumps` takes the same patterns as `--dump`; `allowCommands` takes exact command lines (custom commands and
hooks). Restart `arca-client` after changing the file. A refused command fails the run with the line to add.

A database password for a dump on a client is kept on the client, never on the server. Put it in a file only root can
read, and name the file in `dumpPasswords` under the same pattern as in `allowDumps`. The pattern is the dump target
(`postgres:@host`, `postgres:<container>`), so there is one password per host or container: every database dumped
there gets the same one.

```sh
sudo sh -c 'umask 077; cat > /etc/arca/gitea-db.pass'   # type the password, Enter, Ctrl-D
```

```json
"dumpPasswords": { "postgres:gitea-db": "/etc/arca/gitea-db.pass" }
```

The client reads the first line at each run and passes it as `PGPASSWORD` / `MYSQL_PWD` (to Docker with `-e NAME`,
without the value), so it is not in the command, the process list, the server's API or its logs. A file that others can
read is refused (`chmod 600`). The wizard shows these steps and, after **Check** or **Test**, whether the client has a
password file for that database.

## Hooks: before and after

Any source except an inbox can run a command before and after its backup, on the machine of the source: on this server
for local folders and command sources, through `arca-src --run` over SSH, on the client for client sources.

- **Before** runs first. If it fails (non-zero exit or the time limit), the backup does not start, unless it is set to
  back up anyway.
- **After** runs after the backup, also after a failure or a cancel, unless it is set to run only after a snapshot.
  This is where a stopped app is started again.
- Each has a time limit (10 minutes by default). Both are logged in the run, with their output and duration.

The commands get these variables: `ARCA_SOURCE` (the source name), `ARCA_RUN` (the run id), and for after also
`ARCA_STATUS` (`ok`, `warning` or `error`) and `ARCA_SNAPSHOT` (the snapshot id, if one was made).

When after fails but the snapshot was saved, the run is a **warning** and the notification is a failed run titled
"After command failed…". The run page says what may still be stopped and has **Run After command again**.

## Config format

```json
"sources": {
  "gitea-db": {
    "path": "ssh://arca-src@db-host",
    "repo": "main",
    "schedule": "30 2 * * *",
    "ssh": { "forced": true, "identity": "/etc/arca/source_ed25519" },
    "command": { "preset": "postgres", "container": "gitea-db", "db": "gitea", "user": "gitea" }
  },
  "shop-db": {
    "path": "command://local",
    "repo": "main",
    "command": { "preset": "mysql", "container": "@host", "db": "shop", "user": "backup",
                 "passwordFile": "/etc/arca/shop-db.secret", "timeoutSec": 1800 }
  },
  "app": {
    "path": "/srv/app/data",
    "repo": "main",
    "hooks": {
      "before": { "command": "systemctl stop app", "timeoutSec": 120 },
      "after": { "command": "systemctl start app" }
    }
  }
}
```

`command` fields: `preset` (`postgres`, `mysql`, `sqlite`, `custom`), `container` (a name or `@host`), `db` (a name or
`all`), `user`, `file` (sqlite), `command` (custom), `fileName`, `timeoutSec` (3600), `minBytes` (1024),
`passwordFile`. Hook fields: `command`, `timeoutSec` (600), `onFail` for before (`stop` or `continue`), `when` for
after (`always` or `success`). Commands and hooks over SSH need `ssh.forced: true`.
