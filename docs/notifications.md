# Notifications

Arca can tell you when something goes wrong: a run fails, a check fails, a client stops calling in, or the storage
fills up. It also says when things work again. Channels are set up in the web UI (**Settings → Notifications**) or in
the config file.

## Channels

| Type | What it does |
| --- | --- |
| `webhook` | POSTs the message to a URL: n8n, Home Assistant, ntfy, a chat bridge, your own script. JSON by default, or plain text (`"format": "text"`). With a secret, the body is signed. |
| `telegram` | Sends a message to a Telegram chat through your bot (`sendMessage`). |

Every channel has its own list of events:

| Event | When |
| --- | --- |
| `run-failed` | A backup, prune, restore or [copy](copies.md) ended with an error. Sent once; while it keeps failing, a reminder at most every 6 hours. |
| `check-failed` | A repository check found damaged or missing data. Same rules as `run-failed`. |
| `restore-test-failed` | A [restore test](restore-test.md) found files that do not restore as backed up, or could not start. Same rules as `run-failed`. |
| `client-offline` | A client has not called in for `clientOfflineHours` (default 24). |
| `repo-full` | The storage's disk is at least `repoFullPercent` full (default 85). Only storage that reports its size (SFTP, local). Sent again only after it drops 5 points below the limit and fills up again. |
| `weekly-summary` | On the channel's `weeklyAt` schedule (cron, default `0 9 * * 1`: Mondays at 09:00 server time): the week's runs, warnings and what to check. Off unless chosen. |

When a failing source, check, prune or restore test works again, or an offline client is back, the channels that got the alert
receive one `recovered` message. Restores alert on every failure and have no "works again". Interrupted runs and runs
with warnings do not alert (warnings go to the weekly summary).

A new channel gets every event except `weekly-summary`. A paused channel (`"enabled": false`) sends nothing.

Delivery never holds up a run. A message that cannot be delivered is retried three times (after 5 s, 30 s and 2 min),
each attempt with a 10 s timeout. Deliveries are kept for 30 days (at most 200 per channel); the Notifications page
shows the last 7 days (and older ones on request); a failing channel is also shown on the Overview.

## Config

```json
"notifications": [
  {
    "name": "n8n",
    "type": "webhook",
    "url": "https://n8n.example.org/webhook/arca",
    "secretFile": "/etc/arca/n8n-hook.secret",
    "headersFile": "/etc/arca/n8n-hook.headers",
    "events": ["run-failed", "check-failed", "restore-test-failed", "client-offline", "repo-full"]
  },
  {
    "name": "ntfy",
    "type": "webhook",
    "url": "https://ntfy.example.org/arca-backups",
    "format": "text",
    "events": ["run-failed", "client-offline"]
  },
  {
    "name": "phone",
    "type": "telegram",
    "botTokenFile": "/etc/arca/telegram-bot.secret",
    "chatId": "123456789",
    "events": ["run-failed", "check-failed", "weekly-summary"],
    "clientOfflineHours": 12,
    "weeklyAt": "0 18 * * 5"
  }
]
```

Names are free text (up to 64 characters, no `/`), unique regardless of case. Secrets live in files (mode 600), like
repository passwords; the web UI writes them next to the config. The API never returns a webhook secret or a bot
token, nor the values of extra headers (only whether a secret is set, the header names and a masked hint of the
token).

## Webhook message

```json
{
  "event": "run-failed",
  "severity": "error",
  "title": "Backup of docs failed",
  "text": "Cannot read /srv/docs: No such file or directory",
  "subject": { "kind": "source", "name": "docs" },
  "runId": 42,
  "time": "2026-12-11T18:00:03.144Z",
  "server": "backup-host"
}
```

`event` is one of the events above, `recovered` or `test`; `severity` is `error`, `warning`, `ok` or `info`;
`subject.kind` is `source`, `repo`, `client` or `server`. Headers: `X-Arca-Event: <event>` and, with a secret,
`X-Arca-Signature: sha256=<hex HMAC-SHA256 of the raw body with the secret>`. Any 2xx answer counts as delivered.

`headersFile` (web UI: **Headers**) adds request headers, one `Name: value` per line, e.g.
`Authorization: Bearer <token>` for a receiver that wants a token. Like the secret, the file is mode 600 and the API
returns only the header names.

