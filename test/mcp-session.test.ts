import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { version } from "../package.json";
import { addVault } from "../src/registry.ts";
import { MCP_ENV_KEYS, runtimeCwd, runtimeEnv, withMcpContext } from "../src/runtime.ts";

const root = resolve(import.meta.dir, "..");

test("only the runtime boundary can read process env or cwd, and scoped env keys are declared", () => {
  const visit = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = join(dir, entry.name);
    return entry.isDirectory() ? visit(file) : /\.[jt]s$/.test(entry.name) ? [file] : [];
  });
  const rawAmbient = /\bprocess\s*(?:\.\s*(?:env|cwd|chdir)\b|\[\s*["'](?:env|cwd|chdir)["']\s*\])/g;
  const offenders = [...visit(join(root, "src")), ...visit(join(root, "bin"))].flatMap(file => {
    if (file === join(root, "src/runtime.ts")) return [];
    return readFileSync(file, "utf8").match(rawAmbient)?.map(match => `${file}: ${match}`) ?? [];
  });
  expect(offenders).toEqual([]);
  withMcpContext({ sessionId: "audit", cwd: "/caller", env: { VMEM_HOME: "/fixture", UNUSED_PROBE: "private" } }, () => {
    expect(runtimeCwd()).toBe("/caller");
    expect(runtimeEnv().VMEM_HOME).toBe("/fixture");
    expect(Object.keys(runtimeEnv())).toEqual(["VMEM_HOME"]);
    expect(() => runtimeEnv().UNUSED_PROBE).toThrow("undeclared");
  });
  const result = Bun.spawnSync([process.execPath, "bin/vmem.js", "manifest", "--json"], { cwd: root });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).mcp).toMatchObject({ shared: true, env: [...MCP_ENV_KEYS] });
});

const frame = (item: unknown) => JSON.stringify(item) + "\n";
const call = (id: number, name: string, args: object) => frame({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
async function socketSession(path: string, cwd: string, env: Record<string, string>, vocab: string, otherVocab: string) {
  const socket = createConnection(path);
  const deadline = setTimeout(() => socket.destroy(new Error("socket session did not finish")), 10_000);
  try {
    socket.end(frame({ v: 1, tool: "vmem", version, cwd, env, pid: process.pid })
      + frame({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } })
      + frame({ jsonrpc: "2.0", method: "notifications/initialized" })
      + call(2, "vmem_read", { path: "identity" })
      + call(3, "vmem_skills_mine", { vocab })
      + call(4, "vmem_skills_mine", { vocab: otherVocab })
      + call(5, "vmem_read", { vault: "unknown", path: "identity" }));
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk);
    return new Map(Buffer.concat(chunks).toString().trimEnd().split("\n").map(line => {
      const message = JSON.parse(line);
      return [message.id, message];
    }));
  } finally { clearTimeout(deadline); socket.destroy(); }
}
const payload = (message: { result: { content: { text: string }[] } }) => JSON.parse(message.result.content[0]!.text);

test("one Unix socket backend keeps caller directories and vault homes separate and exits idle", async () => {
  const temp = realpathSync(mkdtempSync("/tmp/vmem-socket-"));
  const path = join(temp, "mcp.sock");
  const common = { HOME: temp, AMEM_HOME: join(temp, "empty-amem") };
  const make = (id: string) => {
    const cwd = join(temp, id), vocab = `vocab-${id}`, home = join(cwd, "home"), vault = join(cwd, "vault");
    mkdirSync(join(vault, "notes"), { recursive: true });
    mkdirSync(join(cwd, vocab));
    writeFileSync(join(vault, "notes/identity.md"), `# ${id} fixture\n`);
    writeFileSync(join(cwd, vocab, "actions.yaml"), "actions: []\n");
    writeFileSync(join(cwd, vocab, "objects.yaml"), "objects: []\n");
    addVault(home, { id: "fixture", path: vault, kind: "personal", write: "mcp" });
    return { id, cwd, vocab, env: { ...common, VMEM_HOME: home } };
  };
  const a = make("alpha"), b = make("beta");
  const child = Bun.spawn([process.execPath, join(root, "bin/vmem.js"), "mcp", "--listen", path, "--idle-exit-ms", "2000"], {
    cwd: temp, env: { ...process.env, VMEM_HOME: "invalid-backend-home" }, stdout: "pipe", stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  const timer = setTimeout(() => child.kill(), 20_000);
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(path) && child.exitCode === null && Date.now() < deadline) await Bun.sleep(20);
    if (!existsSync(path) && child.exitCode !== null) throw new Error(await stderr);
    expect(existsSync(path)).toBe(true);
    const answers = await Promise.all([socketSession(path, a.cwd, a.env, a.vocab, b.vocab), socketSession(path, b.cwd, b.env, b.vocab, a.vocab)]);
    for (const [caller, messages] of [[a, answers[0]], [b, answers[1]]] as const) {
      expect(messages.get(1)?.result?.serverInfo).toEqual({ name: "vmem", version });
      expect(payload(messages.get(2))).toMatchObject({ body: expect.stringContaining(`# ${caller.id} fixture`) });
      expect(payload(messages.get(3))).toMatchObject({ vault: "fixture" });
      expect(payload(messages.get(5))).toMatchObject({ refused: true, issues: [{ code: "V04", message: expect.stringContaining("list registered vaults with vmem status") }] });
      expect(payload(messages.get(4))).toMatchObject({ refused: true, issues: [{ message: expect.stringContaining("--vocab has no actions.yaml") }] });
    }
    const invalid = await socketSession(path, a.cwd, { ...a.env, VMEM_HOME: "relative-vmem" }, a.vocab, b.vocab);
    expect(payload(invalid.get(2))).toMatchObject({ refused: true, issues: [{ code: "V01", message: expect.stringContaining("VMEM_HOME must be an absolute directory path") }] });
    const relativeHubs = await Promise.all([a, b].map(caller =>
      socketSession(path, caller.cwd, { HOME: common.HOME, VMEM_HOME: caller.env.VMEM_HOME, AGENTHUB_HOME: "relative-hub" }, caller.vocab, caller.vocab)));
    for (const messages of relativeHubs) {
      expect(payload(messages.get(3))).toMatchObject({ refused: true, issues: [{ code: "V01", message: expect.stringContaining("AGENTHUB_HOME must be an absolute directory path") }] });
    }
    const invalidRegistry = join(temp, "invalid-registry");
    mkdirSync(invalidRegistry);
    writeFileSync(join(invalidRegistry, "vmem.config.json"), "{");
    const bad = await socketSession(path, a.cwd, { ...a.env, VMEM_HOME: invalidRegistry }, a.vocab, b.vocab);
    expect(payload(bad.get(2))).toMatchObject({ refused: true, issues: [{ code: "REFUSED", message: expect.stringContaining("check the session home and registry permissions and format") }] });
    expect(await child.exited).toBe(0);
    expect(await stderr).toBe("");
    expect(await new Response(child.stdout).text()).toBe("");
    expect(existsSync(path)).toBe(false);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
    await child.exited;
    rmSync(temp, { recursive: true, force: true });
  }
}, 30_000);
