import fs from "node:fs";
import path from "node:path";
import { c } from "./ansi.mjs";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function loadEnvFiles(filenames = [".env"]) {
  for (const filename of filenames) {
    const filePath = path.resolve(process.cwd(), filename);
    if (!fs.existsSync(filePath)) continue;

    const raw = fs.readFileSync(filePath, "utf8");
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;

      const eqIndex = line.indexOf("=");
      if (eqIndex <= 0) continue;

      const key = line.slice(0, eqIndex).trim();
      let value = line.slice(eqIndex + 1).trim();

      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }

      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  }
}

export function failFast(message) {
  console.error(`\n${c.brightRed("[CONFIG ERROR]")} ${message}\n`);
  process.exit(1);
}

export function requireEnvVars(names, hintFile = ".env") {
  const missing = [];
  for (const name of names) {
    const val = process.env[name];
    if (typeof val !== "string" || val.trim() === "") {
      missing.push(name);
    }
  }

  if (missing.length > 0) {
    failFast(
      `Missing required environment variable(s): ${c.bold(missing.join(", "))}.\n` +
        `Copy the example env file to ${c.cyan(hintFile)} and fill in your credentials before running.`
    );
  }
}

export function requireUuid(value, name) {
  const trimmed = String(value ?? "").trim();
  if (!UUID_RE.test(trimmed)) {
    failFast(`${name} must be a valid UUID (received "${trimmed}").`);
  }
  return trimmed;
}

export function parsePollIntervalSeconds(rawValue) {
  if (rawValue === undefined || rawValue === "") {
    return 60;
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num < 60) {
    failFast(
      `POLL_INTERVAL_SECONDS must be >= 60 to protect your 1Claw free-tier quota (got "${rawValue}").`
    );
  }
  return Math.floor(num);
}
