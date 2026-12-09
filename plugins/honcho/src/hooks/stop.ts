import { Session, Peer } from "@honcho-ai/sdk";
import { initHook, loadConfig, getSessionName, getChatSessionName, getCachedStdin, readStdinText, isLoggingEnabled, isMessageSavingEnabled } from "../config.js";
import { createHonchoClient } from "../honcho-client.js";
import { joinSharedSession } from "../skills/backfill.js";
import { existsSync, readFileSync } from "fs";
import { chunkContent, addMessagesBatched } from "../cache.js";
import { logHook, logApiCall, setLogContext } from "../log.js";
import { visStopMessage } from "../visual.js";
import { isHarnessInjected, isSlashCommand } from "../prompt-filters.js";

interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  stop_hook_active?: boolean;
  workspace_roots?: string[];
  last_assistant_message?: string;
}

interface TranscriptEntry {
  type?: string;
  role?: string;
  timestamp?: string;
  isMeta?: boolean;
  promptSource?: string;
  origin?: { kind?: string };
  message?: {
    role?: string;
    content: string | Array<{ type: string; text?: string; name?: string; input?: any }>;
  };
  content?: string | Array<{ type: string; text?: string }>;
}

/** System-injected wakeup (task notification etc.). Not a real prompt, but the Stop
 *  hook already fired for everything before it, so it ends the previous segment. */
function isWakeupBoundary(entry: TranscriptEntry): boolean {
  return entry.promptSource === "system" || entry.origin?.kind === "task-notification";
}

function userText(entry: TranscriptEntry): string {
  const mc = entry.message?.content ?? entry.content;
  if (typeof mc === "string") return mc;
  if (Array.isArray(mc)) return mc.filter((b) => b.type === "text" && b.text).map((b) => b.text!).join("");
  return "";
}

/** Same prompt classifier as the live hooks; literal XML is still user text. */
function isRealUserPrompt(entry: TranscriptEntry): boolean {
  if (entry.isMeta) return false;
  const text = userText(entry);
  return !isHarnessInjected(text) && !isSlashCommand(text);
}

/** Typed slash command or skill invocation. Not prompt text to upload, but it starts
 *  a turn, so the previous turn's reply must not be collected again. Model-invoked
 *  skills record the same tags with isMeta set and stay inside the current turn. */
function isSlashCommandBoundary(entry: TranscriptEntry): boolean {
  return !entry.isMeta && isSlashCommand(userText(entry));
}

function assistantText(entry: TranscriptEntry): string {
  const mc = entry.message?.content ?? entry.content;
  if (typeof mc === "string") return mc;
  if (Array.isArray(mc)) {
    return mc.filter((p) => p.type === "text" && p.text).map((p) => p.text!).join("\n\n");
  }
  return "";
}

type TurnBlock = { text: string; timestamp?: string };

/** Assistant text blocks of the just-completed segment: everything since the last
 *  real user prompt, slash command, or wakeup boundary. Wakeup firings would otherwise re-collect
 *  the whole accumulated turn, duplicating blocks already uploaded. Stop can fire
 *  before the final assistant entry is flushed, so the payload's copy of it fills in. */
export function getCurrentTurnAssistantMessages(transcriptPath: string, lastAssistantMessage?: string): TurnBlock[] {
  const blocks = readTranscriptTurnBlocks(transcriptPath);
  const last = lastAssistantMessage?.trim();
  if (last && blocks[blocks.length - 1]?.text.trim() !== last) blocks.push({ text: last });
  return blocks;
}

