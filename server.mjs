import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { c, formatClock, maskSecret, printBanner } from "./lib/ansi.mjs";
import { loadEnvFiles, requireEnvVars, requireUuid } from "./lib/env.mjs";
import { readLocalKillState, writeLocalKillState } from "./lib/localState.mjs";
import { OneClawAdminClient, OneClawApiError } from "./lib/oneclaw.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env.server first (so ONECLAW_ADMIN_KEY can live separately from agent .env),
// then fall back to .env for shared config or single-file local demos.
loadEnvFiles([".env.server", ".env"]);

requireEnvVars(
  ["ONECLAW_ADMIN_KEY", "ONECLAW_AGENT_ID", "VAULT_ID"],
  ".env.server (or .env)"
);

const ADMIN_KEY = process.env.ONECLAW_ADMIN_KEY.trim();
const AGENT_ID = requireUuid(process.env.ONECLAW_AGENT_ID, "ONECLAW_AGENT_ID");
const VAULT_ID = requireUuid(process.env.VAULT_ID, "VAULT_ID");
const BASE_URL = (process.env.ONECLAW_BASE_URL || "https://api.1claw.co").trim();
const PORT = Number(process.env.KILL_SWITCH_PORT || 3080);
const MIN_SYNC_INTERVAL_MS = 60000;

if (!ADMIN_KEY.startsWith("1ck_")) {
  console.log(
    c.yellow(
      "[WARN] ONECLAW_ADMIN_KEY does not start with 1ck_. Human/admin endpoints require a personal API key (1ck_...)."
    )
  );
}

const adminClient = new OneClawAdminClient({
  baseUrl: BASE_URL,
  adminKey: ADMIN_KEY,
});

const serverState = {
  agentSnapshot: null,
  lastSyncedAt: 0,
  syncInFlight: null,
  agentTelemetry: null,
  localEvents: readLocalKillState(),
  lastError: null,
};

async function syncAgentFromOneClaw({ force = false } = {}) {
  const now = Date.now();
  if (!force && serverState.agentSnapshot && now - serverState.lastSyncedAt < MIN_SYNC_INTERVAL_MS) {
    return {
      synced: false,
      cooldownRemainingMs: MIN_SYNC_INTERVAL_MS - (now - serverState.lastSyncedAt),
    };
  }

  if (serverState.syncInFlight) {
    return serverState.syncInFlight;
  }

  serverState.syncInFlight = (async () => {
    try {
      const agent = await adminClient.getAgent(AGENT_ID);
      serverState.agentSnapshot = {
        id: agent.id,
        name: agent.name,
        is_active: Boolean(agent.is_active),
        token_ttl_seconds: agent.token_ttl_seconds ?? 3600,
        auth_method: agent.auth_method ?? "api_key",
        last_active_at: agent.last_active_at ?? null,
      };
      serverState.lastSyncedAt = Date.now();
      serverState.lastError = null;
      return { synced: true, cooldownRemainingMs: 0 };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      serverState.lastError = detail;
      throw err;
    } finally {
      serverState.syncInFlight = null;
    }
  })();

  return serverState.syncInFlight;
}

function buildPublicStatus(syncMeta = null) {
  const now = Date.now();
  const nextSyncAvailableInMs = serverState.lastSyncedAt
    ? Math.max(0, MIN_SYNC_INTERVAL_MS - (now - serverState.lastSyncedAt))
    : 0;

  return {
    agentId: AGENT_ID,
    vaultId: VAULT_ID,
    agent: serverState.agentSnapshot,
    lastSyncedAt: serverState.lastSyncedAt
      ? new Date(serverState.lastSyncedAt).toISOString()
      : null,
    nextSyncAvailableInMs,
    syncMeta,
    localEvents: serverState.localEvents,
    agentTelemetry: serverState.agentTelemetry,
    oneclawRequests: adminClient.counter.snapshot(),
    lastError: serverState.lastError,
  };
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/local-events", (_req, res) => {
  res.json(serverState.localEvents);
});

app.post("/api/agent-telemetry", (req, res) => {
  const body = req.body ?? {};
  // Accept only safe non-secret telemetry fields
  serverState.agentTelemetry = {
    state: typeof body.state === "string" ? body.state : "unknown",
    mode: typeof body.mode === "string" ? body.mode : "cached",
    readsSucceeded: Number(body.readsSucceeded ?? 0),
    lastReadAt: body.lastReadAt ?? null,
    tokenIssuedAt: body.tokenIssuedAt ?? null,
    tokenExpiresAt: body.tokenExpiresAt ?? null,
    accessStoppedAt: body.accessStoppedAt ?? null,
    lastError: typeof body.lastError === "string" ? body.lastError : null,
    requestsTotal: Number(body.requestsTotal ?? 0),
    updatedAt: new Date().toISOString(),
  };
  res.json({ ok: true });
});

