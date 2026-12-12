# WebDAV storage

A repository can live in a folder on a WebDAV server: Nextcloud, ownCloud, a NAS (Synology, QNAP, TrueNAS), Apache
`mod_dav`, nginx, `rclone serve webdav`. Arca talks to it with plain HTTP requests (`PUT`, `GET` with `Range`, `HEAD`,
`DELETE`, `MKCOL`, `MOVE`, `PROPFIND`); nothing has to be installed on the server.

## Adding one

In the web UI: **Repositories → Add repository → WebDAV**. Fill in:

- **Address**: the folder, `https://host[:port]/path`. Create the folder first. For Nextcloud it is
  `https://cloud.example.com/remote.php/dav/files/<user>/<folder>`.
- **User** and **Password**: on Nextcloud make an app password (Settings → Security → Devices & sessions) instead of
  the account's own.

**Test connection** writes, reads and deletes a test file and says which field to fix when something fails: the login
(401), access (403), the folder (404, 409), no space (507), the address or the network, the certificate.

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
data, by check and by the restore test. Details and the limits of locks on WebDAV: [FORMAT.md](../FORMAT.md).

## Restoring without the server

```sh
ARCA_WEBDAV_USER=me ARCA_WEBDAV_PASSWORD='app password' \
  arca-restore snapshots --repo 'webdav://cloud.example.com/remote.php/dav/files/me/arca'
```

A pinned fingerprint goes into the address (`?fingerprint=<64 hex digits>`, the recovery kit shows it so); a pinned CA
is given as a file: `ARCA_WEBDAV_CA=/path/ca.pem`.
