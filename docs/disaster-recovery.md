# Disaster recovery: restoring with nothing but the password

The server is gone: its disk died, the machine burned, the config and the run history are lost. What is left is the
storage (an SFTP server, an S3 bucket, a disk) and what you kept away from the server: the **repository password**
and **access to the storage**. That is enough. `arca-restore` reads the repository directly; it needs no server,
config, database or token.

Keep these off the server, for example with the recovery kit (web UI, Recovery kit):

- the repository password (one per repository);
- the storage address: `sftp://user@host/path`, `s3://endpoint/bucket/prefix` or a path;
- for SFTP, an SSH key the storage accepts; for S3, an access key that may read the bucket;
- a copy of `arca-restore` for your platform (each release has it as a separate file), or a way to download it.

## 1. Get arca-restore onto a clean machine

```sh
curl -fLo arca-restore https://github.com/sanyadez/Arca/releases/download/<version>/arca-restore-<version>-linux-x64
chmod +x arca-restore
```

It is one file with no dependencies. SFTP uses the system `ssh` and `sftp`, so install `openssh-client` if the
machine has none.

## 2. Give it the password and the storage access

The password goes in a file only you can read, or in `ARCA_PASSWORD`; without either `arca-restore` asks for it.

```sh
umask 077
printf '%s\n' 'the repository password' > repo.pass   # or type it at the prompt
```

**SFTP.** The key goes where `ssh` looks for it (`~/.ssh/id_ed25519`, `~/.ssh/config`, or `ssh-agent`). On a new
machine the storage's host key is not known yet, and `arca-restore` stops with "… is not in known_hosts". Connect
once by hand, compare the fingerprint with the one you trust, and accept it:

```sh
sftp arca@backup.example     # answer "yes" if the fingerprint is right, then "bye"
```

`arca-restore` never accepts a host key on its own: a wrong key there means someone else may be answering.

**S3.** The keys go in the environment:

```sh
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=…
```

A plain-http endpoint (MinIO on a LAN) is `s3+http://`; add `?region=…&path-style=1` if the provider needs them.

## 3. Find the snapshot and restore it

```sh
REPO='sftp://arca@backup.example/data/repo'      # or 's3+http://minio.lan:9000/backups/server1?path-style=1'
./arca-restore snapshots --repo "$REPO" --password-file repo.pass
./arca-restore ls latest --repo "$REPO" --password-file repo.pass --source web-data
./arca-restore restore latest --source web-data --target /srv/restored --repo "$REPO" --password-file repo.pass
```

`--target` must be a new or empty folder: nothing is overwritten. `--path docs` restores only part of a snapshot.
Run as root to get the owners back; as another user the files belong to that user, with the permissions and times
from the snapshot.

A database dump comes back as one file (`<source>.sql` or the name you gave it). Load it as
[docs/dumps.md](dumps.md) describes.

## 4. Check what is left

```sh
./arca-restore check --repo "$REPO" --password-file repo.pass --read-data
```

reads every pack and changes nothing. Then set up a new server with the same repository: its snapshots appear as
they are, and backups continue into it.

## Practise it

A drill on a spare machine once in a while is the only proof the password and the access you kept really work. Arca's
[restore test](restore-test.md) checks the repository side on a schedule; this page is the part only you can test.
