const ESC = "\x1b[";
const RESET = `${ESC}0m`;

export const c = {
  red: (s) => `${ESC}31m${s}${RESET}`,
  brightRed: (s) => `${ESC}91;1m${s}${RESET}`,
  green: (s) => `${ESC}32m${s}${RESET}`,
  brightGreen: (s) => `${ESC}92;1m${s}${RESET}`,
  yellow: (s) => `${ESC}33m${s}${RESET}`,
  cyan: (s) => `${ESC}36m${s}${RESET}`,
  white: (s) => `${ESC}97;1m${s}${RESET}`,
  gray: (s) => `${ESC}90m${s}${RESET}`,
  bold: (s) => `${ESC}1m${s}${RESET}`,
  dim: (s) => `${ESC}2m${s}${RESET}`,
  bgRedWhite: (s) => `${ESC}41;97;1m${s}${RESET}`,
};

export function printBanner(subtitle = "Kill Switch Demo") {
  const rows = [
    ["  ██╗  ", " ██████╗██╗      █████╗ ██╗    ██╗"],
    [" ███║  ", "██╔════╝██║     ██╔══██╗██║    ██║"],
    [" ╚██║  ", "██║     ██║     ███████║██║ █╗ ██║"],
    ["  ██║  ", "██║     ██║     ██╔══██║██║███╗██║"],
    ["  ██║  ", "╚██████╗███████╗██║  ██║╚███╔███╔╝"],
    ["  ╚═╝  ", " ╚═════╝╚══════╝╚═╝  ╚═╝ ╚══╝╚══╝ "],
  ];

  console.log("");
  for (const [onePart, clawPart] of rows) {
    console.log(`${c.brightRed(onePart)}${c.white(clawPart)}`);
  }
  console.log(`  ${c.gray("HSM-Backed Agent Secrets")}  ${c.cyan(subtitle)}`);
  console.log("");
}

export function printRevokedBanner() {
  const lines = [
    "================================================================",
    "                        ACCESS REVOKED                          ",
    "     Agent token refresh was rejected by 1Claw (kill switch)    ",
    "================================================================",
  ];
  console.log("");
  for (const line of lines) {
    console.log(c.bgRedWhite(line));
  }
  console.log("");
}

export function maskSecret(value) {
  if (typeof value !== "string" || value.length === 0) {
    return "<empty>";
  }
  if (value.length <= 8) {
    return "*".repeat(value.length);
  }
  return `${value.slice(0, 4)}...${value.slice(-2)} (len:${value.length})`;
}

export function formatClock(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toTimeString().slice(0, 8);
}

export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins === 0) {
    return `${secs}s`;
  }
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}
