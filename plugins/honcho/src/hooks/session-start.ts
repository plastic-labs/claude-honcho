import type { Honcho } from "@honcho-ai/sdk";
import { initHook, loadConfig, getSessionName, getChatSessionName, getCachedStdin, readStdinText, getAuthNotice, getLocalConfigNotice, getLocalCredentialNotice, isOutlineEnabled, migrateConfig, type HonchoCLAUDEConfig } from "../config.js";
import { joinedSession, recordLiveSession } from "../skills/backfill.js";
import { createHonchoClient, openSession } from "../honcho-client.js";
import { renderSessionStart } from "../injection.js";
import { resetMessageCount } from "../cache.js";
import { Spinner } from "../spinner.js";
import { markSessionStarted, setSessionLink } from "../state.js";
import { honchoSessionUrl } from "../styles.js";
import { getSessionScopes } from "../git.js";
import { exportSessionForChildren } from "../agent-labels.js";
import { logHook, logApiCall, logFlow, logAsync, setLogContext } from "../log.js";
import { clearVerboseLog, visComposedInjection } from "../visual.js";


interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  source?: string;
  workspace_roots?: string[];
}

// This hook runs synchronously, so these fetches block startup. Bound them
// well under the 30s hook ceiling so a slow server degrades to an empty
// injection instead of a hung session start.
const CARD_FETCH_TIMEOUT_MS = 10000;

// Shorter than the card's: a session can start without the outline.
const OUTLINE_FETCH_TIMEOUT_MS = 3000;

/** Resolve a promise with its value, or null if `ms` elapses or it rejects. */
function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    p.catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

/**
 * The workspace outline as text, or null when it is turned off, unavailable or
 * late. A server from before outlines answers 404, which is also null.
 */
async function fetchOutline(honcho: Honcho, workspace: string): Promise<string | null> {
  if (!isOutlineEnabled()) return null;
  const start = Date.now();
  const outline = await raceTimeout(
    honcho.http.get<{ content: string }>(`/v3/workspaces/${encodeURIComponent(workspace)}/outline`),
    OUTLINE_FETCH_TIMEOUT_MS,
  );
  logAsync("outline-fetch", `workspace outline ${outline ? "ok" : "unavailable"} in ${Date.now() - start}ms`);
  return outline?.content ?? null;
}

/**
 * Get or create this chat's session (joining `scopes`, when given) and add both
 * peers, and record the chat as saved live so /honcho import leaves it alone.
 * `chatName` is the chat's own session name; it differs from `sessionName` when
 * a session strategy or a repo-local config puts several chats into one session.
 * `mayHoldMessages`: the session can already exist with messages (chats share
 * it, or this chat used it before), so only the scopes it is missing are sent.
 */
async function joinSession(
  honcho: Honcho, config: HonchoCLAUDEConfig, sessionName: string, scopes?: string[],
  chatName: string = sessionName, mayHoldMessages: boolean = chatName !== sessionName,
) {
  const [session, userPeer, aiPeer] = await Promise.all([
    scopes ? openSession(honcho, sessionName, scopes, mayHoldMessages) : honcho.session(sessionName),
    honcho.peer(config.peerName),
    honcho.peer(config.aiPeer),
  ]);
  // Observation uses Honcho's defaults: both peers observe themselves only.
  await session.addPeers([userPeer, aiPeer]);
  recordLiveSession(config.workspace, chatName, sessionName);
  return { session, userPeer };
}

