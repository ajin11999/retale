# Retale Cast

Open this folder in your agent client and start a conversation. “What should I reorder from Federal?” works as a first message. You can supply the vendor’s WhatsApp text, an invoice, or a pricelist later in the same chat.

## Start on this workstation

From the repository root, install dependencies once with `bun install --frozen-lockfile`. Then sign in to the development Retale instance using your own account and start either client:

```sh
cd packages/cast
bun --no-env-file index.ts login
bun --no-env-file launch.ts opencode --dev-model
```

To open Codex, run `bun --no-env-file launch.ts codex --dev-model` instead. Both launchers select the configured API-key model. The dev shortcut reads the existing invoice model profile from `.env.retale-dev.agents` and connects to `http://127.0.0.1:13000`. Start typing in the native client. Use its session list to reopen a previous conversation.

## Use your own API profile or the live Retale instance

The Retale login controls which business records you can access. The model API key pays for the native client’s model calls. Retale uses the agents assigned in its own settings for server-side document extraction and RFQ drafting.

Set the following in your workstation environment:

- `RETALE_CAST_API_URL` is the **Retale API origin**. The production LAN API is `https://192.168.0.251:8443`. For development the default is `http://127.0.0.1:13000`.
- `RETALE_CAST_MODEL_BASE_URL` is your model provider’s API base URL, including its API prefix (typically `/v1`). The two bundled client profiles use the Responses API with function calling.
- `RETALE_CAST_MODEL` is the model ID. Supply `RETALE_CAST_MODEL_KEY` from your workstation’s secret manager or private environment.

For the LAN API, trust Retale’s local CA. You can set `NODE_EXTRA_CA_CERTS` to the absolute path of the trusted `retale-root.crt` before launching Bun. Run `bun --no-env-file index.ts login` for that API origin, then `bun --no-env-file launch.ts opencode` or `bun --no-env-file launch.ts codex`. Password and two-factor inputs stay in the terminal. `index.ts status` shows the active origin and username, and `index.ts logout` revokes that session. Each origin has its own session in the user-private Cast state directory.

For a desktop client, add `--configure-only` to the launch command, open this folder as a trusted project, and make the provider key available as `RETALE_CAST_MODEL_KEY` to the desktop process. The generated OpenCode and Codex project profiles contain endpoint and model settings. The launch commands supply the key through the process environment.

## Work across clients

- Save a draft in Retale, then give another client the RFQ number or the pricelist task ID. For example, “Continue RFQ-1042. The vendor says two clips are available. Review invoice.pdf against that RFQ.” Each client keeps its own native conversation history.
- For original document uploads, place files in `attachments/` here or set `RETALE_CAST_ATTACHMENTS_DIR` to your vendor-document folder before starting the client. Refer to files by name. This lets Retale read the original workbook cells and PDF pages even when a harness sends only an image preview. Pasted invoice text works on its own.
- Ask for source cells, corrections or an earlier revision in chat. Cast shows the proposed changes and warnings in the conversation. Reply there to approve the exact revision. Cast returns the saved review ID or draft PO ID after approval.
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
