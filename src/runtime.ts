import { AsyncLocalStorage } from "node:async_hooks";
import { homedir, tmpdir, userInfo } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { SessionContext } from "@staix/mcp-stdio";

/** Caller keys used by vault resolution, agent memory, and Git subprocesses. */
export const MCP_ENV_KEYS = ["VMEM_HOME", "AGENTHUB_HOME", "AMEM_HOME", "HOME", "PATH", "XDG_CONFIG_HOME", "TMPDIR", "TMP", "TEMP", "USER", "LOGNAME", "LANG", "LC_ALL"] as const;
const allowedKeys = new Set<string>(MCP_ENV_KEYS);
const session = new AsyncLocalStorage<SessionContext>();

/** The transport supplies the only ambient values available to an MCP request. */
export function withMcpContext<T>(context: SessionContext, work: () => T): T {
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const key of MCP_ENV_KEYS) if (context.env[key] !== undefined) env[key] = context.env[key];
  const checked = new Proxy(Object.freeze(env), {
    get(target, key) {
      if (typeof key === "string" && !allowedKeys.has(key)) throw new Error(`MCP environment key ${key} is undeclared; add it to the manifest or remove the dependency`);
      return Reflect.get(target, key);
    },
  });
  return session.run({ ...context, env: checked }, work);
}

export function runtimeEnv(): NodeJS.ProcessEnv { return session.getStore()?.env ?? process.env; }
export function runtimeCwd(): string { return session.getStore()?.cwd ?? process.cwd(); }

export function runtimeHome(): string {
  const context = session.getStore();
  if (!context) return homedir();
  const home = context.env.HOME;
  return home && isAbsolute(home) ? home : userInfo().homedir;
}

export function inMcpSession(): boolean { return session.getStore() !== undefined; }
export function runtimePath(path: string): string { return isAbsolute(path) ? path : resolve(runtimeCwd(), path); }


export function runtimeTmp(): string {
  const context = session.getStore();
  if (!context) return tmpdir();
  const { TMPDIR, TMP, TEMP } = context.env;
  return runtimePath(TMPDIR || TMP || TEMP || "/tmp");
}
