# Retale Cast

Open this folder in your agent client and start a conversation. “What should I reorder from Federal?” works as a first message. You can supply the vendor’s WhatsApp text, an invoice, or a pricelist later in the same chat.

## Set up Cast on another PC on the LAN

Cast runs on your workstation and connects to the existing Retale server. The browser console uses HTTPS port `443` and Cast uses the Retale API on HTTPS port `8443`. This setup requires Git, Bun, and Codex or OpenCode on the workstation.

### Clone the repo and get the server certificate

```bash
git clone https://github.com/ajin11999/retale.git
cd retale
bun install --frozen-lockfile
```

Copy the public `retale-root.crt` from the Retale server to the root of this checkout. This tells Cast which certificate authority to trust for the LAN API. See step 6 of the deployment guide for the command to export the certificate on the server. [Retale deployment guide](../../deploy/README.md#first-time-setup)

### Sign in and start Cast

Run the commands for your shell from the repository root. Use your Retale username, password, and authenticator code if prompted. Set the model base URL and model ID to your existing API profile. Both bundled clients use the Responses API with function calling. The model key pays for the client’s model calls, and all document extraction, pricelist review, invoice reconciliation, and RFQ drafting happen locally in your third-party agent without depending on Retale's server-side AI agents.

**Windows PowerShell**

```powershell
# Cast defaults to https://localhost:8443; set RETALE_CAST_API_URL to override it.
$env:NODE_EXTRA_CA_CERTS = (Resolve-Path .\retale-root.crt).Path
$env:RETALE_CAST_MODEL_BASE_URL = Read-Host 'Model API base URL (include its API prefix, usually /v1)'
$env:RETALE_CAST_MODEL = Read-Host 'Model ID'
$key = Read-Host 'Model API key' -AsSecureString
$env:RETALE_CAST_MODEL_KEY = [System.Net.NetworkCredential]::new('', $key).Password
Remove-Variable key
Set-Location packages/cast
bun --no-env-file index.ts login
bun --no-env-file index.ts status
bun --no-env-file launch.ts codex
```

**Bash on Linux, macOS, or WSL**

```bash
# Cast defaults to https://localhost:8443; set RETALE_CAST_API_URL to override it.
export NODE_EXTRA_CA_CERTS="$PWD/retale-root.crt"
read -rp 'Model API base URL (include its API prefix, usually /v1): ' RETALE_CAST_MODEL_BASE_URL
read -rp 'Model ID: ' RETALE_CAST_MODEL
read -rsp 'Model API key: ' RETALE_CAST_MODEL_KEY
printf '\n'
export RETALE_CAST_MODEL_BASE_URL RETALE_CAST_MODEL RETALE_CAST_MODEL_KEY
cd packages/cast
bun --no-env-file index.ts login
bun --no-env-file index.ts status
bun --no-env-file launch.ts codex
```

`status` should show the LAN API origin and your Retale username. If it cannot connect while the browser console opens, check that the workstation can reach TCP port `8443`. If it reports a certificate error, check that `NODE_EXTRA_CA_CERTS` points to the certificate exported from that server.

For OpenCode, replace `codex` with `opencode` in the launch command. For a desktop client, add `--configure-only`, open `packages/cast` as a trusted project, and make `RETALE_CAST_MODEL_KEY` and `NODE_EXTRA_CA_CERTS` available to the desktop process. Keep model keys in your workstation environment or secret manager. Cast stores a separate sign-in session for each API origin on each workstation. To revoke the current sign-in, run `bun --no-env-file index.ts logout`.

When the terminal connects and the desktop reports a certificate error, check the origin and CA path visible to the process that launches Bun. Shell exports apply to that shell and its child processes. Use an absolute certificate path readable in the same environment as Bun, especially when the desktop uses WSL. Restart the desktop after changing its environment and keep certificate verification enabled. On a workstation, the CLI and desktop can reuse one login when they run as the same user with the same API origin and state directory. Sign in separately on each workstation.

## Start with the local development stack

From the repository root, run `bun install --frozen-lockfile`. The commands below use the local development API at `http://127.0.0.1:13000` and the invoice model profile in `.env.retale-dev.agents`.

```bash
cd packages/cast
export RETALE_CAST_API_URL=http://127.0.0.1:13000
bun --no-env-file index.ts login
bun --no-env-file launch.ts codex --dev-model
```

## Work across clients and workstations

- Drafts and reviews saved in Retale can be reopened on another workstation using the same API origin and an account with access. Give the client the RFQ number or the pricelist task ID. For example, “Continue RFQ-1042. The vendor says two clips are available. Review invoice.pdf against that RFQ.” Each client keeps its own conversation history.
- Use `get_rfq` to check the current server status, brand sections, quantities and links. For a draft, pass its saved ID and edit token to `edit_rfq_draft`. A change can update header fields, append or correct lines, set budget estimates (`targetUnitCostMinor`), and place lines in named sections in one save while keeping supplier quotes (`quotedUnitCostMinor`) and status changes blocked. Read the RFQ again if the token is stale or the result is uncertain. Cast leaves status changes and edits to sent or received RFQs to the console.
- Use `find_requisitions` and `get_requisition` to verify the exact requisition line and outstanding quantity. `find_purchase_variants` can check the catalog or an exact vendor part code (using the existing vendor mapping permission), and `find_vendor_catalog_items` reads a vendor's applied pricelist items and whole-IDR prices before drafting or editing RFQs.
- Purchasing lookups show active guidance with its supplier, affected variants, evidence and date. Use `get_purchasing_guidance` with the matched variant IDs and intended vendor before preparing a PO. Buyers with purchase edit permission can add, correct or retire guidance on the console product page.
- To check an invoice, attach the original in chat and give the RFQ number or PO ID if you have it. You can also paste the invoice text. Cast compares every billed line with the current RFQ and any identified PO, flags differences first, and asks about unclear items. For example, it will flag four packs of four plugs billed against four pieces requested, even if the invoice adds up. Review the proposed lines and costs in chat before approving a PO change.
- For pricelist imports, attach or paste the original CSV, Excel workbook, PDF, or photo directly in chat (or place it in `attachments/`). Your third-party agent reads it locally, reconciles every row against `find_vendor_catalog_items` (including archived items), presents the exact changes for approval, and writes approved creates/updates/archives directly via `save_vendor_catalog_items` (and `link_vendor_catalog_item` for variant links) without using Retale's server-side AI agent.
- For application changes, Cast presents the diff and dev test results in chat for your approval before deployment.

## Other clients

Register this local MCP server with any client that supports the stdio transport. Use the absolute path to Bun as the command. Supply the three arguments separately:

```text
--no-env-file
/absolute/path/to/retale/packages/cast/index.ts
mcp
```

Pass the same Retale API origin and attachment directory you use in the terminal. Configure the client to load this project's `AGENTS.md` if it needs a custom instructions path. A shell-capable harness can discover and invoke the same tools directly:

```sh
bun --no-env-file index.ts tools
bun --no-env-file index.ts call find_vendors '{"search":"Federal","limit":5}'
bun --no-env-file index.ts call get_rfq '{"rfqNumber":"RFQ-1042"}'
```

## Verification

From `packages/cast`, run `bun run typecheck` and `bun --no-env-file test tests/client.test.ts tests/operations.test.ts`. For the cross-client acceptance test, run this from the repository root with the isolated development stack available:

```sh
bash scripts/retale-dev-host.sh bun --env-file=.env.retale-dev.agents run packages/cast/tests/retale-dev-native-smoke.ts
```

The acceptance test uses API credits for both real clients and Retale’s assigned dev models. It uses a synthetic vendor, an unsent RFQ, an unapplied invoice review, and an Excel workbook with a PROGRAM sheet. It checks record IDs, source cells, revisions and catalog state, then removes its fixtures.
