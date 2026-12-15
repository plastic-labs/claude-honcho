/**
 * Labels for text an agent wrote in the user's slot.
 *
 * Claude Code delivers some agent-written prompts as if the user typed them: the
 * brief a coordinator relays to a session it spawns, the prompt an agent passes
 * to `claude -p`, the brief a session hands a desktop side session. They are
 * saved as the user's peer, as before, with message metadata that says an agent
 * wrote them. The keys are the ones codex-honcho and the dsh prototype use:
 *
 * - `subagent: true`: written by an agent, not the user
 * - `parent_session_id`: the session that started this one, when known
 * - `handoff: true`: the brief that opened the session
 *
 * No hook input says who wrote a prompt, so each path has its own signal:
 * - a relay envelope in the prompt (`<relay from="coordinator" session=… reason="spawn">`);
 * - HONCHO_PARENT_SESSION_ID, which SessionStart leaves in CLAUDE_ENV_FILE so every
 *   command the session's agent runs, `claude -p` included, inherits it;
 * - `textNotTyped: true` on the prompt's transcript entry, with no envelope
 *   (a desktop side session's brief). Only the transcript has it, so Stop labels
 *   the message after save-user-message saved it.
 */

import { appendFileSync, readFileSync } from "fs";
import { agentRelay, isEnvelope } from "./prompt-filters.js";

export interface AgentLabels {
  subagent: true;
  parent_session_id?: string;
  handoff?: true;
}

/** Set, through CLAUDE_ENV_FILE, in every command a session's agent runs: that session's id. */
export const PARENT_SESSION_ENV = "HONCHO_PARENT_SESSION_ID";

/** What a Claude Code session id looks like (a UUID); anything else is not written to a shell file. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Leave this session's id in CLAUDE_ENV_FILE, which Claude Code sources before
 * each command its agent runs. A `claude` the agent starts (`claude -p` workers)
 * inherits it and so knows which session started it. Appends, so other hooks'
 * lines stay; a line already there is not added again.
 */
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

/** The session whose agent started this one (see exportSessionForChildren), if any. */
export function parentSessionFromEnv(sessionId: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const parent = env[PARENT_SESSION_ENV]?.trim();
  return parent && parent !== sessionId ? parent : undefined;
}

export interface PromptContext {
  /** The session that started this one, from the environment (parentSessionFromEnv). */
  parent?: string;
  /** The prompt is the session's first. */
  opening: boolean;
  /** The prompt's transcript entry has `textNotTyped: true`. */
  notTyped?: boolean;
}

/**
 * The labels for a prompt as it arrived in the user slot (before unwrapping),
 * or undefined when the user wrote it. A human's message in an envelope is the
 * human's, whatever else holds.
 */
export function agentLabels(prompt: string, ctx: PromptContext): AgentLabels | undefined {
  const relay = agentRelay(prompt);
  if (relay) {
    // The coordinator started this session; another session that relays to it did not.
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
