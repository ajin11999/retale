# Retale development stack

The Compose project `retale-dev` has its own MariaDB database, `retale_dev`,
and volume, `retale-dev-dbdata`. The console, API, synthetic model, and database
listen on loopback ports 13001, 13000, 13002, and 13306 respectively.

```sh
bash scripts/init-retale-dev.sh
docker compose -p retale-dev -f docker-compose.dev.yml --env-file .env.retale-dev up -d --build --wait
docker compose -p retale-dev -f docker-compose.dev.yml --env-file .env.retale-dev exec api bun scripts/seed-retale-dev.ts
```

The init command creates `.env.retale-dev` with fresh secrets and refuses to
overwrite it. The API container applies migrations at startup. The seed includes
`dev-worker`, `dev-owner`, Invoice Worker, Decision Commander, and a synthetic
Daytona vendor and layout. Both synthetic accounts use the generated
`RETALE_DEV_LOGIN_PASSWORD` in `.env.retale-dev`. Generate the owner's current
authenticator code with the following command.

```sh
docker compose -p retale-dev -f docker-compose.dev.yml --env-file .env.retale-dev exec api bun scripts/retale-dev-owner-code.ts
```

Open the [development console](http://127.0.0.1:13001) for manual purchasing.
Use the [Retale Cast project](../packages/cast/README.md) in your agent client
for file intake, review, corrections, and approval in chat. Run the two smoke
tests below against seeded synthetic accounts. The console route check uses
Playwright Chromium.

```sh
bash scripts/retale-dev-host.sh bun --no-env-file run packages/console/scripts/retale-dev-cast-smoke.ts
bash scripts/retale-dev-host.sh bun --no-env-file run packages/console/scripts/retale-dev-smoke.ts
```

Run the Cast RFQ draft and console regression smoke with the seeded dev stack
and Playwright Chromium. It creates and cleans up its own synthetic requisition
and RFQ. It verifies linked lines, vendor codes in the print view, permission
checks, concurrent draft edits, and stale actions after an RFQ status change.

```sh
bash scripts/retale-dev-host.sh bun --no-env-file run packages/console/scripts/retale-dev-rfq-draft-smoke.ts
```

Run the supplier availability smoke to verify evidence, supplier and variant
scope, corrections, retirement, Cast reads, and the buying screens in
Chromium. It uses and removes its own synthetic catalog and purchasing rows.

```sh
bash scripts/retale-dev-host.sh bun --no-env-file run packages/console/scripts/retale-dev-purchasing-guidance-smoke.ts
```

If image builds are unavailable, start just `mariadb` with the same Compose
command and run these host commands. Run the last three in separate terminals
with Bun and Node on the path.

```sh
bash scripts/retale-dev-host.sh bun --no-env-file run packages/api/scripts/migrate.ts
bash scripts/retale-dev-host.sh bun --no-env-file run packages/api/scripts/seed-retale-dev.ts
bash scripts/retale-dev-host.sh bun --no-env-file run --watch packages/api/src/index.ts
RETALE_FIXTURE_PORT=13002 bash scripts/retale-dev-host.sh bun --no-env-file run packages/api/scripts/retale-dev-provider.ts
bash scripts/retale-dev-host.sh bun --no-env-file run --filter @retale/console dev --host 127.0.0.1 --port 13001 --strictPort
```

Configure Retale's server-side agents through its authenticated API. The
`saveAgent` mutation accepts the API kind, base URL, model, capabilities, and
credential. Retale stores supplied API keys encrypted in MariaDB using a
dedicated key derived from the existing `TWO_FACTOR_ENC_KEY` server secret.
Supply a new key to rotate it or omit the key to keep the current credential.
The next request uses the saved credential without an API restart. A change to the
endpoint URL requires a key for that endpoint. Existing agents can also
use a server credential reference such as `RETALE_AGENT_EXAMPLE_KEY` paired with
`RETALE_AGENT_EXAMPLE_BASE_URL` in the API environment. Use
`testAgentConnection` to verify the endpoint and `assignAgent` to select it for a task.
Invoice extraction sends the uploaded page images and the selected vendor layout
to the configured vision agent. Prompt generation sends the sanitized report
only when the owner requests it.

Verify encrypted storage and key rotation against the synthetic model endpoint.

```sh
bash scripts/retale-dev-host.sh bun --no-env-file run packages/console/scripts/retale-dev-stored-agent-smoke.ts
```

## Live model smoke test

Create a local `.env.retale-dev.agents` file with permissions `0600`. Fill in the
base URLs, model IDs, and dev-only credentials for both agents. The invoice model
must accept image input in Chat Completions.

```dotenv
RETALE_AGENT_INVOICE_BASE_URL=
RETALE_AGENT_INVOICE_KEY=
RETALE_DEV_INVOICE_MODEL=
RETALE_AGENT_DECISION_BASE_URL=
RETALE_AGENT_DECISION_KEY=
RETALE_DEV_DECISION_MODEL=
```

Recreate the dev API to load these server-side credentials, then run the live
smoke test. The test uses the seeded synthetic PDF and report, leaves the invoice
in manual review, and restores both registry entries when it exits.

```sh
docker compose -p retale-dev -f docker-compose.dev.yml --env-file .env.retale-dev up -d --no-build --wait api
bash scripts/retale-dev-host.sh bun --env-file=.env.retale-dev.agents run packages/console/scripts/retale-dev-live-smoke.ts
```

The RFQ-first smoke test uses the seeded RFQ drafting and invoice agents.
It covers draft sources, private attachments, chat intake, and conversion
retries against the isolated database.

```sh
bash scripts/retale-dev-host.sh bun --no-env-file run packages/console/scripts/retale-dev-ai-purchasing-smoke.ts
```

With the live model environment loaded into the dev API, run the same workflow
with the real endpoints. It uses synthetic RFQs and invoices and restores both
dev agents afterward.

```sh
bash scripts/retale-dev-host.sh bun --env-file=.env.retale-dev.agents run packages/console/scripts/retale-dev-ai-purchasing-smoke.ts --live
```

Run the synthetic pricelist checks for source cells, held rows, PDF batching,
and approval of the exact saved revision.

```sh
bash scripts/retale-dev-host.sh bun --no-env-file run packages/console/scripts/retale-dev-pricelist-smoke.ts
bash scripts/retale-dev-host.sh bun --no-env-file run packages/console/scripts/retale-dev-workbook-smoke.ts
```
