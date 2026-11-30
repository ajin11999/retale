# Retale LAN production stack

One host on a static LAN IP runs the whole server stack with Docker Compose:
MariaDB + API + console + Caddy (TLS). The catalog stays on Vercel and is not
part of this stack.

| Address (from any LAN device)  | Service |
|--------------------------------|---------|
| `https://<HOST_IP>`            | Console (back-office admin) |
| `https://<HOST_IP>/voice-restock/` | Voice Restock Helper (standalone static tool) |
| `https://<HOST_IP>:8443`       | API — GraphQL at `/graphql` + HTTP routes |
| `https://<HOST_IP>:8081`       | POS web/PWA (static Flutter build) |
| `https://<HOST_IP>:8082`       | Workshop web/PWA (static Flutter build) |

> **Two ways to install.** This page builds the images from source on the host
> (`up -d --build`, needs the repo + Bun + Flutter). To install with **only
> Docker** — no repo clone, no local build — from pre-built GHCR images, see
> [`DISTRIBUTE.md`](DISTRIBUTE.md). The bootstrap-user (§5) and CA-certificate
> (§6) steps below apply identically to both.

## First-time setup

1. Reserve a static IP for the host in the router (DHCP reservation).
2. `cp .env.prod.example .env.prod` and fill in `HOST_IP` + fresh secrets.
   On a Windows host, `./deploy/gen-secrets.ps1 -Write` creates `.env.prod`
   and fills the secret placeholders (hex DB passwords, base64 API keys);
   then just set `HOST_IP`.
3. Build the POS + workshop web bundles on the host (Flutter is not
   containerized), and optionally the Stockeeper APK:

   ```
   bun run build:pos-web
   bun run build:workshop-web
   bun run build:stockeeper-apk
   ```

4. Bring the stack up:

   ```
   docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
   ```

   The api container applies DB migrations on every start (look for
    `✓ migrations applied` in `docker compose -f docker-compose.prod.yml --env-file .env.prod logs api`).

5. Create the first (root) user. There is no sign-up screen and the GraphQL
   playground is disabled in production, so call the `bootstrap` mutation once
   directly — it only works while the users table is empty (`-k` because the
   CA is not trusted yet; see the next step):

   ```
   curl -k https://<HOST_IP>:8443/graphql \
     -H 'content-type: application/json' \
     -d '{"query":"mutation($u:String!,$p:String!,$n:String!){bootstrap(username:$u,password:$p,name:$n){user{id username isRoot}}}","variables":{"u":"admin","p":"<strong-password>","n":"Administrator"}}'
   ```

   Sign into the console with that username/password. Root users must enrol 2FA
   (mandatory by design): on first login the account is locked out of every
   action until you complete 2FA setup on the **Account** page. To add further
   day-to-day (non-root) logins afterwards, use the console's user management
   rather than this mutation.

6. Export Caddy's local-CA root certificate and install it on **every client**
   (console browsers and POS web devices). Without it, browsers show cert
   warnings and the POS PWA service worker will not register (no offline mode):

    ```
    docker compose -f docker-compose.prod.yml --env-file .env.prod cp caddy:/data/caddy/pki/authorities/local/root.crt retale-root.crt
    ```

   It **must** land in the *Trusted Root Certification Authorities* store. Do
   **not** use the import wizard's "Automatically select the certificate store"
   — for a root CA it picks *Intermediate Certification Authorities*, where the
   cert is not a trust anchor and browsers keep warning ("Not secure") even
   though you can reach the site. Choose the store explicitly:

   - Windows (all users, no prompt) — in an **Administrator** PowerShell:

     ```
     Import-Certificate -FilePath retale-root.crt -CertStoreLocation Cert:\LocalMachine\Root
     ```

     Or double-click the file → Install Certificate → "Place all certificates in
     the following store" → Browse → *Trusted Root Certification Authorities*.
   - Android (browsers & PWAs): Settings → Security → Encryption & credentials → Install a certificate → CA certificate.
   - ChromeOS: Settings → Security and privacy → Manage certificates → Authorities → Import.

   > [!NOTE]
   > **Android Stockeeper App:** Installing the CA certificate in Android Settings only enables trust for web browsers (Chrome) and POS PWAs. The Stockeeper Android app (`packages/stockeeper`) bundles `root.crt` directly inside the APK as `assets/retale_ca.crt` because Dart's `HttpClient` ignores user-installed Android system CAs. If Caddy's CA certificate is regenerated or rotated, copy `root.crt` to `packages/stockeeper/assets/retale_ca.crt` and rebuild the APK.

   After installing, **fully quit and reopen the browser** (or visit
   `chrome://restart`) — Chrome caches trust decisions per session, so a tab
   refresh won't clear an existing warning. To check where a cert actually
   landed: `Get-ChildItem Cert:\CurrentUser\Root, Cert:\LocalMachine\Root,
   Cert:\CurrentUser\CA | ? Subject -match Caddy`.

   The CA lives in the `caddy-data` volume, so it survives restarts — clients
   only trust it once.

