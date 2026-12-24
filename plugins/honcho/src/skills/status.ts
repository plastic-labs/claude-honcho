/**
 * Runner script for the status skill.
 * Minimal: connection, queue, conclusions.
 */
import type { Page, Conclusion } from "@honcho-ai/sdk";
import type { QueueStatus } from "@honcho-ai/sdk";
import { loadConfig, getEndpointInfo, getSessionName, describeAuth, getAuthNotice, getDetectedHost, getLocalCredentialNotice, getLocalOverrides, isHonchoEnabled, isMessageSavingEnabled } from "../config.js";
import { getLocalContext, setLocalConfigContext } from "../local-config.js";
import { createHonchoClient } from "../honcho-client.js";
import { getPauseReason } from "../state.js";
import * as s from "../styles.js";

export async function status(): Promise<void> {
  // Runs in the session's working directory: its repo-local config applies.
  setLocalConfigContext(process.cwd(), getDetectedHost());
  console.log("");
  console.log(s.header("honcho status"));
  console.log("");

  const config = loadConfig();
  if (!config) {
    const notice = getLocalCredentialNotice();
    console.log(s.warn(notice ? "No credential for this project's server" : "Not configured"));
    console.log(s.dim(notice ?? "Run /honcho setup to sign in, or set the HONCHO_API_KEY environment variable"));
    return;
  }

  const endpointInfo = getEndpointInfo(config);
  if (config.invalid) {
    console.log(`  ${s.label("Connection")}:  ${s.error("not connected")}`);
    console.log(`  ${s.warn(config.invalid)}`);
    console.log("");
    return;
  }

  try {
    const honcho = await createHonchoClient(config);
    const pingStart = Date.now();

    const [queueResult, conclusionsResult] = await Promise.allSettled([
      honcho.queueStatus(),
      honcho.peer(config.peerName).then((peer) => peer.conclusions.list()),
    ]);

    const latency = Date.now() - pingStart;

    // If both API calls failed, treat as a connection failure
    if (queueResult.status === "rejected" && conclusionsResult.status === "rejected") {
      throw queueResult.reason;
    }

    console.log(`  ${s.label("Connection")}:  ${s.success("connected")} ${s.dim(`(${latency}ms)`)}`);
    console.log(`  ${s.label("Workspace")}:   ${config.workspace} ${s.dim(`@ ${endpointInfo.url}`)}`);
    console.log(`  ${s.label("Session")}:     ${getSessionName() ?? "unknown"}`);
    console.log(`  ${s.label("Peers")}:       ${config.peerName} / ${config.aiPeer}`);
    console.log(`  ${s.label("Auth")}:        ${describeAuth(config)}`);
    const local = getLocalContext();
    if (local) {
      const fields = getLocalOverrides();
      const off = !isHonchoEnabled() ? "plugin off here" : !isMessageSavingEnabled() ? "messages not saved" : "";
      const notes = [fields.length ? `sets ${fields.join(", ")}` : "", off].filter(Boolean).join("; ");
      console.log(`  ${s.label("Repo config")}: ${local.path}${notes ? s.dim(`  (${notes})`) : ""}`);
    }
    const authNotice = getAuthNotice(config);
    if (authNotice) console.log(`  ${s.warn(authNotice)}`);
    const paused = getPauseReason(process.env.CLAUDE_CODE_SESSION_ID ?? "");
    if (paused) console.log(`  ${s.warn(`Memory is paused and this chat isn't being saved. ${paused}`)}`);

    // Observation queue — messages being processed into conclusions
    if (queueResult.status === "fulfilled") {
      const q: QueueStatus = queueResult.value;
      const total = q.totalWorkUnits ?? 0;
      const completed = q.completedWorkUnits ?? 0;
      const inProgress = q.inProgressWorkUnits ?? 0;
      const sessionCount = q.sessions ? Object.keys(q.sessions).length : 0;
      if (total > 0) {
        const pct = Math.round((completed / total) * 100);
        let detail = `${completed}/${total} messages observed (${pct}%)`;
        if (inProgress > 0) detail += `, ${inProgress} active`;
        if (sessionCount > 0) detail += ` across ${sessionCount} sessions`;
        console.log(`  ${s.label("Observing")}:   ${detail}`);
      } else {
        console.log(`  ${s.label("Observing")}:   ${s.dim("idle")}`);
      }
    }

    // Conclusions
    if (conclusionsResult.status === "fulfilled") {
      const page: Page<Conclusion> = conclusionsResult.value;
      const total = page.total ?? page.items?.length ?? "?";
      console.log(`  ${s.label("Conclusions")}: ${total} ${s.dim(`(${config.peerName})`)}`);
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("401") || message.includes("Unauthorized")) {
      console.log(`  ${s.label("Connection")}:  ${s.error("auth failed")} ${s.dim(`${describeAuth(config)}; run /honcho setup`)}`);
    } else if (message.includes("ECONNREFUSED") || message.includes("fetch failed")) {
      console.log(`  ${s.label("Connection")}:  ${s.error("unreachable")} ${s.dim(endpointInfo.url)}`);
    } else {
      console.log(`  ${s.label("Connection")}:  ${s.error("failed")} ${s.dim(message.slice(0, 60))}`);
    }
  }

  console.log("");
}

