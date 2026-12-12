#!/bin/sh
# arca-src: forced command for an Arca SSH source.
#
# Installation on the source machine (details in docs/ssh-sources.md and docs/dumps.md):
#   install -m 755 arca-src.sh /usr/local/bin/arca-src
#   in ~/.ssh/authorized_keys of the reader user, on one line:
#   restrict,from="192.0.2.10",command="/usr/local/bin/arca-src /srv/data /etc/nginx" ssh-ed25519 AAAA… arca
#
# Arguments say what is allowed:
#   <directory>               may be read (list, read)
#   --dump postgres:<container> | postgres:@host | mysql:<container> | mysql:@host | sqlite:<absolute path>
#                             database dumps by this pattern: arca-src builds the command itself from checked
#                             parameters (database and user names: letters, digits, _ . -) and runs it without a shell
#   --run '<command>'         exactly this command line (custom commands and hooks)
# Requests from the server:
#   arca-src version                       what this script can do (always allowed)
#   arca-src list <dir in base64url>       state of all files (find -printf, NUL separators)
#   arca-src read <dir in base64url>       contents of the files listed on stdin (tar)
#   arca-src dump <target> db=<name>|all user=<name> [password=stdin]
#                                          a dump; the password is the first line of stdin
#   arca-src run <command in base64url>    an allowed command; ARCA_* variables come as lines on stdin
#   arca-src check dump <target> | check run <command in base64url>
#                                          exit 0 if allowed, 3 if not; runs nothing
#   arca-src containers                    names and images of running Docker containers
#   arca-src defaults <container>          its POSTGRES_DB / POSTGRES_USER (or MySQL / MariaDB) variables only
# Everything else is rejected with exit code 2.
set -eu
VERSION=4
# The checks below compare bytes: character ranges must not depend on the locale. The caller's locale is given back
# to the commands that are run (own_locale).
if [ "${LC_ALL+set}" = set ]; then caller_lc_all=$LC_ALL; caller_lc_set=1; else caller_lc_all=; caller_lc_set=; fi
LC_ALL=C
export LC_ALL
own_locale() { if [ -n "$caller_lc_set" ]; then LC_ALL=$caller_lc_all; export LC_ALL; else unset LC_ALL; fi; }
die() { echo "arca-src: $*" >&2; exit 2; }
deny() { echo "arca-src: $*" >&2; exit 3; }
NL='
'
CR=$(printf '\r')

dumps=
runs=
dirs=
while [ $# -gt 0 ]; do
  case "$1" in
    --dump) [ $# -ge 2 ] || die "--dump needs a value"; dumps="$dumps$2$NL"; shift 2 ;;
    --run) [ $# -ge 2 ] || die "--run needs a value"; runs="$runs$2$NL"; shift 2 ;;
    *) dirs="$dirs$1$NL"; shift ;;
  esac
done
cmd=${SSH_ORIGINAL_COMMAND:-}
# Always answered: the server tells an old script (which refuses this) from a new one.
if [ "$cmd" = "arca-src version" ]; then
  echo "arca-src $VERSION list read dump run check containers defaults"
  exit 0
fi
[ -n "$dumps$runs$dirs" ] || die "nothing is allowed (give directories, --dump or --run in authorized_keys)"
# A request is one line: a line break could carry a second request or command.
case "$cmd" in *"$NL"* | *"$CR"*) die "invalid request" ;; esac