7. POS / Workshop apps (native or web): enter `https://<HOST_IP>:8443` as the
   API address on first launch.

## Day-to-day

> [!CAUTION]
> Every `docker compose` command against this stack needs **both** `-f
> docker-compose.prod.yml` **and** `--env-file .env.prod`. Without the env
> file, secrets silently interpolate to empty/wrong values and the api
> crash-loops with `Access denied` (the compose file now fails fast with
> `missing … — pass --env-file .env.prod` instead of deploying a broken
> stack — but only for commands that parse it, so keep the flags everywhere).

These update paths are independent — run only the one(s) whose code actually
changed. The Flutter POS/workshop bundles are built on the host, **not** by
`up -d --build`, so an api/console deploy never rebuilds them, and a POS- or
workshop-only change needs neither `up -d --build` nor the *other* app's build.

- **Update api / console:** pull, then
  `docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build`
  (rebuilds api/console images; migrations apply automatically). This does not
  touch the POS or workshop web bundles.
- **Update POS web** (only when `packages/pos` changed):
  `bun run build:pos-web`, then
  `docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build caddy`
  (bakes the new static files into the image).
- **Update workshop web** (only when `packages/workshop` changed):
  `bun run build:workshop-web`, then the same `up -d --build caddy`. You do **not**
  need this if only the api/console/POS changed.
- **Update Stockeeper APK** (only when `packages/stockeeper` changed):
  `bun run build:stockeeper-apk`, then sideload the new APK onto staff Android devices.
- **Logs:** `docker compose -f docker-compose.prod.yml --env-file .env.prod logs -f api`
  (or `console`, `caddy`).
- **Stop:** `docker compose -f docker-compose.prod.yml --env-file .env.prod down` —
  data persists in named volumes (`dbdata`, `uploads`, `caddy-data`). Never
  `down -v` in production.
- **Backups:** see the next section — the database has no cloud copy, so
  schedule `bun run backup` on the host.

## Agent credentials

Open the [Retale Cast project](../packages/cast/README.md) in your agent client
to review and approve saved work in chat. Configure Retale's server-side agents
through the authenticated `saveAgent` API. Retale encrypts stored keys in MariaDB
using a dedicated key derived from the deployment's `TWO_FACTOR_ENC_KEY`.
Keep that server secret available when restoring a database backup. To rotate
an agent key, supply the replacement to `saveAgent`. The next request uses the
saved key while the API keeps running.

Existing server credential references are also supported. They use a key such
as `RETALE_AGENT_INVOICE_KEY` and its matching `RETALE_AGENT_INVOICE_BASE_URL`
in the restricted `.env.prod.agents` file.

Use `testAgentConnection` to verify the endpoint and `assignAgent` to select it
for a task. Invoice extraction requires vision capability. RFQ drafting and
improvement prompt generation require text capability.

## Backup & restore

`bun run backup` snapshots everything stateful — a gzipped `mariadb-dump` of
the database plus the uploads volume — into a timestamped folder under
`backups/` (gitignored), with a `manifest.json`. It reads credentials from
`.env.prod`, so run it from the repo checkout on the host:

```
bun run backup --keep 30                 # prod stack; prune to the 30 newest
bun run backup --dev                     # dev docker-compose DB instead
bun run backup --out D:/retale-backups   # write to another drive (recommended)
```

Schedule it (backups on the same disk as the database don't survive a dead
disk — point `--out` at a second drive or a network share):

- Linux host: `crontab -e` →
  `0 2 * * * cd /path/to/retale && bun run backup --keep 30 --out /mnt/backups`
- Windows host: Task Scheduler → daily → program `bun`, arguments
  `run backup --keep 30 --out D:\retale-backups`, "Start in" = the repo dir.

`bun run restore <backup-dir>` puts a backup back. It stops `api` + `console`,
drops and reloads the database, replaces the uploads volume, then starts the
services again (the api re-applies migrations at startup, so restoring an
older backup onto newer code is fine):

```
bun run restore backups/retale-prod-20260612-020000          # prompts y/N
bun run restore backups/retale-prod-20260612-020000 --yes    # non-interactive
bun run restore backup.sql.gz --db-only                      # bare dump, DB only
bun run restore backups/retale-prod-20260612-020000 --dev    # load prod data into dev
```

Restore is destructive (the current database is dropped); it refuses to run
non-interactively without `--yes`. Test the restore path on the dev stack
(`--dev`) before you need it in anger.

## Notes

- The dev `docker-compose.yml` (MariaDB only, port 3306) is unrelated; the prod
  stack uses project name `retale-prod`, its own volumes, and publishes only
  443/8443/8081/8082. Both can run on the same machine.
- Console browser traffic goes through the console's own same-origin `/graphql`
  proxy; only the POS web origin calls the API cross-origin, and Caddy answers
  CORS for it at `:8443`.
- `BLOB_READ_WRITE_TOKEN` (catalog snapshot publishing to Vercel Blob) needs
  outbound internet from the api container; leave it empty to disable.
