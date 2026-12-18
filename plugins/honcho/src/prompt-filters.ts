// Prompt classifiers shared by the prompt hooks and Stop's transcript parser.

import { existsSync } from "fs";

// Harness-injected turns that Claude Code delivers in the user-message slot but
// the human never typed: background-task events, slash-command stdout, injected
// system reminders.
const HARNESS_INJECTED_PATTERNS = [
  /^<task-notification(?=[\s/>])/,
  // Another Claude Code session's message (SendMessage), delivered in the user slot.
  // It is that agent's text, not the human's.
  /^<cross-session-message(?=[\s/>])/,
  // Subagent hand-backs are also delivered as user turns. Require a tag-name
  // delimiter, not \b (which would also match <agent-message-example>).
  /^<agent-message(?=[\s/>])/,
  // Either message behind the preamble line Claude Code puts in front of it:
  // "Another Claude session sent a message:" or "... while you were working:".
  /^Another Claude session sent a message[^\n:]*:\s*<(?:agent|cross-session)-message(?=[\s/>])/,
  // A desktop-app scheduled task fires its stored prompt in this envelope (#181).
  /^<scheduled-task(?=[\s/>])/,
  // Keep known scaffold excluded when replay uses this classifier instead of
  // rejecting all XML-looking user content.
  /^<channel(?=[\s/>])/,
  /^<local-command-caveat(?=[\s/>])/,
  /^<local-command-stdout>/,
  /^<command-name>/,
  /^<command-message>/,
  /^<system-reminder(?=[\s/>])/,
  /^<bash-(stdout|stderr|input)>/,
  // `<<...>>` sentinels the runtime re-submits through the user slot and
  // resolves at fire time (e.g. <<autonomous-loop-dynamic>> from /loop wakeups)
  /^<<[\w-]+>>$/,
];

// Reminder blocks the harness prepends to a typed prompt (worktree notice,
// background-task status); the user's text follows them.
const LEADING_REMINDERS = /^(?:\s*<system-reminder(?=[\s>])[^>]*>[\s\S]*?<\/system-reminder>)+\s*/;

// Claude project envelopes that carry a turn in the user slot: `<wake …>` (holding
// `<message>`s, notes, channel events), `<relay …>` / `<coordinator-relay …>` from
// another Claude session, and `<project_claude_message …>`. A `<message>` with
// from="human" is the user's. With none, a `<relay>` is what another Claude session
// wrote (saved, labeled as an agent's: see agent-labels.ts); anything else is bookkeeping.
const ENVELOPE = /^<(wake|relay|coordinator-relay|project_claude_message)(?=[\s/>])/;
const HUMAN_MESSAGE = /<message(?=[\s>])([^>]*)>([\s\S]*?)<\/message>/g;
const RELAY = /<relay(?=[\s>])([^>]*)>([\s\S]*?)<\/relay>/;
const COORDINATOR_RELAY = /<coordinator-relay(?=[\s>])([^>]*)>([\s\S]*?)<\/coordinator-relay>/;
const NOTE = /<note(?=[\s>])[^>]*>([\s\S]*?)<\/note>/g;
// The user's own messages a relay quotes: theirs, not the sending agent's.
const CITED = /<cited(?=[\s>])[^>]*>[\s\S]*?<\/cited>/g;

/** Whether the prompt is a Claude project envelope (see ENVELOPE). */
export function isEnvelope(prompt: string): boolean {
  return ENVELOPE.test(prompt.replace(LEADING_REMINDERS, "").trim());
}

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => safeCodePoint(Number(n)) ?? m)
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => safeCodePoint(parseInt(n, 16)) ?? m)
    .replace(/&amp;/g, "&");
}

function safeCodePoint(n: number): string | undefined {
  try {
    return String.fromCodePoint(n);
  } catch {
    return undefined;
  }
}

