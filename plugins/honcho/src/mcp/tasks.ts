// MCP Tasks (io.modelcontextprotocol/tasks, protocol revision 2026-07-28) for
// slow tool calls. When a client declares the extension on a tools/call for one
// of `taskTools`, the call returns a task handle at once and runs in the
// background; the client polls tasks/get for the result. Every other call, and
// every call from a client that did not declare the extension, is answered
// synchronously as before.
//
// Tasks live in memory. The server is a stdio child of the harness, so a task
// cannot outlive the process that would answer tasks/get for it anyway.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CLIENT_CAPABILITIES_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type JSONRPCRequest,
  type ServerContext,
  type ServerExtension,
} from "@modelcontextprotocol/server";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

type TaskStatus = "working" | "completed" | "failed" | "cancelled";

interface TaskRecord {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs: number;
  result?: CallToolResult;
  error?: { code: number; message: string };
  expiry?: ReturnType<typeof setTimeout>;
}

export interface TasksOptions {
  /** Tool names that run as a task when the client supports it. */
  taskTools: ReadonlySet<string>;
  /** Runs a tool call. Shared with the synchronous path. */
  runTool: (name: string, args: Record<string, unknown> | undefined) => Promise<CallToolResult>;
  /** How long a finished task stays readable. */
  ttlMs?: number;
  pollIntervalMs?: number;
  /** Called with each status change; for logging. */
  onStatus?: (taskId: string, status: TaskStatus) => void;
}

/** True when this request's per-request client capabilities include the tasks extension. */
export function clientDeclaresTasks(request: JSONRPCRequest, ctx: ServerContext): boolean {
  const fromEnvelope = (ctx.mcpReq.envelope as Record<string, any> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];
  const fromMeta = (request.params as any)?._meta?.[CLIENT_CAPABILITIES_META_KEY];
  const caps = fromEnvelope ?? fromMeta;
  return Boolean(caps?.extensions && TASKS_EXTENSION_ID in caps.extensions);
}

function missingCapability(): ProtocolError {
  return new ProtocolError(
    ProtocolErrorCode.MissingRequiredClientCapability,
    `This request requires the ${TASKS_EXTENSION_ID} extension`,
    { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
  );
}

function view(task: TaskRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {
    taskId: task.taskId,
    status: task.status,
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
    ttlMs: task.ttlMs,
    pollIntervalMs: task.pollIntervalMs,
  };
  if (task.statusMessage) out.statusMessage = task.statusMessage;
  if (task.status === "completed" && task.result) out.result = task.result;
  if (task.status === "failed" && task.error) out.error = task.error;
  return out;
}

export function createTasksExtension(opts: TasksOptions): ServerExtension & { tasks: Map<string, TaskRecord> } {
  const tasks = new Map<string, TaskRecord>();
  const ttlMs = opts.ttlMs ?? 60 * 60 * 1000;
  const pollIntervalMs = opts.pollIntervalMs ?? 2000;

  const settle = (task: TaskRecord, patch: Partial<TaskRecord>) => {
    if (task.status !== "working") return; // terminal states never change
    Object.assign(task, patch, { lastUpdatedAt: new Date().toISOString() });
    opts.onStatus?.(task.taskId, task.status);
    // A finished task stays readable for ttlMs, then is forgotten.
    task.expiry = setTimeout(() => tasks.delete(task.taskId), task.ttlMs);
    task.expiry.unref?.();
  };

  const lookup = (taskId: string, request: JSONRPCRequest, ctx: ServerContext): TaskRecord => {
    if (!clientDeclaresTasks(request, ctx)) throw missingCapability();
    const task = tasks.get(taskId);
    if (!task) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown or expired taskId: ${taskId}`);
    return task;
  };

  const taskIdParams = z.object({ taskId: z.string() }).passthrough();

  return {
    id: TASKS_EXTENSION_ID,
    tasks,
    setup(ext) {
      ext.use("tools/call", async (request, ctx, next) => {
        const params = request.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
        const name = params?.name;
        if (!name || !opts.taskTools.has(name) || !clientDeclaresTasks(request, ctx)) {
          return next(request, ctx);
        }

        const now = new Date().toISOString();
        const task: TaskRecord = {
          taskId: randomUUID(),
          status: "working",
          statusMessage: `${name} is running`,
          createdAt: now,
          lastUpdatedAt: now,
          ttlMs,
          pollIntervalMs,
        };
        // Stored before the handle is returned, so tasks/get works at once.
        tasks.set(task.taskId, task);
        opts.onStatus?.(task.taskId, task.status);

        opts.runTool(name, params?.arguments).then(
          (result) => settle(task, { status: "completed", statusMessage: undefined, result }),
          (err) => settle(task, {
            status: "failed",
            statusMessage: err instanceof Error ? err.message : String(err),
            error: { code: ProtocolErrorCode.InternalError, message: err instanceof Error ? err.message : String(err) },
          }),
        );

        return { resultType: "task", ...view(task) } as any;
      });

      // Requests carry their task id in `params`; the request object passed to
      // these handlers is rebuilt here for the capability check.
      ext.setRequestHandler("tasks/get", { params: taskIdParams }, (params, ctx) => {
        const task = lookup(params.taskId, { params } as any, ctx);
        return view(task) as any;
      });

      ext.setRequestHandler("tasks/cancel", { params: taskIdParams }, (params, ctx) => {
        const task = lookup(params.taskId, { params } as any, ctx);
        settle(task, { status: "cancelled", statusMessage: "Cancelled by the client" });
        return {} as any;
      });

      // No task here ever asks for input, so there is never an outstanding
      // request to answer; responses for unknown keys are ignored by spec.
      ext.setRequestHandler("tasks/update", { params: taskIdParams }, (params, ctx) => {
        lookup(params.taskId, { params } as any, ctx);
        return {} as any;
      });
    },
  };
}