function readTranscriptTurnBlocks(transcriptPath: string): TurnBlock[] {
  if (!transcriptPath || !existsSync(transcriptPath)) return [];

  let lines: string[];
  try {
    lines = readFileSync(transcriptPath, "utf-8").trim().split("\n").filter((l) => l.trim());
  } catch {
    return [];
  }

  // Walk back to the last real user prompt, slash command, or wakeup — the start of the current segment.
  let lastPromptIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const entry: TranscriptEntry = JSON.parse(lines[i]);
      if (
        (entry.type || entry.role) === "user" &&
        (isRealUserPrompt(entry) || isSlashCommandBoundary(entry) || isWakeupBoundary(entry))
      ) {
        lastPromptIdx = i;
        break;
      }
    } catch {
      continue;
    }
  }
  // return nothing if there's no last prompt
  if (lastPromptIdx === -1) return [];

  const blocks: TurnBlock[] = [];
  for (let i = lastPromptIdx + 1; i < lines.length; i++) {
    try {
      const entry: TranscriptEntry = JSON.parse(lines[i]);
      if ((entry.type || entry.role) !== "assistant") continue;
      const text = assistantText(entry);
      if (text && text.trim()) blocks.push({ text, timestamp: entry.timestamp });
    } catch {
      continue;
    }
  }
  return blocks;
}

export async function handleStop(): Promise<void> {
  const config = loadConfig();
  if (!config) {
    process.exit(0);
  }
  // A repo-local config can keep a project's messages out of Honcho.
  if (!isMessageSavingEnabled()) {
    process.exit(0);
  }

  let hookInput: HookInput = {};
  try {
    const input = getCachedStdin() ?? await readStdinText();
    if (input.trim()) {
      hookInput = JSON.parse(input);
    }
  } catch {
    process.exit(0);
  }

  // If stop_hook_active is true, Claude is already continuing from a previous stop hook
  // Don't process to avoid infinite loops
  if (hookInput.stop_hook_active) {
    process.exit(0);
  }

  const cwd = hookInput.workspace_roots?.[0] || hookInput.cwd || process.cwd();
  const transcriptPath = hookInput.transcript_path;
  const sessionName = getSessionName(hookInput.session_id);

  setLogContext(cwd, sessionName ?? undefined);
  if (!sessionName) {
    logHook("stop", "No Claude Code session id; skipping");
    process.exit(0);
  }

  const turnMessages = getCurrentTurnAssistantMessages(transcriptPath || "", hookInput.last_assistant_message);

  if (turnMessages.length === 0) {
    logHook("stop", `Skipping (no assistant content this turn)`);
    process.exit(0);
  }

  logHook("stop", `Capturing ${turnMessages.length} assistant message(s) this turn`);

  try {
    const honcho = await createHonchoClient(config);
    await joinSharedSession(honcho, config.workspace, sessionName, getChatSessionName(hookInput.session_id), cwd)
      .catch((e) => logHook("stop", `Could not join the shared session: ${e}`));

    // Local peer handle, no get-or-create hop (see postUserMessage in user-prompt.ts).
    const noEnsure = () => Promise.resolve();
    const aiPeer = new Peer(config.aiPeer, honcho.workspaceId, honcho.http, undefined, undefined, noEnsure);

    // Last block is the turn's response; earlier ones are intermediate reasoning.
    const fallbackTs = new Date().toISOString();
    const lastIdx = turnMessages.length - 1;
    const messages = turnMessages.flatMap((block, i) =>
      chunkContent(block.text).map((chunk) =>
        aiPeer.message(chunk, {
          createdAt: block.timestamp || fallbackTs,
          metadata: {
            type: i === lastIdx ? "assistant_response" : "assistant_intermediate",
          },
        })
      )
    );
    logApiCall("session.addMessages", "POST", `${turnMessages.length} assistant msg(s), ${messages.length} chunk(s), direct`);

    const session = new Session(sessionName, honcho.workspaceId, honcho.http, undefined, undefined, noEnsure);
    await addMessagesBatched(session, messages, (e) => {
      logHook("stop", `Direct upload failed, retrying via get-or-create: ${e}`);
      return honcho.session(sessionName);
    });

    logHook("stop", `Saved ${turnMessages.length} assistant message(s)`);
  } catch (error) {
    logHook("stop", `Upload failed: ${error}`, { error: String(error) });
    const seeLog = isLoggingEnabled() ? " (see ~/.honcho/activity.log)" : "";
    visStopMessage("warn", `upload failed, ${turnMessages.length} assistant msg(s) not saved${seeLog}`);
  }

  process.exit(0);
}

/** Entry point: reads stdin once, then runs the handler. */
export async function main(): Promise<void> {
  await initHook();
  await handleStop();
}
