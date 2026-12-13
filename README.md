# 1Claw Kill Switch Demo

A minimal Node.js (ESM) demonstration of short-lived 1Claw agent JWTs, in-memory token caching, live expiry countdowns, and agent revocation via a local kill-switch control panel.

## What It Demonstrates

1. **Short-lived agent tokens**: `agent.mjs` exchanges a long-lived agent API key (`ocv_...`) via `POST /v1/auth/agent-token` for a short-lived Bearer JWT, caches it in memory, and reads `api-keys/demo` from your 1Claw vault every 60 seconds.
2. **Live token countdown and masking**: Each read prints a colored terminal status line with timestamp, JWT age, remaining TTL countdown, masked secret value, and request count. Secrets and JWTs are never logged unmasked or written to disk.
3. **Kill-switch revocation (`server.mjs` + `public/index.html`)**: A local Express control panel uses a separate server-only admin key (`ONECLAW_ADMIN_KEY`, `1ck_...`) to call `PATCH /v1/agents/{agent_id}` with `{ "is_active": false }` (and supports restoring via `{ "is_active": true }`).
4. **The demo moment**:
   - In **normal (cached) mode**, after you click **REVOKE AGENT**, the agent keeps succeeding with its cached JWT until that token's TTL expires. On the next refresh, `POST /v1/auth/agent-token` fails with `401`, and the agent prints a red **ACCESS REVOKED** banner, a final summary (`reads succeeded`, `time of revoke`, `time access stopped`), and exits cleanly.
   - In **`--short` mode**, the agent forces a fresh `POST /v1/auth/agent-token` call on every 60-second poll so revocation takes effect on the very next poll.

## What Revocation Does to Already-Issued Tokens (From 1Claw Docs)

Based on the official 1Claw documentation (`docs.1claw.co/llms-full.txt` and `api.1claw.co/openapi.json`), different revocation actions have different effects on already-issued agent JWTs:

| Action | Documented Endpoint | Effect on Already-Issued JWTs | Reversible? |
| --- | --- | --- | --- |
| **Disable / Suspend Agent** (used by this demo) | `PATCH /v1/agents/{agent_id}` with `{"is_active": false}` | **Prevents new tokens** at `POST /v1/auth/agent-token` (`401`). Already-issued JWTs continue working until they expire. | **Yes** (`{"is_active": true}` via the **RESTORE AGENT** button) |
| **Rotate Agent API Key** | `POST /v1/agents/{agent_id}/rotate-key` | Invalidates the old `ocv_` API key so new token exchanges fail (`401`). Docs do not state active JWTs are revoked. | **No** (old key cannot be restored; distribute the new `ocv_` key) |
| **Delete Agent (Hard Kill)** | `DELETE /v1/agents/{agent_id}` | **Permanently deletes** the agent, removes its policies, and **immediately revokes all active JWTs**. | **No** (register a new agent via `POST /v1/agents`) |
| **Remove Access Policy** | `DELETE /v1/vaults/{vault_id}/policies/{policy_id}` | **Immediately revokes all active JWTs** for that agent via `agent_active_tokens` and `revoked_tokens`. Next request fails (`401`/`403`). | **Yes** (create a new policy grant) |

This demo uses `PATCH /v1/agents/{agent_id}` (`{"is_active": false}`) because it demonstrates both the cached-JWT grace window until expiry and clean restoration (`{"is_active": true}`) without permanently deleting your agent on the Free tier (which allows 1 agent).

## Architecture

```mermaid
flowchart LR
  subgraph Local["Local Machine"]
    A["agent.mjs (Worker)"]
    S["server.mjs (Express)"]
    B["Browser UI (public/index.html)"]
    B -->|"POST /api/revoke or /api/restore"| S
    A -.->|"Non-secret local telemetry"| S
  end

  subgraph OneClaw["1Claw API (https://api.1claw.co)"]
    AuthAgent["POST /v1/auth/agent-token"]
    VaultRead["GET /v1/vaults/:vault_id/secrets/api-keys/demo"]
    AuthHuman["POST /v1/auth/api-key-token"]
    AgentAdmin["GET / PATCH /v1/agents/:agent_id"]
  end

  A -->|"ocv_ key (cached until TTL)"| AuthAgent
  A -->|"Bearer Agent JWT (every 60s)"| VaultRead
  S -->|"1ck_ admin key (server only)"| AuthHuman
  S -->|"Bearer Admin JWT (is_active toggle)"| AgentAdmin
```

