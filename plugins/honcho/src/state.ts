/**
 * Per-window files the hooks write under ~/.honcho for the mod
 * (hooks/register.tsx) to read: hooks can't draw to the Claude Code TUI, so
 * they leave what the mod needs here, keyed by Claude Code's session_id.
 */

import { homedir } from "os";
import { join } from "path";
import { createHash } from "crypto";
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from "fs";

const DIR = join(homedir(), ".honcho");

function sessionFile(sessionId: string): string {
  return join(DIR, `session-${sessionId}.json`);
}
function noticeFile(sessionId: string): string {
  return join(DIR, `notice-${sessionId}.json`);
}
function turnFile(sessionId: string): string {
  return join(DIR, `turn-${sessionId}.json`);
}
function pauseFile(sessionId: string): string {
  return join(DIR, `pause-${sessionId}.json`);
}

/** Set by the mod (hooks/register.tsx). */
export function isModActive(): boolean {
  return process.env.HONCHO_MOD_UI === "1";
}

// The version nag, which the mod shows as a toast.
export function setNotice(text: string, sessionId: string): void {
  try {
    writeFileSync(noticeFile(sessionId), JSON.stringify({ text }));
  } catch {
    // best-effort
  }
}

// The hooks own the workspace + session-name math, so they write the resolved
// web URL here for `/honcho status` to show.
export function setSessionLink(url: string | null, name: string | undefined, sessionId?: string): void {
  if (!sessionId) return;
  try {
    writeFileSync(sessionFile(sessionId), JSON.stringify({ url, name }));
  } catch {
    // best-effort — /honcho status just omits the link if this is missing
  }
}

// What this window's upload hooks began and finished saving, so SessionEnd can
// tell what a print-mode exit cancelled (see session-end.ts). `startedAt` is
// when this process's session start ran: only turns after it are this run's.
export type TurnState = "pending" | "saved";
export type TurnPart = "prompt" | "reply";

interface TurnFile {
  startedAt?: string;
  prompt?: { hash: string; state: TurnState };
  reply?: { hash: string; state: TurnState };
  /** The last prompt Stop labeled as an agent's (see labelUntypedPrompt in stop.ts). */
  labeled?: string;
}

function textHash(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex");
}

function readTurnFile(sessionId: string): TurnFile {
  try {
    return JSON.parse(readFileSync(turnFile(sessionId), "utf-8")) as TurnFile;
  } catch {
    return {};
  }
}

function writeTurnFile(sessionId: string, data: TurnFile): void {
  try {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(turnFile(sessionId), JSON.stringify(data));
  } catch {
    // best-effort; SessionEnd then checks Honcho itself
  }
}

/** Record that a session start ran in this process (a compaction keeps the earlier one). */
export function markSessionStarted(sessionId: string, keepExisting = false): void {
  const data = readTurnFile(sessionId);
  if (keepExisting && data.startedAt) return;
  writeTurnFile(sessionId, { ...data, startedAt: new Date().toISOString() });
}

export function getSessionStartedAt(sessionId: string): string | undefined {
  return readTurnFile(sessionId).startedAt;
}

export function setTurnState(sessionId: string, part: TurnPart, text: string, state: TurnState): void {
  writeTurnFile(sessionId, { ...readTurnFile(sessionId), [part]: { hash: textHash(text), state } });
}

/** What the hook recorded for `text`, or undefined if it never got to it. */
export function getTurnState(sessionId: string, part: TurnPart, text: string): TurnState | undefined {
  const saved = readTurnFile(sessionId)[part];
  return saved?.hash === textHash(text) ? saved.state : undefined;
}

export function markPromptLabeled(sessionId: string, text: string): void {
  writeTurnFile(sessionId, { ...readTurnFile(sessionId), labeled: textHash(text) });
}

export function isPromptLabeled(sessionId: string, text: string): boolean {
  return readTurnFile(sessionId).labeled === textHash(text);
}

// The save hooks leave why Honcho refused a save here, for the next prompt's hook to say.
interface PauseFile {
  /** Unset once saves are accepted again. */
  reason?: string;
  told?: boolean;
}

function readPauseFile(sessionId: string): PauseFile {
  try {
    return JSON.parse(readFileSync(pauseFile(sessionId), "utf-8")) as PauseFile;
  } catch {
    return {};
  }
}

function writePauseFile(sessionId: string, data: PauseFile): void {
  try {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(pauseFile(sessionId), JSON.stringify(data));
  } catch {
    // best-effort
  }
}

/** Record that Honcho refuses this window's saves, or (no `reason`) accepts them again. */
export function setPaused(sessionId: string, reason?: string): void {
  const now = readPauseFile(sessionId);
  if (now.reason === reason) return;
  // A pause that ended before the user heard of it needs no "resumed" line.
  writePauseFile(sessionId, { reason, told: !reason && !now.told });
}

export function getPauseReason(sessionId: string): string | undefined {
  return readPauseFile(sessionId).reason;
}

/** The line to show the user, once per change. */
export function takePauseNotice(sessionId: string): string | undefined {
  const now = readPauseFile(sessionId);
  if (now.told !== false) return undefined;
  writePauseFile(sessionId, { ...now, told: true });
  return now.reason
    ? `[honcho] Memory is paused and this chat isn't being saved. ${now.reason}`
    : "[honcho] Memory is saving again. Messages from while it was paused were not saved.";
}

// Clean up this window's files when its session ends, so they don't accumulate.
export function clearSessionFiles(sessionId?: string): void {
  if (!sessionId) return;
  for (const f of [sessionFile(sessionId), noticeFile(sessionId), turnFile(sessionId), pauseFile(sessionId)]) {
    try { unlinkSync(f); } catch { /* already gone */ }
  }
}
