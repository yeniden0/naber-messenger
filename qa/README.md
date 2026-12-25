# Isolated development smoke test

This optional test starts a **new, disposable local PostgreSQL database** and a
local HTTPS fake object store. It does not contact Railway, Neon, Expo, Apple,
or the public Naber service. It exercises all four encrypted attachment types,
byte-for-byte decryption, recipient/outsider permissions, public Discover search/media and synthetic sealed location messages, and group/topic
owner-only member changes, stale membership rejection and room deletion.
Synthetic bytes test transport and encryption, not image/video/audio decoding. The multipart scenario transfers about 8 MiB and verifies a 2 GiB size reservation without allocating or uploading a 2 GiB file. It does not certify real-device memory, OPFS or real S3 throughput.
The fake store does not validate real S3 signatures or deployed CORS.

Run from a disposable checkout with Node 20+, OpenSSL and free localhost TCP
ports 55439–55441:

```
npm install --no-save --no-package-lock embedded-postgres@19.0.0-beta.20 libsodium-wrappers@0.7.15
node qa/isolated-smoke.mjs
```

Do not run against production data; the script uses only its own local database.

## Rehearse existing-data upgrade (no production connection)

For the build-5 release, use the previous live source in the same disposable
local database first. This adds a tenth scenario: existing users, passwords,
sessions, sealed messages, groups/topics and an encrypted legacy attachment
survive the migration, then all new-feature scenarios run against that database.

```
git fetch --depth 1 origin 044ee3caa8f22dd0e36d4aa5e63cc1fac4959815
git show 044ee3caa8f22dd0e36d4aa5e63cc1fac4959815:server.js > .legacy-server.mjs
NABER_QA_LEGACY_SERVER=.legacy-server.mjs node qa/isolated-smoke.mjs
rm .legacy-server.mjs
```

Only synthetic accounts and a disposable database are used. The former live
server source is reused, not its live data, storage or credentials. Real
Railway storage and production data migration still require controlled
deployment and verification.
