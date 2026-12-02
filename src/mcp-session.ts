import type { Handler, SessionContext } from "@staix/mcp-stdio";
import { isAbsolute } from "node:path";
import { version } from "../package.json";
import { resolveHome } from "./home.ts";
import { listenMcp, serveMcp } from "./mcp.ts";
import { specTools } from "./mcp-spec.ts";
import { createVaultMcp, vaultTools, VMEM_INSTRUCTIONS } from "./mcp-vault.ts";
import { runtimeCwd, runtimeEnv, runtimePath, withMcpContext } from "./runtime.ts";

const provider = () => createVaultMcp(resolveHome(runtimeEnv()).home, runtimeEnv());
const refused = (code: string, message: string) => ({ refused: true, issues: [{ code, severity: "error", message }] });

function socketHomeRefusal(env: NodeJS.ProcessEnv) {
  for (const key of ["VMEM_HOME", "AGENTHUB_HOME"] as const) {
    const value = env[key]?.trim();
    if (value && (!isAbsolute(value) || value.includes("\0"))) {
      return refused("V01", `${key} must be an absolute directory path; set it to an absolute path or unset it and reconnect`);
    }
  }
}

/** Socket schemas use generic IDs. The session provider validates its own registered vaults and specs. */
export async function runMcpTransport(socket?: string, idleExitMs?: number): Promise<void> {
  // Eagerly load the same handler dependencies before serving either transport.
  const [seam] = await Promise.all([import("./amem/seam.ts"), import("./promote.ts"), import("./org-promote.ts"), import("./skills-mine.ts")]);
  await seam.preloadAmem();
  // Stdio retains the startup vault and spec enums for existing clients.
  const startup = socket !== undefined ? undefined : withMcpContext({ sessionId: "startup", cwd: runtimeCwd(), env: runtimeEnv() }, provider);
  const tools = startup?.tools ?? [...vaultTools([]), ...specTools()];
  const sessions = new WeakMap<SessionContext, ReturnType<typeof provider>>();
  const handlers: Record<string, Handler> = Object.fromEntries(tools.map(tool => [
    tool.name,
    (args: Record<string, unknown>, context: SessionContext) => withMcpContext(context, () => {
      let server = startup ?? sessions.get(context);
      if (!server) {
        const invalidHome = socketHomeRefusal(runtimeEnv());
        if (invalidHome) return invalidHome;
        try { server = provider(); }
        catch { return refused("REFUSED", "vault registry is unavailable or invalid; check the session home and registry permissions and format, then reconnect"); }
        sessions.set(context, server);
      }
      return server.handlers[tool.name]!(args);
    }),
  ]));
  const options = { tools, handlers, name: "vmem", version, instructions: VMEM_INSTRUCTIONS };
  if (socket !== undefined) await listenMcp(options, runtimePath(socket), idleExitMs);
  else await serveMcp(options);
}