With `"format": "text"` the body is just `text`, plus the headers `Title`, `Priority` and `Tags` that
[ntfy](https://ntfy.sh) understands: POST to `https://<ntfy server>/<topic>`.

Checking the signature in Node or Bun:

```js
const expected = "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
const ok = timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers["x-arca-signature"] ?? ""));
```

## Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Add the bot to a chat (or open a chat with it) and send `/start` there.
3. In **Add channel → Telegram**, paste the token and press **Detect**: the chats that wrote to the bot are listed.
   Pick one (or type the chat id; group ids are negative) and press **Send test**.

`ARCA_TELEGRAM_API` changes the Bot API address (default `https://api.telegram.org`), e.g. for a local Bot API server.

## When the server itself is down

A server without power sends nothing. Two things help:

**Missed runs.** Arca remembers the last minute its scheduler handled. After a start, a sleep or a clock that jumped
forward, backups, checks and scheduled copies whose time passed meanwhile run once each, however many times they missed, about two
minutes later so that the network and the clients are back. Their trigger says when they were due ("caught up, was due
at 03:30"; `schedule:missed <time>` in the API).

- **Cut off.** A scheduled backup, check or copy that was queued or running when the server went down (a power cut, a
  shutdown, a restart) starts once more in the same way; its trigger is "run again, #123 was cut off"
  (`schedule:repeat 123`). If the second one is cut off
  too, it is left until the next scheduled time: the backup itself may be what takes the machine down. Runs somebody cancelled,
  and runs started by hand or through the API, are not repeated.
- Not caught up: prunes and restore tests (they wait for their next time), sources added and schedules changed while
  the server was off, whatever has run since the missed time, and anything before the first start of a version that
  has this.
- A source on a client that has not called in yet waits for it, without a failed run, until its next scheduled time.
- A clock set back by less than a day runs nothing twice: schedules wait until it passes the last handled minute.
- Daylight saving time: a time of day that the change skips runs right after it, one that comes twice runs once.
- On by default. Off: **Settings → Server → Missed runs**, or `"catchUp": false` in the config.

**Heartbeat.** Arca calls an address with GET every few minutes while its scheduler works (**Settings → Heartbeat**).
When the calls stop, the service behind the address tells you. It should run on another machine.

- [Healthchecks.io](https://healthchecks.io) (or your own copy): create a check, set its period to the interval in
  Arca and a grace time of a few minutes, and paste the ping URL.
- Uptime Kuma: add a monitor of the type Push, set its heartbeat interval a little longer than Arca's, and paste the
  push URL.

**Only while no source is failing** holds the calls back while the last backup of any source is an error, so the
service also reports backups that keep failing. A call has 10 s to answer with a 2xx; redirects are not followed.
After a failure Arca tries again every minute; Settings shows the last call and the last success. A failed call
affects nothing else and sends no notification.

The address usually holds a secret, so it lives in its own file (mode 600) and is never shown again: the web UI, the
API, the log and error messages show at most its host. In the config:

```json
"heartbeat": { "urlFile": "/etc/arca/heartbeat.secret", "everyMinutes": 5, "onlyWhenHealthy": true }
```

`everyMinutes` is 1 to 1440 (5 when left out).

## What is failing now

`GET /api/problems` (read scope) and the MCP tool `problems_list` list the sources whose last backup failed (since
when, how many failed runs, the last error), failing check or prune runs, offline clients and how full each storage
is.

## API

All of these need the admin scope.

| | |
| --- | --- |
| `GET /api/notifications` | channels (without secrets) with their last delivery, the deliveries of the last 7 days, the list of events |
| `GET /api/notifications/deliveries?before=<time>&limit=20` | older deliveries of all channels, newest first |
| `POST /api/notifications` | create: `{ name, type, events?, enabled?, url?, format?, secret?, headers?, botToken?, chatId?, clientOfflineHours?, repoFullPercent?, weeklyAt? }` |
| `PUT /api/notifications/:name` | change (a new `name` renames it and keeps its history); fields left out stay as they were, `"secret": null` removes the signature, `"headers": null` the extra headers, `"enabled": false` pauses |
| `DELETE /api/notifications/:name` | remove the channel and its secret files |
| `POST /api/notifications/:name/test` | send a test message now, one attempt; answers with the delivery |
| `POST /api/notifications/test` | test a channel that is not saved yet (same body as create; `existing` names a saved channel whose secrets to reuse) |
| `POST /api/notifications/telegram-chats` | `{ botToken }` or `{ existing }`: the bot's name and the chats that wrote to it |
| `PUT /api/settings` | `{ catchUp?, heartbeat?: { url?, everyMinutes?, onlyWhenHealthy? } }`; without `url` the saved address stays, `"heartbeat": null` turns it off |
| `POST /api/settings/heartbeat-test` | call `{ url }`, or the saved address, once now; answers `{ ok, status, error, ms }` |
