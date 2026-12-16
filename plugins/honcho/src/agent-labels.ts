// Metadata for prompts an agent wrote in the user's slot (DEV-3580).

import { appendFileSync, readFileSync } from "fs";
import { agentRelay, isEnvelope } from "./prompt-filters.js";

export interface AgentLabels {
  subagent: true;
  parent_session_id?: string;
  handoff?: true;
}

/** The parent session's id, inherited through CLAUDE_ENV_FILE. */
export const PARENT_SESSION_ENV = "HONCHO_PARENT_SESSION_ID";

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Write this session's id to CLAUDE_ENV_FILE so `claude -p` workers inherit it. */
export function exportSessionForChildren(sessionId: string | undefined, envFile = process.env.CLAUDE_ENV_FILE): boolean {
  if (!envFile || !sessionId || !SESSION_ID.test(sessionId)) return false;
  const line = `export ${PARENT_SESSION_ENV}=${sessionId}`;
  try {
    let existing = "";
    try {
      existing = readFileSync(envFile, "utf-8");
    } catch {
      // Not written yet
    }
    if (existing.split("\n").includes(line)) return true;
    appendFileSync(envFile, `${existing && !existing.endsWith("\n") ? "\n" : ""}${line}\n`);
    return true;
  } catch {
    return false;
  }
}

/** The session that started this one, if any. */
export function parentSessionFromEnv(sessionId: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const parent = env[PARENT_SESSION_ENV]?.trim();
  return parent && parent !== sessionId ? parent : undefined;
}

export interface PromptContext {
  parent?: string;
  /** The session's first prompt. */
  opening: boolean;
  /** Its transcript entry has `textNotTyped: true`. */
  notTyped?: boolean;
}

/** Labels for a raw prompt, or undefined when the user wrote it. */
export function agentLabels(prompt: string, ctx: PromptContext): AgentLabels | undefined {
  const relay = agentRelay(prompt);
  if (relay) {
    const parent = relay.from === "coordinator" ? relay.session ?? ctx.parent : ctx.parent;
    return {
      subagent: true,
      ...(parent && { parent_session_id: parent }),
      ...(relay.reason === "spawn" && { handoff: true as const }),
    };
  }
  if (isEnvelope(prompt)) return undefined;
  if (!ctx.parent && !ctx.notTyped) return undefined;
  return {
    subagent: true,
    ...(ctx.parent && { parent_session_id: ctx.parent }),
    ...(ctx.opening && { handoff: true as const }),
  };
}
