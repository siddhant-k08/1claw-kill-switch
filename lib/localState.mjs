import fs from "node:fs";
import path from "node:path";

const STATE_PATH = path.resolve(process.cwd(), ".kill-switch-state.json");

export function readLocalKillState() {
  try {
    if (!fs.existsSync(STATE_PATH)) {
      return { revokedAt: null, restoredAt: null, action: null };
    }
    const raw = fs.readFileSync(STATE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return {
      revokedAt: parsed.revokedAt ?? null,
      restoredAt: parsed.restoredAt ?? null,
      action: parsed.action ?? null,
    };
  } catch {
    return { revokedAt: null, restoredAt: null, action: null };
  }
}

export function writeLocalKillState(patch) {
  try {
    const current = readLocalKillState();
    const next = { ...current, ...patch };
    fs.writeFileSync(STATE_PATH, JSON.stringify(next, null, 2), "utf8");
    return next;
  } catch {
    return null;
  }
}
