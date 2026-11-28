import type { Readable, Writable } from "node:stream";
import { serve, ResultTooLarge, type ServeOptions, type Tool, type Handler } from "@staix/mcp-stdio";

/** vmem's MCP server: its tool table, handlers and options over the @staix/mcp-stdio core. */
export { argumentError, validArguments } from "@staix/mcp-stdio";
export const FRAME_BYTES = 65_536, RESULT_BYTES = 262_144;
/** Tools whose complete request is bounded to 48 KiB as the raw frame the client sent, escapes included. */
export const TOOL_FRAME_BYTES = 48 * 1024;
const narrowedFrame = (name: string) => name.startsWith("vmem_proposal_") || ["vmem_assert", "vmem_assertions", "vmem_assertions_purge", "vmem_assertions_exposure"].includes(name);
/** vmem tools always carry boolean annotation hints. */
export type McpTool = Tool & { annotations: Record<string, boolean> };
export type McpHandler = Handler;
export interface McpServerOptions { tools: readonly McpTool[]; handlers: Record<string, McpHandler>; input?: Readable; output?: Writable; name?: string; version?: string; instructions?: string; onEmitted?: ServeOptions["onEmitted"] }

/** A vmem-authored refusal thrown by a handler on purpose: its message names the cause and the next step. */
export class McpRefusal extends Error {
  constructor(message: string, readonly code?: string) { super(message); this.name = "McpRefusal"; }
}

/** Oversized results and deliberate refusals keep vmem's structured refusal; any other thrown failure stays opaque. */
export const mcpFailureText = (error: unknown): string | undefined => error instanceof ResultTooLarge
  ? JSON.stringify({ refused: true, issues: [{ code: "LIMIT", severity: "error", message: "result exceeds 256 KiB; narrow the request" }] })
  : error instanceof McpRefusal
    ? JSON.stringify({ refused: true, issues: [{ code: "ERROR", severity: "error", message: error.message.slice(0, 500) }] })
    : undefined;

/** The options vmem passes to `serve`, without streams. */
export function mcpServeOptions(options: McpServerOptions): Omit<ServeOptions, "input" | "output" | "close"> {
  return {
    name: options.name ?? "vmem", version: options.version ?? "unreleased", tools: options.tools, handlers: options.handlers,
    ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
    ...(options.onEmitted ? { onEmitted: options.onEmitted } : {}),
    failureText: mcpFailureText,
    limits: { frameBytes: FRAME_BYTES, resultBytes: RESULT_BYTES, toolFrameBytes: name => narrowedFrame(name) ? TOOL_FRAME_BYTES : undefined },
  };
}

/** Serve until input ends. stdout carries protocol messages only; nothing else is written to `output`. */
export async function serveMcp(options: McpServerOptions): Promise<void> {
  await serve({ ...mcpServeOptions(options), ...(options.input ? { input: options.input } : {}), ...(options.output ? { output: options.output } : {}) });
}