/** The human's text in an envelope, joined by blank lines; "" when it has none. */
function humanText(envelope: string): string {
  const said: string[] = [];
  for (const [, attrs, body] of envelope.matchAll(HUMAN_MESSAGE)) {
    if (/\bfrom="human"/.test(attrs)) said.push(unescapeXml(body.trim()));
  }
  return said.filter(Boolean).join("\n\n");
}

/** A relay body without `<cited>` messages or tags, stripped until stable. */
function withoutMarkup(body: string): string {
  let text = body;
  for (let before = ""; before !== text; ) {
    before = text;
    text = text.replace(CITED, "").replace(/<[^<>]*>/g, "");
  }
  return text;
}

/** A relay's attributes and the text the sending agent wrote (its `<note>`s, else its body). */
export interface Relay {
  from?: string;
  session?: string;
  reason?: string;
  text: string;
}

/** The relay in an envelope with no human message, if any. */
export function agentRelay(prompt: string): Relay | undefined {
  const stripped = prompt.replace(LEADING_REMINDERS, "");
  if (!ENVELOPE.test(stripped.trim()) || humanText(stripped)) return undefined;
  const match = RELAY.exec(stripped) ?? COORDINATOR_RELAY.exec(stripped);
  if (!match) return undefined;
  const [, attrs, body] = match;
  const attr = (name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs)?.[1] || undefined;
  const notes = [...body.matchAll(NOTE)].map(([, note]) => note);
  const written = notes.length ? notes.join("\n\n") : withoutMarkup(body);
  const text = unescapeXml(written.split("\n").map((l) => l.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim());
  if (!text) return undefined;
  return { from: attr("from"), session: attr("session"), reason: attr("reason"), text };
}

/**
 * The text to save in the user's slot: leading reminders removed, and a Claude
 * project envelope unwrapped to the human's messages or, with none, to the text
 * of the relay another session sent ("" when it holds neither).
 */
export function stripLeadingReminders(prompt: string): string {
  const stripped = prompt.replace(LEADING_REMINDERS, "");
  if (!ENVELOPE.test(stripped.trim())) return stripped;
  return humanText(stripped) || agentRelay(stripped)?.text || "";
}

// A typed slash command or skill invocation, recorded as
// `<command-message>…</command-message> <command-name>/…</command-name>` (either tag first).
const SLASH_COMMAND_ENVELOPE = /^<command-(name|message)>/;

export function isHarnessInjected(prompt: string): boolean {
  const trimmed = stripLeadingReminders(prompt).trim();
  return !trimmed || HARNESS_INJECTED_PATTERNS.some((p) => p.test(trimmed));
}

// A slash command or skill invocation ("/compact", "/honcho:config", "/loop 5m
// /foo"). A prompt that opens with an absolute path is not one, including a
// single-component path such as "/tmp is missing": Claude Code sends that to
// the model as text, so a name that exists at the filesystem root is a path.
const SLASH_COMMAND = /^\/([\w:-]+)(?:\s|$)/;

// Injected turns that start a turn of their own (an agent message behind Claude
// Code's preamble, a scheduled task firing). Stop ends the previous segment at them
// even when the transcript entry carries no system provenance, so the previous
// turn's replies aren't collected again.
const INJECTED_TURN_STARTS = [
  /^Another Claude session sent a message[^\n:]*:\s*<(?:agent|cross-session)-message(?=[\s/>])/,
  /^<scheduled-task(?=[\s/>])/,
];

export function isInjectedTurnStart(prompt: string): boolean {
  const trimmed = stripLeadingReminders(prompt).trim();
  return INJECTED_TURN_STARTS.some((p) => p.test(trimmed));
}

export function isSlashCommand(prompt: string): boolean {
  const trimmed = stripLeadingReminders(prompt).trim();
  // Stop sees transcript envelopes; UserPromptSubmit may see the raw command.
  if (SLASH_COMMAND_ENVELOPE.test(trimmed)) return true;
  const name = SLASH_COMMAND.exec(trimmed)?.[1];
  if (!name) return false;
  return name.includes(":") || !existsSync(`/${name}`);
}
