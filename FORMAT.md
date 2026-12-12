# Repository format (version 1)

This description exists so that data can be restored without Arca — even with your own script.

## Files in storage

| Path | Contents | Changes |
|---|---|---|
| `config` | plaintext JSON `{v, id, created, chunker:{min,avg,max}}` | no |
| `keys/<sha256>` | JSON `KeyFile`: master key wrapped with a password | no (new ones are added) |
| `data/<first 2 characters>/<id>` | pack; `id` = sha256 of the whole file | no |
| `index/<sha256>` | encrypted index JSON | no (prune replaces with a new one) |
| `snapshots/<sha256>` | encrypted snapshot JSON | no (forget deletes) |
| `locks/<random>` | encrypted lock JSON | refreshed every 5 min |

Writes are atomic (temporary name `*.tmp-*` → rename); files with `.tmp-` in the name are ignored.

In an S3 bucket the same paths are object keys under the repository prefix (`<prefix>/data/ab/abcd…`); a PUT is
atomic by itself, so there are no temporary names. Locks rely on the storage being strongly consistent for
read-after-write and list (AWS S3, Backblaze B2, Cloudflare R2, Wasabi, Hetzner and MinIO are): a lock is written,
then `locks/` is listed again to see whether another process entered at the same moment. A lock is JSON
`{time, exclusive, host, pid, what, machine, owner}`, rewritten every 5 minutes while its process runs. `machine` (optional,
16 hex digits) is a hash of the writer's machine id and pid namespace: one hostname can name several machines or
containers. `owner` (optional, 32 hex digits) is a lasting id of the Arca server that wrote the lock: the same server
started again after a power cut knows its old locks by it, whatever its pid and namespace are now. A reader takes a lock for abandoned only when its `machine` is the reader's own and its `pid` is not
running, when `owner` is the reader's own and it does not hold that lock, when the reader saw the file unchanged for 30 minutes by its own clock, or when `time` is a day old: a writer
whose clock is behind keeps its lock, and a lock without `machine` (written before 0.1.0-beta.6) waits like another
machine's. The holder checks that its lock file is still there before it writes a snapshot or deletes data, and stops
if it is gone.

A single CLI run (`arca backup`, `arca prune`) does not stay to watch a lock for 30 minutes, so an abandoned lock of
another machine can keep it out for up to a day. The server does watch; to go on sooner, remove the lock in the web UI
(the repository's ⋯ menu) once you know its process is gone.

On a WebDAV server the paths are files under the repository folder. A file is uploaded under a temporary name in the
same folder (`.arca-tmp-<random>-<name>`) and moved into place (`MOVE`, `Overwrite: T`), so an upload cut off half way
never looks like a finished file. Temporary names are not listed; one older than a day is deleted when its folder is
listed. On a server without `MOVE` the file is written in place and its size read back (`HEAD`); a size that differs is
deleted and the write fails. Folders are created with `MKCOL` and listed with `PROPFIND Depth: 1`, a level at a time.
A server that ignores `Range` and sends the whole file (200) works too: the part is cut out, only slower.

Locks on WebDAV need no atomic create: each process writes a file of its own random name and lists `locks/` again, as
on S3. What they rely on is that a file written is seen by the next `PROPFIND`, which holds for a single server
(Nextcloud, ownCloud, Apache `mod_dav`, nginx, rclone, NAS servers). It does not hold where the WebDAV folder is synced
between servers with a delay, or served through a cache that answers `PROPFIND` from a stale copy: there two
processes could both take the lock. Do not run two Arca servers on one repository through such a setup.

## Keys

`KeyFile = {v:1, created, host, label?, kdf:"scrypt", N, r, p, salt(base64), data(base64)}`; `label` is an optional
name for the password (for example "offsite-key") and is not encrypted.

KEK = scrypt(password in NFC, salt, N, r, p, 32 bytes). `data` = JSON encrypted with the KEK
`{repo, enc, mac, chunker}` (base64 keys of 32 bytes each). `repo` must match `config.id`.

## Encryption

Everything encrypted uses AES-256-GCM: `nonce(12) ‖ ciphertext ‖ tag(16)`, random nonce, key `enc`.
Encrypted JSON files (index, snapshots, locks, pack headers) are simply `encrypt(enc, UTF-8 JSON)`.

## Blobs

A blob is a chunk of a file (`data`) or a directory tree (`tree`).

- `id` = HMAC-SHA256(`mac`, plaintext), hex.
- Stored form: `encrypt(enc, flag ‖ body)`, where flag 0 means the body is as is, 1 means the body is zstd-compressed.
- On read, the id is recomputed and verified.

File chunks are cut by FastCDC (normalization level 2) with a 32-bit gear fingerprint
`fp = (fp << 1) + gear[byte]` and masks taken from the high bits (log2(avg)+2 before avg, log2(avg)−2 after).
Gear table: 32 times HMAC-SHA256(`chunker`, [block number 0..31]), each yielding 8 uint32 LE numbers.
The chunker is not needed for restoring — only for deduplicating new snapshots.

## Pack

```
blob₁ ‖ blob₂ ‖ … ‖ header ‖ uint32 LE header length
```

The header is an encrypted JSON array of rows `[id, "d"|"t", offset, length, raw size]`
(offset and length are in bytes of the encrypted blob within the pack). Data blobs and tree blobs live in different packs.

## Index

`{v:1, packs:[{id, blobs:[rows as in the pack header]}], supersedes?:[index ids]}`.
The full repository index is the union of all files in `index/`. If a blob is in several packs, any of them will do.

## Tree

`{nodes:[TreeNode]}`, nodes sorted by name:
`{name, type:"file"|"dir"|"symlink", mode, uid, gid, mtime(ms), size?, inode?, content?:[id], subtree?:id, target?}`.
A file's contents are the concatenation of the `content` blobs in order. Names do not contain `/` and are not equal to `.`/`..`.

## Snapshot

`{v:1, time(ISO), host, source, root, tree, parent?, tags:[], owner, note?, origin?, stats?}`.
`note` is optional free text (an agent's note on an inbox upload); readers ignore fields they do not know.

`origin` is set on a snapshot copied from another repository (`arca copy`): `{repo, snapshot}`, the `config.id` of the
repository it was first made in and its id there. A copy of a copy keeps the first origin. Everything else is an
ordinary snapshot: its trees and blobs are named and encrypted with the keys of the repository it is in, so ids
differ between the two repositories, and the copy restores without the first one. `time`, `host`, `source`, `root`,
`tags`, `owner` and `note` are those of the first snapshot; `parent` (if any) and `stats.newBlobs`/`newBytes` are about
the repository the copy is in.

## Write order and failures

Packs → index → snapshot. Prune: new full index → delete old indexes → delete packs.
A failure midway leaves only extra files (prune will clean them up), but never references to missing data.