# base64url → one line of text; fails on anything else. "$(…)" drops trailing line breaks and the shell drops NUL
# bytes, so the text is encoded back and must give the same string: what is checked is exactly what was sent.
unb64() {
  e=$1
  case "$e" in "" | *[!A-Za-z0-9_-]*) return 1 ;; esac
  p=$e
  while [ $(( ${#p} % 4 )) -ne 0 ]; do p="$p="; done
  { t=$(printf '%s' "$p" | tr '_-' '/+' | base64 -d); } 2>/dev/null || return 1
  case "$t" in "" | *"$NL"* | *"$CR"*) return 1 ;; esac
  [ "$(printf '%s' "$t" | base64 | tr -d '\n=' | tr '/+' '_-')" = "$e" ] || return 1
  printf '%s' "$t"
}
# Is $1 exactly one of the lines of $2? Compared as strings, never as patterns.
allowed_in() {
  [ -n "$1" ] || return 1
  rest=$2
  while [ -n "$rest" ]; do
    line=${rest%%"$NL"*}
    case "$rest" in *"$NL"*) rest=${rest#*"$NL"} ;; *) rest= ;; esac
    [ "$line" = "$1" ] && return 0
  done
  return 1
}
valid_container() { case "$1" in "" | [!A-Za-z0-9]* | *[!A-Za-z0-9_.-]*) return 1 ;; esac; [ ${#1} -le 128 ]; }
valid_name() { case "$1" in "" | [!A-Za-z0-9_]* | *[!A-Za-z0-9_.-]*) return 1 ;; esac; [ ${#1} -le 63 ]; }
# A dump target from a request: sqlite paths come in base64url.
target_of() {
  case "$1" in
    sqlite:*) p=$(unb64 "${1#sqlite:}") || die "invalid path"
      case "$p" in /*) ;; *) die "path must be absolute" ;; esac
      case "/$p/" in */../* | */./*) die "paths with . or .. are not allowed" ;; esac
      printf 'sqlite:%s' "$p" ;;
    postgres:* | mysql:*) c=${1#*:}
      [ "$c" = "@host" ] || valid_container "$c" || die "invalid container name"
      printf '%s' "$1" ;;
    *) die "unknown dump target" ;;
  esac
}
shell_exec() {
  own_locale
  if command -v bash >/dev/null 2>&1; then exec bash -o pipefail -c "$1"; else exec sh -c "$1"; fi
}

case "$cmd" in
  "arca-src containers")
    exec docker ps --format '{{.Names}}	{{.Image}}' ;;

  "arca-src defaults "*)
    c=${cmd#arca-src defaults }
    valid_container "$c" || die "invalid container name"
    env=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$c") || exit 1
    printf '%s\n' "$env" | grep -E '^(POSTGRES_DB|POSTGRES_USER|MYSQL_DATABASE|MYSQL_USER|MARIADB_DATABASE|MARIADB_USER)=' || true
    exit 0 ;;

  "arca-src check dump "*)
    t=$(target_of "${cmd#arca-src check dump }")
    allowed_in "$t" "$dumps" && exit 0
    deny "dump not allowed: $t" ;;

  "arca-src check run "*)
    c=$(unb64 "${cmd#arca-src check run }") || die "invalid command"
    allowed_in "$c" "$runs" && exit 0
    deny "command not allowed: $c" ;;

  "arca-src run "*)
    c=$(unb64 "${cmd#arca-src run }") || die "invalid command"
    allowed_in "$c" "$runs" || die "command not allowed: $c"
    # Variables for the command: only ARCA_* names with plain values.
    while IFS= read -r line; do
      case "$line" in
        ARCA_SOURCE=* | ARCA_STATUS=* | ARCA_SNAPSHOT=* | ARCA_RUN=*)
          case "${line#*=}" in *[!A-Za-z0-9_.:@+-]*) ;; *) export "$line" ;; esac ;;
      esac
    done
    shell_exec "$c" ;;

  "arca-src dump "*)
    set -f
    # shellcheck disable=SC2086
    set -- ${cmd#arca-src dump }
    [ $# -ge 1 ] || die "invalid dump request"
    t=$(target_of "$1")
    shift
    allowed_in "$t" "$dumps" || die "dump not allowed: $t"
    db= user= all= pw= seen=
    for a in "$@"; do
      k=${a%%=*}
      case " $seen " in *" $k "*) die "repeated parameter: $k" ;; esac
      seen="$seen $k"
      case "$a" in
        db=*) db=${a#db=}; valid_name "$db" || die "invalid database name" ;;
        user=*) user=${a#user=}; valid_name "$user" || die "invalid user name" ;;
        all) all=1 ;;
        password=stdin) IFS= read -r pw || true ;;
        *) die "unknown parameter: $k" ;;
      esac
    done
    case "$t" in
      sqlite:*)
        [ -z "$db$user$all$pw" ] || die "sqlite takes no parameters"
        own_locale
        exec sqlite3 -readonly "${t#sqlite:}" .dump ;;
    esac
    [ -n "$user" ] || die "user is required"
    if [ -n "$all" ]; then [ -z "$db" ] || die "db and all together"; else [ -n "$db" ] || die "db or all is required"; fi
    c=${t#*:}
    kind=${t%%:*}
    if [ "$kind" = postgres ]; then
      var=PGPASSWORD
      if [ -n "$all" ]; then set -- pg_dumpall -U "$user"; else set -- pg_dump -U "$user" -d "$db" --no-owner; fi
    else
      var=MYSQL_PWD
      # Old MariaDB images only have mysqldump.
      if [ "$c" = "@host" ]; then probe=$(command -v mariadb-dump || true); else probe=$(docker exec "$c" sh -c 'command -v mariadb-dump' || true); fi
      tool=mysqldump
      [ -z "$probe" ] || tool=mariadb-dump
      set -- "$tool" --single-transaction --quick --routines --skip-dump-date -u "$user"
      if [ -n "$all" ]; then set -- "$@" --all-databases; else set -- "$@" "$db"; fi
    fi
    own_locale
    if [ -n "$pw" ]; then export "$var=$pw"; fi
    [ "$c" != "@host" ] || exec "$@"
    # docker exec does not stop what it started when its client goes (a cancel, a dropped connection): the dump's pid
    # goes into a file named by a tag of this run, and if the dump did not end well exactly that process is stopped.
    tag=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
    in_run='f=/tmp/arca-dump-$1.pid; shift; "$@" & p=$!; echo $p >"$f"; wait $p; c=$?; rm -f "$f"; exit $c'
    in_stop='f=/tmp/arca-dump-$1.pid; [ -f "$f" ] || exit 0; p=$(cat "$f"); k=$p; for s in /proc/[0-9]*/stat; do set -- $(sed "s/.*) //" "$s" 2>/dev/null); if [ "${2:-}" = "$p" ]; then d=${s#/proc/}; k="$k ${d%/stat}"; fi; done; kill $k 2>/dev/null; rm -f "$f"'
    if [ -n "$pw" ]; then set -- docker exec -e "$var" "$c" sh -c "$in_run" arca-dump "$tag" "$@"; else set -- docker exec "$c" sh -c "$in_run" arca-dump "$tag" "$@"; fi
    "$@" &
    p=$!
    trap 'kill "$p" 2>/dev/null || true' HUP INT TERM PIPE
    st=0
    wait "$p" || st=$?
    if [ "$st" != 0 ]; then
      wait "$p" 2>/dev/null || true
      docker exec "$c" sh -c "$in_stop" arca-stop "$tag" </dev/null >/dev/null 2>&1 || true
    fi
    exit "$st" ;;

  "arca-src list "*) op=list; enc=${cmd#arca-src list } ;;
  "arca-src read "*) op=read; enc=${cmd#arca-src read } ;;
  *) die "command not allowed" ;;
esac

root=$(unb64 "$enc") || die "invalid path"
case "$root" in /*) ;; *) die "path must be absolute" ;; esac
case "/$root/" in */../* | */./*) die "paths with . or .. are not allowed" ;; esac
ok=
set -f
IFS=$NL
for allowed in $dirs; do
  allowed=${allowed%/}
  case "$root" in "$allowed" | "$allowed"/*) ok=1 ;; esac
done
unset IFS
set +f
[ -n "$ok" ] || die "directory not allowed: $root"
[ -d "$root" ] || die "no such directory: $root"

# The commands must match src/sources/ssh.ts (FIND_PRINTF, TAR_FLAGS).
export LC_ALL=C
if [ "$op" = list ]; then
  exec find "$root" -mindepth 1 -printf '%y %m %U %G %T@ %s %i\0%P\0%l\0'
else
  cd "$root"
  exec tar --null --no-recursion --hard-dereference --warning=no-file-changed -T - -cf -
fi