## Setup Steps

### 1. Prerequisites

- Node.js 20+
- A free 1Claw account (`https://1claw.co`)

> **Free tier quota note:** The 1Claw Free tier includes **1 vault, 10 secrets, 1 agent, and 100 API calls/month**. This project caches JWTs in memory, enforces a minimum 60-second poll interval, rate-limits manual server status syncs to 60 seconds, and prints the total 1Claw request counter at exit.

### 2. Configure 1Claw Resources

1. **Create a vault** in the 1Claw dashboard (note its UUID as `VAULT_ID`).
2. **Store the demo secret** at path `api-keys/demo` (for example value `sk_demo_1234567890`).
3. **Register an agent** (note `ONECLAW_AGENT_ID` and the one-time `ONECLAW_API_KEY` starting with `ocv_`).
4. **Grant read access**: Create an access policy on your vault for that agent with path pattern `api-keys/*` (or `api-keys/demo`) and permission `read`.
5. **Optional (recommended for the normal cached demo)**: Set the agent's `token_ttl_seconds` to `120` (2 minutes) instead of the 3600s (1 hour) default so you do not have to wait an hour for the cached JWT to expire during the demo. You can set **Token TTL** in the 1Claw dashboard under **Agent detail -> Token Scoping -> Token TTL**, or via:
   ```bash
   curl -X PATCH "https://api.1claw.co/v1/agents/$ONECLAW_AGENT_ID" \
     -H "Authorization: Bearer $ADMIN_JWT" \
     -H "Content-Type: application/json" \
     -d '{"token_ttl_seconds": 120}'
   ```
6. **Create a personal API key** (`1ck_...`) in the 1Claw dashboard under **Settings -> Security -> API keys** for `ONECLAW_ADMIN_KEY`.

### 3. Install Dependencies

```bash
npm install
```

### 4. Configure Environment Files

Keep agent credentials in `.env` and the admin credential in `.env.server` (never sent to the browser):

```bash
cp .env.example .env
cp .env.server.example .env.server
```

Edit `.env`:
```env
ONECLAW_API_KEY=ocv_your_agent_key
ONECLAW_AGENT_ID=your-agent-uuid
VAULT_ID=your-vault-uuid
ONECLAW_BASE_URL=https://api.1claw.co
ONECLAW_SECRET_PATH=api-keys/demo
POLL_INTERVAL_SECONDS=60
KILL_SWITCH_PORT=3080
```

Edit `.env.server`:
```env
ONECLAW_ADMIN_KEY=1ck_your_personal_admin_key
ONECLAW_AGENT_ID=your-agent-uuid
VAULT_ID=your-vault-uuid
ONECLAW_BASE_URL=https://api.1claw.co
KILL_SWITCH_PORT=3080
```

## Running the Demo

Start the local kill-switch control panel in terminal 1:

```bash
npm run server
```

Open `http://127.0.0.1:3080` in your browser.

Start the worker agent in terminal 2:

```bash
# Normal mode: caches JWT in memory until expiry (recommended for demonstrating TTL grace window)
npm run agent
```

Or run with `--short` so revocation shows on the very next 60s poll:

```bash
# Short mode: forces POST /v1/auth/agent-token refresh before every read
npm run agent:short
```

### Trade-off of `--short` Mode

- **Normal (cached) mode**: Calls `POST /v1/auth/agent-token` once per TTL window, then only calls `GET /v1/vaults/{vault_id}/secrets/{path}` every 60s (~1 request/min). Best for saving Free-tier quota (100 calls/month) and demonstrating how cached JWTs continue working until expiry.
- **`--short` mode**: Forces `POST /v1/auth/agent-token` on every 60s cycle plus the secret read (~2 requests/min, doubling token-exchange API usage). Exit promptly when finished so you do not exhaust your monthly quota.

### Restoring Access

- Click **RESTORE AGENT (is_active = true)** in the browser UI and re-run `npm run agent` to resume without creating a new API key.
- If you instead delete the agent permanently (`DELETE /v1/agents/{agent_id}`), recovery requires creating a new agent (`POST /v1/agents`) and granting a new read policy.
