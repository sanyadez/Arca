# WebDAV storage

A repository can live in a folder on a WebDAV server: Nextcloud, ownCloud, a NAS (Synology, QNAP, TrueNAS), Apache
`mod_dav`, nginx, `rclone serve webdav`. Arca talks to it with plain HTTP requests (`PUT`, `GET` with `Range`, `HEAD`,
`DELETE`, `MKCOL`, `MOVE`, `PROPFIND`); nothing has to be installed on the server.

## Adding one

In the web UI: **Repositories → Add repository → WebDAV**. Fill in:

- **Address**: the folder, `https://host[:port]/path`. Arca creates the last folder of the path on the first write;
  the ones above it must exist. For Nextcloud it is
  `https://cloud.example.com/remote.php/dav/files/<user>/<folder>`.
- **Login** and **Password**: on Nextcloud make an app password (Settings → Security → Devices & sessions) instead of
  the account's own.

- **Server's own certificate** (only for a self-signed certificate or a private CA): its SHA-256 fingerprint or the
  CA certificate (PEM). Pin one of them.

A plain `http://` address works, with a warning: the login crosses the network unencrypted (the backups themselves
are always encrypted).

**Test connection** writes, reads and deletes a test file and says which field to fix when something fails: the login
(401), access (403), the folder (404, 409), no space (507), the address or the network, the certificate. When the
certificate is not trusted, the result shows who it was issued to, by whom, until when and its fingerprint, with a
button to pin that fingerprint: compare it with the one on the server first
(`openssl x509 -noout -fingerprint -sha256 -in cert.pem`).

**Edit connection** (the repository's ⋯ menu) changes the address, the login and the pinned certificate; a blank
password keeps the saved one. The Recovery kit lists the address with its `?fingerprint=` and reminds that the login
(and a pinned CA file) must be kept next to the password.

The login is kept on the server in a file of its own (mode 600) next to the config, never in the address, the config,
the API or the logs. In the config:

```json
"repos": {
  "cloud": {
    "url": "webdav://cloud.example.com/remote.php/dav/files/me/arca",
    "passwordFile": "cloud.pass",
    "webdav": { "keysFile": "cloud.webdav.json" }
  }
}
```

`cloud.webdav.json` holds `{"username": "…", "password": "…"}`. `webdav+http://` is plain HTTP: the data is encrypted
anyway, but the login goes over the network in the clear, so the wizard warns. Use it only on a trusted LAN.

## A server with its own certificate

There is no "ignore TLS errors". A certificate the system does not trust is pinned instead:

- **Fingerprint** (`"fingerprint": "AB:CD:…"`, SHA-256): for a self-signed certificate. When the test fails on the
  certificate, the wizard shows the fingerprint the server sends; compare it with the one on the server
  (`openssl x509 -in cert.pem -noout -fingerprint -sha256`) before trusting it. Arca then trusts exactly that
  certificate: a server with another one is refused, and the host name is not checked.
- **CA** (`"caFile": "cloud.webdav-ca.pem"`, PEM): for certificates issued by your own CA. The host name is checked as
  usual. Paste the CA certificate in the wizard.

A renewed self-signed certificate has a new fingerprint: pin the new one in **Edit connection**.

## How writes stay whole

Each file is uploaded under a temporary name and moved into place, so a cut-off upload never looks finished. Requests
that fail on the network, with 429 or with a 5xx (except 507) are tried again, after `Retry-After` when the server
sends it. A refused login, no access or a full disk stop at once: they are reported as storage trouble, not as damaged
data, by check and by the restore test. An answer that breaks off in the middle, or a listing that arrives without its
end, is tried again too; a listing is never taken as "fewer files". Details and the limits of locks on WebDAV:
[FORMAT.md](../FORMAT.md).

A server without `MOVE` (or a proxy in front of it that refuses it: Apache behind a TLS proxy answers 502 "different
scheme") gets each file written straight under its name, and its size read back; Test connection says so. The limit:
a process killed in the middle of an upload leaves a short file under the real name. Almost every file Arca writes is
named after its contents and written once, so such a file is found by check as damaged, and the next backup uploads the
data again after `repair-index`. The one file rewritten in place is a running process's lock, refreshed every few
minutes: a refresh cut short leaves a lock others cannot read and ignore until the next refresh writes it again.

Listings must name the address the server itself uses: a proxy that rewrites paths (`/dav/` outside, `/` inside)
makes a listing error, not an empty repository. Put the server's own path in the address.

## Restoring without the server

```sh
ARCA_WEBDAV_USER=me ARCA_WEBDAV_PASSWORD='app password' \
  arca-restore snapshots --repo 'webdav://cloud.example.com/remote.php/dav/files/me/arca'
```

A pinned fingerprint goes into the address (`?fingerprint=<64 hex digits>`, the recovery kit shows it so); a pinned CA
is given as a file: `ARCA_WEBDAV_CA=/path/ca.pem`.
