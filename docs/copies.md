# A second copy in another repository

One repository is one place: if its disk dies, the data and the backup of it can be gone together. The usual advice is
3-2-1: three copies of the data, on two kinds of storage, one of them somewhere else. Arca copies snapshots from one
repository to another, so the second place needs no second backup of the sources: they are read once, and the copy is
made from the first repository.

The second repository has its own password and its own key. What is read from the first is decrypted, checked and
encrypted again for the second, in memory. Only what the second one does not have yet is read and sent.

## Set it up

1. Add the second repository (**Repositories → Add repository**): another machine over SFTP, a bucket, a WebDAV
   server. Keep its password in the recovery kit too, it is a different one.
2. On the first repository: **⋯ → Copy to another repository…**

| Setting | What it means |
|---|---|
| Copy to | The other repository. One target per repository; that one may be copied further. |
| When | After every backup (several in a row share one copy), or on a schedule. |
| Sources | All, or the ones you pick. |
| Which snapshots | All, the history so far included, or only those made from now on. |
| How long to keep the copies | Everything, or own rules: the last ones, daily, weekly, monthly, yearly, for each source. |

The card of the first repository then says how long ago the last copy was and how many snapshots it is behind. In
the second one, copied snapshots carry the tag "copy from …". Copies are runs of the type Copy: with progress, Cancel
and, when one fails, the [notification](notifications.md) `run-failed`. A scheduled copy missed while the server was off runs when it
is back. **⋯ → Copy to … now** starts one by hand.

## What is deleted, and what is not

- Retention, Forget and prune in the first repository delete nothing in the second. A mistake or bad retention rules
  in one place do not reach the other.
- Without rules of its own, the second repository keeps every copy and only grows. With rules, they are applied after
  each copy and touch only the copies, not what is backed up there directly. The space is freed by the prune of the
  second repository, so give it a prune schedule.
- A copy you remove from the second repository by hand is not copied again by the server.

## What it does not protect from

- **Two repositories on the same disk or the same machine.** The disk dies, and both are gone. Arca warns when it can
  tell: two folders on one disk, two addresses on one host. It cannot see that two NAS shares are one box.
- **A server that was taken over.** It holds the passwords and keys of both. Against that, use storage that keeps
  deleted data, such as a bucket with versioning and a key that cannot remove versions: [s3.md](s3.md).
- **Damage already in the backup.** A copy is as good as the snapshot it is made from. Data that does not decrypt is
  not copied: that snapshot is left out, the run ends with an error that names it, the other snapshots are
  copied. Once the first repository is repaired, the next copy brings the missing ones.
- A [restore test](restore-test.md) of the second repository covers the sources that are backed up there directly, not the
  copies. Check the second repository on a schedule (Check with reading the data), and restore something from it once.

## Restore from the copy

The second repository is an ordinary one, complete in itself. The first is not needed.

- In the web UI: **Snapshots**, pick the second repository, open the snapshot, Restore.
- Without the server, with the address and password **of the second repository**, as in
  [disaster-recovery.md](disaster-recovery.md). Older versions of `arca-restore` read copies too:

```sh
arca-restore snapshots --repo s3://s3.example.com/offsite/arca --password-file offsite.pass
arca-restore restore latest --source web-data --target /srv/restored --repo s3://s3.example.com/offsite/arca --password-file offsite.pass
```

To go on after the first storage is lost, point the sources at the second repository, or make a new one and copy the
second into it.

## Command line

```sh
arca copy --repo /backups/main --password-file main.pass \
  --to sftp://arca@backup.example/data/offsite --to-password-file offsite.pass
```

The target is created before with `arca init`. `--source NAME` (repeatable) copies only these sources, `--latest N` only
the newest N snapshots of each. Running it again copies only what is new; an interrupted copy leaves no broken snapshot,
and what was already sent is used next time, unless a prune removed it. Exit code 3: some snapshots could not be copied.

If the two storages have different logins, those of the target go in `ARCA_TO_AWS_ACCESS_KEY_ID` and
`ARCA_TO_AWS_SECRET_ACCESS_KEY`, or `ARCA_TO_WEBDAV_USER` and `ARCA_TO_WEBDAV_PASSWORD`. The password can be in
`ARCA_TO_PASSWORD` instead of a file. Unlike the server, the command also copies again what was removed from the target.

## Config and API

```json
"repos": {
  "main": {
    "url": "/backups/main",
    "passwordFile": "/etc/arca/main.pass",
    "copy": { "to": "offsite", "sources": ["web-data"], "retention": { "daily": 14, "monthly": 12 } }
  },
  "offsite": { "url": "s3://s3.example.com/offsite/arca", "passwordFile": "/etc/arca/offsite.pass", "prune": "0 5 * * 0" }
}
```

`schedule` (cron) copies at set times instead of after every backup; `since` (an ISO time) leaves out older snapshots.
`POST /api/repos/main/copy` starts a copy (scope `backup`); `POST /api/repos/main/copy/preview` (admin) counts what a
setting would copy.

## How it works with other jobs

- A copy reads the first repository under a shared lock, as a restore does, and writes to the second as a backup does.
  Backups into the first go on meanwhile; a prune of it waits for the copy.
- It waits in the queue of the second repository. Two repositories copied to each other do not block one another, and a copied
  snapshot is not copied back.
- The copy records where it came from (`origin` in the snapshot, see [FORMAT.md](../FORMAT.md)); a copy of a copy keeps the
  first place.
