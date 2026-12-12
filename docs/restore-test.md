# Restore test

A backup is only as good as its restore. A restore test, run on a schedule, restores real files from the newest
snapshots into a temporary folder and compares them with what the snapshots recorded, then removes them.

Set it up per repository: Repositories, **Check now ▾ → Restore test settings…** (or `⋯`). It is off until you
turn it on. Defaults: monthly on the 1st at 07:00, 200 random files and up to 5 GiB per source.

## What it does

For each source of the repository (except the ones set to **Skip** on their page):

1. Take the newest snapshot of the source.
2. Pick files at random: new ones every time, until the file count or the size limit is reached, whichever comes
   first. **Whole newest snapshot** takes every file, if it fits into the folder. The seed of the draw is kept in the
   run.
3. Restore each file from the storage (not a local cache) into the temporary folder and compare it with the snapshot:
   its content (the chunk hashes), its size, its permissions and modified time, and its owner when the server runs
   as root.
4. Delete the file and go on to the next.

The comparison is with the snapshot, not the live folder: the folder has changed since. A database dump is checked as
a file; it is not loaded into a database.

| Result | When |
| --- | --- |
| OK | Every picked file matches. |
| Warning | The content matches, but some permissions or times differ. Goes to the weekly summary only. |
| Error | A file's content or size differs, or its data is missing from the storage. Also when the test could not start (no space, a bad folder) or could not finish (see below). |

A sample proves the password works and the storage gives back data that decrypts and matches; it does not prove
every pack is intact. **Check · Read all** reads everything.

## When the storage or the folder fails

Only what proves damage counts as damage: a pack that is gone, a blob the index does not list, data that does not
decrypt, is cut short or is not what its id says, and a restored file whose size or content differs. A dropped
connection, a timeout, the storage refusing access or a full temporary folder prove nothing about the data: the test
stops there, the run is an Error "Restore test not finished: …" with the cause, the folder is cleaned, and nothing is
marked damaged; prune is not paused. The `restore-test-failed` notification is sent (the test could not do its job),
with that text. Damage found before the stop is kept in the run and pauses prune as usual.

## When it finds damage

Damaged data found by a restore test, or by a check that reads data, **pauses prune until a clean Read all check**.
Prune could otherwise repack or drop data that is still needed. A clean Quick or Read 10% check does not lift the pause.

What to do, in this order (the run page shows the same steps):

1. **Check · Read all**: lists every damaged or missing pack.
2. **Repair index**: drops the entries of the lost data, so the next backup uploads those files again.
3. **Back up** the sources while their files are still there. If the data is lost for good, **forget** the
   snapshots that can no longer be restored.
4. **Check · Read all** again. A clean one lifts the pause. Then test the restore again.

## The temporary folder

By default `<dataDir>/restore-test`, created on first use. The folder must be empty, owned by the server's user,
not a symlink, and outside every local source and repository. Each test makes its own `run-<id>` folder inside it
(mode 700) and removes only that, never following symlinks. It is removed also when the test fails or is cancelled;
one left by a server stop is removed at the next start.

Space: the test needs the sum, over the sources, of the size limit or the source's size if smaller. It is checked
when you save and again before each test; if there is not enough, the test fails with nothing restored.

S3 and other paid storage: a test downloads up to that much. Providers may charge for downloads; check your plan.

## API, MCP, notifications

- `POST /api/repos/<repo>/restore-test` (admin) starts one; the body may override `mode`, `files`, `maxBytes`,
  `sources`, `dir` for this run without saving them. `GET /api/repos/<repo>/restore-test/estimate` tells the space.
- Settings: `restoreTest` of a repository in the config, `{enabled, schedule, mode: "sample"|"full", files,
  maxBytes, sources: "all"|[...], dir}`; a source can have `"restoreTest": "skip"`.
- MCP: `restore_test_run` (admin).
- Notifications: `restore-test-failed` when a test ends with Error, and one "recovered" message when one passes
  again. The weekly summary has a line for restore tests and names repositories whose test is overdue (none for
  more than two intervals) or off.
