import {
  c,
  formatClock,
  formatDuration,
  maskSecret,
  printBanner,
  printRevokedBanner,
} from "./lib/ansi.mjs";
import {
  loadEnvFiles,
  parsePollIntervalSeconds,
  requireEnvVars,
  requireUuid,
} from "./lib/env.mjs";
import { readLocalKillState } from "./lib/localState.mjs";
import { OneClawAgentClient, OneClawApiError } from "./lib/oneclaw.mjs";

loadEnvFiles([".env"]);

requireEnvVars(
  ["ONECLAW_API_KEY", "ONECLAW_AGENT_ID", "VAULT_ID"],
  ".env"
);

const API_KEY = process.env.ONECLAW_API_KEY.trim();
const AGENT_ID = requireUuid(process.env.ONECLAW_AGENT_ID, "ONECLAW_AGENT_ID");
const VAULT_ID = requireUuid(process.env.VAULT_ID, "VAULT_ID");
const BASE_URL = (process.env.ONECLAW_BASE_URL || "https://api.1claw.co").trim();
const SECRET_PATH = (process.env.ONECLAW_SECRET_PATH || "api-keys/demo").trim();
const POLL_INTERVAL_SECONDS = parsePollIntervalSeconds(
  process.env.POLL_INTERVAL_SECONDS
);
const LOCAL_SERVER_PORT = Number(process.env.KILL_SWITCH_PORT || 3080);
const SHORT_MODE = process.argv.includes("--short");

if (!API_KEY.startsWith("ocv_")) {
  console.log(
    c.yellow(
      "[WARN] ONECLAW_API_KEY does not start with ocv_. Agent processes should use an agent key (ocv_...)."
    )
  );
}

const client = new OneClawAgentClient({
  baseUrl: BASE_URL,
  agentId: AGENT_ID,
  apiKey: API_KEY,
  vaultId: VAULT_ID,
  secretPath: SECRET_PATH,
});

const state = {
  readsSucceeded: 0,
  lastSuccessAt: null,
  accessStoppedAt: null,
  nextPollAt: Date.now(),
  pollInFlight: false,
  exiting: false,
};

let pollTimer = null;
let countdownTimer = null;

function clearLiveLine() {
  if (process.stdout.isTTY) {
    process.stdout.write("\r\x1b[2K");
  }
}

function renderLiveCountdown() {
  if (!process.stdout.isTTY || state.exiting) return;
  const tok = client.getTokenStatus();
  const nextInMs = Math.max(0, state.nextPollAt - Date.now());
  const ageStr = tok.cached ? formatDuration(tok.ageMs) : "none";
  const remStr = tok.cached
    ? tok.expired
      ? c.red("EXPIRED")
      : tok.remainingMs <= 30000
      ? c.yellow(formatDuration(tok.remainingMs))
      : c.green(formatDuration(tok.remainingMs))
    : c.gray("pending");

  const line =
    `${c.gray("[LIVE]")} ` +
    `token_age=${c.white(ageStr)} | ` +
    `token_expires_in=${remStr} | ` +
    `next_read_in=${c.cyan(formatDuration(nextInMs))} | ` +
    `reads_ok=${c.green(String(state.readsSucceeded))} | ` +
    `mode=${SHORT_MODE ? c.yellow("short") : c.cyan("cached")}`;

  process.stdout.write(`\r\x1b[2K${line}`);
}

async function sendLocalTelemetry(payload) {
  if (!Number.isFinite(LOCAL_SERVER_PORT) || LOCAL_SERVER_PORT <= 0) return;
  try {
    await fetch(`http://127.0.0.1:${LOCAL_SERVER_PORT}/api/agent-telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    // Local control panel server is optional; ignore if not running.
  }
}

async function fetchLocalRevokeTimestamp() {
  if (Number.isFinite(LOCAL_SERVER_PORT) && LOCAL_SERVER_PORT > 0) {
    try {
      const res = await fetch(
        `http://127.0.0.1:${LOCAL_SERVER_PORT}/api/local-events`,
        { signal: AbortSignal.timeout(1000) }
      );
      if (res.ok) {
        const data = await res.json();
        if (data?.revokedAt) return data.revokedAt;
      }
    } catch {
      // Fall back to local state file below.
    }
  }
  const fileState = readLocalKillState();
  return fileState.revokedAt ?? null;
}

function printSummary(revokedAtIso) {
  console.log(c.cyan("--- Final Summary ---"));
  console.log(`Reads succeeded:     ${c.bold(String(state.readsSucceeded))}`);
  if (revokedAtIso) {
    console.log(
      `Time of revoke:      ${c.yellow(formatClock(revokedAtIso))} (${revokedAtIso})`
    );
  } else {
    console.log(
      `Time of revoke:      ${c.gray("Not recorded locally (revoked via external dashboard/API)")}`
    );
  }

  if (state.accessStoppedAt) {
    console.log(
      `Time access stopped: ${c.red(formatClock(state.accessStoppedAt))} (${state.accessStoppedAt})`
    );
    if (revokedAtIso) {
      const deltaMs =
        new Date(state.accessStoppedAt).getTime() -
        new Date(revokedAtIso).getTime();
      if (Number.isFinite(deltaMs) && deltaMs >= 0) {
        console.log(
          `Overlap after revoke:${c.white(" " + formatDuration(deltaMs))} (cached JWT grace window)`
        );
      }
    }
  } else {
    console.log(`Time access stopped: ${c.gray("N/A (stopped by operator)")}`);
  }
  console.log("");
  client.counter.printSummary();
  console.log("");
}