app.get("/api/status", async (req, res) => {
  const wantsSync = req.query.sync === "1";
  let syncMeta = null;

  if (wantsSync || !serverState.agentSnapshot) {
    try {
      syncMeta = await syncAgentFromOneClaw({ force: false });
    } catch (err) {
      const status = err instanceof OneClawApiError ? err.status : 502;
      return res.status(status).json({
        error: err instanceof Error ? err.message : String(err),
        ...buildPublicStatus({ synced: false }),
      });
    }
  }

  return res.json(buildPublicStatus(syncMeta));
});

app.post("/api/revoke", async (_req, res) => {
  try {
    const updated = await adminClient.setAgentActive(AGENT_ID, false);
    const revokedAt = new Date().toISOString();

    serverState.agentSnapshot = {
      id: updated.id ?? AGENT_ID,
      name: updated.name ?? serverState.agentSnapshot?.name ?? "Agent",
      is_active: Boolean(updated.is_active),
      token_ttl_seconds:
        updated.token_ttl_seconds ??
        serverState.agentSnapshot?.token_ttl_seconds ??
        3600,
      auth_method: updated.auth_method ?? "api_key",
      last_active_at: updated.last_active_at ?? null,
    };
    serverState.lastSyncedAt = Date.now();
    serverState.lastError = null;
    serverState.localEvents =
      writeLocalKillState({
        revokedAt,
        action: "revoke (PATCH is_active=false)",
      }) ?? { revokedAt, restoredAt: serverState.localEvents.restoredAt };

    console.log(
      `${c.gray(`[${formatClock()}]`)} ${c.brightRed("[REVOKE]")} ` +
        `PATCH /v1/agents/${AGENT_ID} { is_active: false } -> OK`
    );

    return res.json(buildPublicStatus({ synced: true, action: "revoked" }));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    serverState.lastError = detail;
    console.error(
      `${c.gray(`[${formatClock()}]`)} ${c.red("[REVOKE FAILED]")} ${detail}`
    );
    const status = err instanceof OneClawApiError ? err.status : 502;
    return res.status(status).json({ error: detail, ...buildPublicStatus() });
  }
});

app.post("/api/restore", async (_req, res) => {
  try {
    const updated = await adminClient.setAgentActive(AGENT_ID, true);
    const restoredAt = new Date().toISOString();

    serverState.agentSnapshot = {
      id: updated.id ?? AGENT_ID,
      name: updated.name ?? serverState.agentSnapshot?.name ?? "Agent",
      is_active: Boolean(updated.is_active),
      token_ttl_seconds:
        updated.token_ttl_seconds ??
        serverState.agentSnapshot?.token_ttl_seconds ??
        3600,
      auth_method: updated.auth_method ?? "api_key",
      last_active_at: updated.last_active_at ?? null,
    };
    serverState.lastSyncedAt = Date.now();
    serverState.lastError = null;
    serverState.localEvents =
      writeLocalKillState({
        revokedAt: null,
        restoredAt,
        action: "restore (PATCH is_active=true)",
      }) ?? { revokedAt: null, restoredAt };

    console.log(
      `${c.gray(`[${formatClock()}]`)} ${c.brightGreen("[RESTORE]")} ` +
        `PATCH /v1/agents/${AGENT_ID} { is_active: true } -> OK`
    );

    return res.json(buildPublicStatus({ synced: true, action: "restored" }));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    serverState.lastError = detail;
    console.error(
      `${c.gray(`[${formatClock()}]`)} ${c.red("[RESTORE FAILED]")} ${detail}`
    );
    const status = err instanceof OneClawApiError ? err.status : 502;
    return res.status(status).json({ error: detail, ...buildPublicStatus() });
  }
});

printBanner("Kill Switch Control Server");
console.log(c.gray("Configuration (secrets masked):"));
console.log(`  Base URL:   ${c.white(BASE_URL)}`);
console.log(`  Agent ID:   ${c.white(AGENT_ID)}`);
console.log(`  Vault ID:   ${c.white(VAULT_ID)}`);
console.log(`  Admin Key:  ${c.gray(maskSecret(ADMIN_KEY))}`);
console.log(`  Sync Guard: ${c.white("60s minimum interval between 1Claw status syncs")}`);
console.log("");

const httpServer = app.listen(PORT, "127.0.0.1", () => {
  console.log(
    `${c.brightGreen("[READY]")} Kill Switch UI running at ${c.cyan(`http://127.0.0.1:${PORT}`)}`
  );
  console.log(
    c.gray("Waiting for browser actions (ONECLAW_ADMIN_KEY stays server-side only).\n")
  );
});

function shutdownServer() {
  console.log(`\n${c.yellow("[STOP]")} Control server shutting down cleanly...\n`);
  adminClient.counter.printSummary();
  console.log("");
  httpServer.close(() => {
    process.exit(0);
  });
}

process.on("SIGINT", shutdownServer);
process.on("SIGTERM", shutdownServer);
