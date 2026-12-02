import type { Handler, SessionContext } from "@staix/mcp-stdio";
import { version } from "../package.json";
import { resolveHome } from "./home.ts";
import { listenMcp, serveMcp } from "./mcp.ts";
import { specTools } from "./mcp-spec.ts";
import { createVaultMcp, vaultTools, VMEM_INSTRUCTIONS } from "./mcp-vault.ts";
import { runtimeCwd, runtimeEnv, runtimePath, withMcpContext } from "./runtime.ts";

const provider = () => createVaultMcp(resolveHome(runtimeEnv()).home, runtimeEnv());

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
      if (!server) { server = provider(); sessions.set(context, server); }
      return server.handlers[tool.name]!(args);
    }),
  ]));
  const options = { tools, handlers, name: "vmem", version, instructions: VMEM_INSTRUCTIONS };
  if (socket !== undefined) await listenMcp(options, runtimePath(socket), idleExitMs);
  else await serveMcp(options);
}