async function shutdown({ revoked = false } = {}) {
  if (state.exiting) return;
  state.exiting = true;

  if (pollTimer) clearInterval(pollTimer);
  if (countdownTimer) clearInterval(countdownTimer);
  clearLiveLine();

  if (revoked) {
    printRevokedBanner();
  } else {
    console.log(`\n${c.yellow("[STOP]")} Agent shutting down cleanly...\n`);
  }

  const revokedAtIso = await fetchLocalRevokeTimestamp();
  printSummary(revokedAtIso);
  process.exit(0);
}

async function pollOnce() {
  if (state.pollInFlight || state.exiting) return;
  state.pollInFlight = true;

  const now = new Date();
  state.nextPollAt = now.getTime() + POLL_INTERVAL_SECONDS * 1000;

  try {
    const result = await client.readSecret({ forceRefresh: SHORT_MODE });
    state.readsSucceeded += 1;
    state.lastSuccessAt = now.toISOString();

    clearLiveLine();
    const tokenMode = result.refreshed ? "REFRESHED" : "CACHED";
    const statusLine =
      `${c.gray(`[${formatClock(now)}]`)} ` +
      `${c.brightGreen("READ OK")} ` +
      `path=${c.white(result.path)} ` +
      `v${result.version} ` +
      `val=${c.gray(result.maskedValue)} ` +
      `| jwt=${result.refreshed ? c.yellow(tokenMode) : c.cyan(tokenMode)} ` +
      `age=${c.white(formatDuration(result.tokenStatus.ageMs))} ` +
      `expires_in=${c.green(formatDuration(result.tokenStatus.remainingMs))} ` +
      `| reqs=${c.bold(String(client.counter.total))}`;
    console.log(statusLine);

    await sendLocalTelemetry({
      state: "active",
      mode: SHORT_MODE ? "short" : "cached",
      readsSucceeded: state.readsSucceeded,
      lastReadAt: state.lastSuccessAt,
      tokenIssuedAt: result.tokenStatus.issuedAt
        ? new Date(result.tokenStatus.issuedAt).toISOString()
        : null,
      tokenExpiresAt: result.tokenStatus.expiresAt
        ? new Date(result.tokenStatus.expiresAt).toISOString()
        : null,
      requestsTotal: client.counter.total,
    });
  } catch (err) {
    clearLiveLine();
    const tok = client.getTokenStatus();
    const ageText = tok.cached ? formatDuration(tok.ageMs) : "none";
    const remText = tok.cached
      ? tok.expired
        ? "0s (expired)"
        : formatDuration(tok.remainingMs)
      : "0s";

    if (
      err instanceof OneClawApiError &&
      (err.status === 401 || err.status === 403)
    ) {
      state.accessStoppedAt = now.toISOString();
      console.log(
        `${c.gray(`[${formatClock(now)}]`)} ` +
          `${c.brightRed(`AUTH ERROR ${err.status}`)} ` +
          `${c.red(err.detail)} ` +
          `| token_age=${ageText} expires_in=${remText} ` +
          `| endpoint=${c.gray(err.endpoint)}`
      );

      await sendLocalTelemetry({
        state: "revoked",
        mode: SHORT_MODE ? "short" : "cached",
        readsSucceeded: state.readsSucceeded,
        lastReadAt: state.lastSuccessAt,
        accessStoppedAt: state.accessStoppedAt,
        lastError: `${err.status} ${err.detail}`,
        requestsTotal: client.counter.total,
      });

      await shutdown({ revoked: true });
      return;
    }

    const errMsg = err instanceof Error ? err.message : String(err);
    console.log(
      `${c.gray(`[${formatClock(now)}]`)} ` +
        `${c.red("READ ERROR")} ${errMsg} ` +
        `| token_age=${ageText} expires_in=${remText}`
    );
  } finally {
    state.pollInFlight = false;
    renderLiveCountdown();
  }
}

process.on("SIGINT", () => {
  void shutdown({ revoked: false });
});
process.on("SIGTERM", () => {
  void shutdown({ revoked: false });
});

printBanner("Worker Agent (Kill Switch Demo)");
console.log(c.gray("Configuration (secrets masked):"));
console.log(`  Base URL:      ${c.white(BASE_URL)}`);
console.log(`  Agent ID:      ${c.white(AGENT_ID)}`);
console.log(`  Vault ID:      ${c.white(VAULT_ID)}`);
console.log(`  Secret Path:   ${c.white(SECRET_PATH)}`);
console.log(`  Agent Key:     ${c.gray(maskSecret(API_KEY))}`);
console.log(`  Poll Interval: ${c.white(`${POLL_INTERVAL_SECONDS}s`)} (min 60s enforced)`);
console.log(
  `  Token Mode:    ${
    SHORT_MODE
      ? c.yellow("--short (refresh JWT on every poll; uses more API calls)")
      : c.cyan("cached (reuse JWT in memory until expiry)")
  }`
);
console.log("");

await pollOnce();

if (!state.exiting) {
  pollTimer = setInterval(() => {
    void pollOnce();
  }, POLL_INTERVAL_SECONDS * 1000);

  if (process.stdout.isTTY) {
    countdownTimer = setInterval(renderLiveCountdown, 1000);
  }
}