export async function handleSessionStart(): Promise<void> {
  let hookInput: HookInput = {};
  try {
    const input = getCachedStdin() ?? await readStdinText();
    if (input.trim()) {
      hookInput = JSON.parse(input);
    }
  } catch {
    // No input or invalid JSON
  }

  // Every command this session's agent runs learns the session's id, so a
  // `claude -p` worker it starts labels its prompts as this agent's (agent-labels.ts).
  exportSessionForChildren(hookInput.session_id);

  const migrated = await migrateConfig();
  const config = loadConfig();
  if (!config) {
    const notice = getLocalCredentialNotice();
    console.log(JSON.stringify({ systemMessage: notice ? `[honcho] ${notice}` : "[honcho] Not configured. Run /honcho setup to connect Honcho memory." }));
    process.exit(0);
  }
  if (config.invalid) {
    logHook("session-start", config.invalid);
    console.log(JSON.stringify({ systemMessage: [migrated, config.invalid].filter(Boolean).join("\n") }));
    process.exit(0);
  }

  const cwd = hookInput.workspace_roots?.[0] || hookInput.cwd || process.cwd();
  const claudeInstanceId = hookInput.session_id;

  // Set log context early so all logs include cwd/session
  const sessionName = getSessionName(claudeInstanceId);
  const chatName = getChatSessionName(claudeInstanceId);
  setLogContext(cwd, sessionName ?? undefined);
  if (!sessionName || !chatName) {
    logHook("session-start", "No Claude Code session id; skipping");
    process.exit(0);
  }

  // A resumed conversation already carries its session-start injection; only
  // the local session bookkeeping is refreshed. A chat no session start of this
  // version recorded (it predates the upgrade, or its start failed) has no
  // Honcho session yet, so that is created with its scopes. So is the session
  // of a chat that now writes to another one than it joined: a session strategy
  // or pin changed, or the chat moved to another repository.
  const source = hookInput.source ?? "startup";
  // SessionEnd saves only what this run's hooks were cut off from (see session-end.ts).
  if (claudeInstanceId) markSessionStarted(claudeInstanceId, source === "compact");
  if (source === "resume") {
    setSessionLink(honchoSessionUrl(config, sessionName), sessionName, claudeInstanceId);
    const joined = joinedSession(config.workspace, chatName);
    if (joined !== sessionName) {
      try {
        // A chat recorded before can be returning to a session it already wrote to.
        await joinSession(await createHonchoClient(config), config, sessionName, getSessionScopes(cwd), chatName, joined !== undefined || chatName !== sessionName);
      } catch (error) {
        logHook("session-start", `Could not set up the resumed session: ${error}`, { error: String(error) });
      }
    }
    logHook("session-start", "Resumed conversation; skipping injection");
    process.exit(0);
  }

  // Compaction continues the same conversation: keep the verbose log and the
  // first-prompt counter. Startup and clear begin a new one.
  if (source !== "compact") {
    clearVerboseLog();
    resetMessageCount();
  }

  // Start loading animation with session name visible in the spinner message
  const spinner = new Spinner({ style: "neural" });
  spinner.start(`${sessionName} · loading memory`);
  setSessionLink(honchoSessionUrl(config, sessionName), sessionName, claudeInstanceId);

  try {
    logHook("session-start", `Starting session in ${cwd}`);
    logFlow("init", `workspace: ${config.workspace}, peers: ${config.peerName}/${config.aiPeer}`);

    // New SDK: workspace is provided at construction time
    const honcho = await createHonchoClient(config);

    // Requested now and awaited with the card, so it runs alongside the calls below.
    const outlineReady = fetchOutline(honcho, config.workspace);

    // Step 1-3: Get session and peers using new fluent API (lazily created)
    spinner.update(`${sessionName} · loading session`);

    const startTime = Date.now();
    // New SDK: session() and peer() are async and create lazily
    // Scopes are attached when the chat starts, while the session is empty;
    // re-attaching after compaction would queue a backfill of its messages.
    const scopes = getSessionScopes(cwd);
    const { userPeer } = await joinSession(honcho, config, sessionName, source === "compact" ? undefined : scopes, chatName);
    logApiCall("honcho.session/peer", "GET", `session + 2 peers`, Date.now() - startTime, true);

    // Step 5: Fetch the peer card. No context() call: the rest of memory is
    // recalled on demand through the chat tool.
    spinner.update(`${sessionName} · fetching peer card`);

    const fetchStart = Date.now();
    const peerCard = await raceTimeout(userPeer.getCard().then((c) => c ?? []), CARD_FETCH_TIMEOUT_MS);
    logAsync("card-fetch", `userPeer.getCard() ${peerCard ? `ok (${peerCard.length} items)` : "unavailable"} in ${Date.now() - fetchStart}ms`);

    const rendered = renderSessionStart({ peerCard, scopes, outline: await outlineReady });

    // Stop the spinner before any stdout write — a live spinner would corrupt
    // the hook's JSON and leave UI artifacts.
    spinner.stop();

    const authNotice = [migrated, getAuthNotice(config), getLocalConfigNotice(config)].filter(Boolean).join("\n");
    const systemMessage = [authNotice, visComposedInjection("session-start", rendered.labels, rendered.notes)]
      .filter(Boolean)
      .join("\n") || undefined;
    if (rendered.content) {
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: `[Honcho Memory for ${config.peerName}]: ${rendered.content}`,
        },
        systemMessage,
      }));
    } else if (rendered.notes.length || authNotice) {
      console.log(JSON.stringify({ systemMessage }));
    }

    logFlow("complete", `injected: ${rendered.labels.join(", ") || "none"}`);
    process.exit(0);
  } catch (error) {
    logHook("session-start", `Error: ${error}`, { error: String(error) });
    spinner.stop();
    const authNotice = [migrated, getAuthNotice(config), getLocalConfigNotice(config)].filter(Boolean).join("\n");
    if (authNotice) console.log(JSON.stringify({ systemMessage: authNotice }));
    process.exit(0);
  }
}

/** Entry point: reads stdin once, then runs the handler. */
export async function main(): Promise<void> {
  await initHook();
  await handleSessionStart();
}
