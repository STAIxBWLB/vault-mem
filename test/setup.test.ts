import { applyEntry, planEntry, resolveHostPaths } from "@staix/agent-hosts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { consoleManifest, defaultEntry, runSetup, SETUP_TARGETS, stableRuntime } from "../src/setup.ts";
import { completionDefinitions, completionScript, COMMANDS, help } from "../src/commands-table.ts";
import { run } from "../src/cli.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const entry = { command: "/opt/bun/bin/bun", args: ["--smol", "/opt/vmem/bin/vmem.js", "mcp"] };
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-setup-"))); roots.push(root);
  const home = join(root, "home"), state = join(root, "state"), work = join(root, "work"); mkdirSync(home); mkdirSync(work);
  const env = { HOME: home, VMEM_HOME: state };
  const files: Record<string, string> = {
    claude: join(home, ".claude.json"), codex: join(home, ".codex", "config.toml"), kimi: join(home, ".kimi-code", "mcp.json"),
    pi: join(home, ".pi", "agent", "mcp.json"), qwen: join(home, ".qwen", "settings.json"), jcode: join(home, ".jcode", "mcp.json"), agy: join(work, ".agents", "mcp_config.json"),
  };
  const setup = (target: string, mode: "dry-run" | "apply" | "undo") => runSetup(target, mode, { home: state, env, cwd: work, entry });
  return { root, home, state, work, env, files, setup };
}
const seed: Record<string, string> = {
  claude: `{\n  "theme": "dark",\n  "mcpServers": {\n    "other": { "command": "x" }\n  }\n}\n`,
  codex: `# user comment\nmodel = "gpt"\n\n[mcp_servers.other]\ncommand = "x"\n\n[profiles.fast]\nmodel = "mini"\n`,
  kimi: `{"mcpServers":{"other":{"command":"x"}}}`,
  pi: `{"mcpServers":{}}`,
  qwen: `{"hooks":{"Stop":[]},"mcpServers":{"other":{"command":"x"}}}`,
  jcode: `{"servers":{"other":{"command":"x"}}}`,
  agy: `{"mcpServers":{"other":{"command":"x"}}}`,
};
const parse = (target: string, text: string) => target === "codex" ? Bun.TOML.parse(text) as any : JSON.parse(text);
const servers = (target: string, doc: any) => target === "codex" ? doc.mcp_servers : target === "jcode" ? doc.servers : doc.mcpServers;

test("host profiles may link skills only to their real default root", () => {
  for (const [host, variable, dirname] of [["claude", "CLAUDE_CONFIG_DIR", ".claude"], ["codex", "CODEX_HOME", ".codex"], ["kimi", "KIMI_CODE_HOME", ".kimi-code"], ["qwen", "QWEN_HOME", ".qwen"]] as const) {
    const f = fixture(), profile = join(f.root, `profile-${host}`), destination = join(f.home, dirname, "skills");
    mkdirSync(profile); mkdirSync(destination, { recursive: true }); symlinkSync(host === "codex" ? relative(profile, destination) : destination, join(profile, "skills"));
    const env = { ...f.env, AGENTHUB_HOME: join(f.root, "agenthub"), [variable]: profile };
    const setup = (mode: "dry-run" | "apply" | "undo") => runSetup(host, mode, { home: f.state, env, cwd: f.work, entry });
    const dry = setup("dry-run").skills![0]!.report!;
    expect(dry.root).toBe(realpathSync(destination));
    expect(dry.actions.every(a => a.change === "install" && a.path.startsWith(destination) && a.reason?.includes("via linked root"))).toBe(true);
    const rendered = run(["setup", host], env).text;
    expect(rendered).toContain(destination); expect(rendered).toContain("via linked root");
    expect(existsSync(join(destination, "vault-connect"))).toBe(false);
    const applied = setup("apply").skills![0]!.report!;
    expect(applied.actions.every(a => a.change === "install")).toBe(true);
    const markerPath = join(destination, "vault-connect", ".vmem-skill.json"), marker = JSON.parse(readFileSync(markerPath, "utf8"));
    expect(marker.tool).toBe("vmem");
    marker.version = "0.0.0-old"; writeFileSync(markerPath, JSON.stringify(marker));
    expect(setup("dry-run").skills![0]!.report!.actions.find(a => a.name === "vault-connect")?.change).toBe("replace");
    expect(setup("apply").skills![0]!.report!.actions.find(a => a.name === "vault-connect")?.change).toBe("replace");
    writeFileSync(join(destination, "vault-connect", "SKILL.md"), "local edit");
    const undone = setup("undo").skills![0]!.report!;
    expect(undone.actions.find(a => a.name === "vault-connect")?.change).toBe("modified");
    expect(readFileSync(join(destination, "vault-connect", "SKILL.md"), "utf8")).toBe("local edit");
    expect(undone.actions.find(a => a.name === "vault-enrich")?.change).toBe("remove");
  }
});

test("foreign and default-root links are skipped, real profile directories remain supported", () => {
  const f = fixture(), profile = join(f.root, "profile"), foreign = join(f.root, "foreign"), host = join(f.home, ".qwen"), defaultRoot = join(host, "skills");
  mkdirSync(profile); mkdirSync(foreign); mkdirSync(host);
  symlinkSync(foreign, defaultRoot); symlinkSync(defaultRoot, join(profile, "skills"));
  const env = { ...f.env, AGENTHUB_HOME: join(f.root, "agenthub"), QWEN_HOME: profile };
  const setup = (e: NodeJS.ProcessEnv, mode: "dry-run" | "apply" | "undo") => runSetup("qwen", mode, { home: f.state, env: e, cwd: f.work, entry }).skills![0]!;
  const skipped = (result: ReturnType<typeof setup>, target: string) => {
    expect(result).toEqual({ target: "qwen", reason: expect.stringContaining(target) });
    expect(result.reason).toContain("skills not installed"); expect(result.reason).toContain("vmem skills export <dir>");
  };
  for (const mode of ["dry-run", "apply", "undo"] as const) {
    skipped(setup(env, mode), defaultRoot);
    skipped(setup({ ...f.env, AGENTHUB_HOME: join(f.root, "agenthub") }, mode), foreign);
  }
  expect(readdirSync(foreign)).toEqual([]);
  const otherProfile = join(f.root, "other-profile"), realDefault = join(f.home, ".codex", "skills");
  mkdirSync(otherProfile); mkdirSync(realDefault, { recursive: true }); symlinkSync(foreign, join(otherProfile, "skills"));
  for (const mode of ["dry-run", "apply", "undo"] as const) {
    const bad = runSetup("codex", mode, { home: f.state, env: { ...f.env, AGENTHUB_HOME: join(f.root, "agenthub"), CODEX_HOME: otherProfile }, cwd: f.work, entry }).skills![0]!;
    expect(bad).toEqual({ target: "codex", reason: expect.stringContaining(foreign) });
    expect(bad.reason).toContain("vmem skills export <dir>");
  }
  expect(readdirSync(foreign)).toEqual([]);
  const real = join(f.root, "real-profile"); mkdirSync(join(real, "skills"), { recursive: true });
  expect(runSetup("codex", "dry-run", { home: f.state, env: { ...f.env, AGENTHUB_HOME: join(f.root, "agenthub"), CODEX_HOME: real }, cwd: f.work, entry }).skills![0]!.report!.root).toBe(join(real, "skills"));
});

test("every host format: dry-run writes nothing, apply is idempotent and keeps unrelated entries, undo restores bytes", () => {
  for (const target of SETUP_TARGETS.filter(name => name !== "opencode" && name !== "gemini")) {
    const f = fixture(), file = f.files[target]!;
    mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, seed[target]!);
    const dry = f.setup(target, "dry-run");
    expect(dry.actions).toEqual([{ target, file, change: "add" }]);
    expect(readFileSync(file, "utf8")).toBe(seed[target]!);
    expect(existsSync(f.state)).toBe(false);
    expect(f.setup(target, "apply").applied).toBe(true);
    const applied = readFileSync(file, "utf8"), doc = parse(target, applied);
    expect(servers(target, doc).vmem, target).toEqual(entry);
    if (target !== "pi") expect(servers(target, doc).other).toEqual({ command: "x" });
    if (target === "codex") { expect(applied).toContain("[profiles.fast]\nmodel = \"mini\""); expect(doc.profiles.fast.model).toBe("mini"); }
    if (target === "claude") expect(doc.theme).toBe("dark");
    expect(f.setup(target, "apply")).toMatchObject({ applied: false, actions: [{ change: "unchanged" }] });
    expect(readFileSync(file, "utf8")).toBe(applied);
    expect(f.setup(target, "undo").actions[0]!.change).toBe("remove");
    const restored = readFileSync(file, "utf8");
    expect(servers(target, parse(target, restored))?.vmem).toBeUndefined();
    if (target === "codex") expect(restored).toBe(seed.codex!);
    else expect(parse(target, restored)).toEqual(JSON.parse(seed[target]!));
    expect(f.setup(target, "undo").actions[0]).toMatchObject({ change: "none", reason: "no setup receipt" });
  }
});

test("apply creates missing files and undo removes only what setup created", () => {
  const f = fixture();
  f.setup("jcode", "apply");
  expect(JSON.parse(readFileSync(f.files.jcode!, "utf8"))).toEqual({ servers: { vmem: entry } });
  f.setup("jcode", "undo");
  expect(existsSync(f.files.jcode!)).toBe(false);
  f.setup("codex", "apply");
  writeFileSync(f.files.codex!, readFileSync(f.files.codex!, "utf8") + "\n[tools]\nweb = true\n");
  f.setup("codex", "undo");
  expect(Bun.TOML.parse(readFileSync(f.files.codex!, "utf8"))).toEqual({ tools: { web: true } });
});

test("undo restores a prior vmem entry and never clobbers a later user edit", () => {
  const f = fixture(), file = f.files.claude!;
  const prior = { command: "/old/bun", args: ["old"] };
  writeFileSync(file, JSON.stringify({ mcpServers: { vmem: prior } }));
  expect(f.setup("claude", "dry-run").actions[0]!.change).toBe("replace");
  f.setup("claude", "apply");
  expect(f.setup("claude", "undo").actions[0]!.change).toBe("restore");
  expect(JSON.parse(readFileSync(file, "utf8")).mcpServers.vmem).toEqual(prior);
  f.setup("claude", "apply");
  const edited = { command: "/user/bun", args: ["mine"] };
  writeFileSync(file, JSON.stringify({ mcpServers: { vmem: edited } }));
  const report = f.setup("claude", "undo");
  expect(report.actions[0]).toMatchObject({ change: "refused" });
  expect(JSON.parse(readFileSync(file, "utf8")).mcpServers.vmem).toEqual(edited);
  // A TOML prior entry is restored byte for byte.
  const toml = `[mcp_servers.vmem]\ncommand = "/old" # keep\nargs = []\n`;
  mkdirSync(join(f.files.codex!, ".."), { recursive: true }); writeFileSync(f.files.codex!, toml);
  f.setup("codex", "apply"); f.setup("codex", "undo");
  expect(readFileSync(f.files.codex!, "utf8")).toBe(toml);
});

test("compiled setup starts itself and can undo without a plugin on disk", () => {
  const f = fixture(), root = join(f.root, "missing-package");
  expect(defaultEntry(undefined, true)).toEqual({ command: process.execPath, args: ["mcp"] });
  expect(defaultEntry(root, false).args).toEqual(["--smol", join(root, "bin", "vmem.js"), "mcp"]);
  for (const mode of ["dry-run", "apply"] as const) {
    const action = consoleManifest(mode, f.env, root, true);
    expect(action).toMatchObject({ change: "refused", reason: expect.stringMatching(/npm.*Suite/) });
    expect(existsSync(action.file)).toBe(false);
  }
  const undo = () => consoleManifest("undo", f.env, root, true);
  expect(undo().change).toBe("none");
  const foreign = consoleManifest("apply", f.env);
  expect(foreign.change).toBe("add");
  expect(undo().change).toBe("refused");
  expect(existsSync(foreign.file)).toBe(true);
});

test.each(["jcode", "codex", "opencode"])("compiled undo matches only the JIT installation removed from %s", host => {
  const f = fixture(), pkg = join(f.root, "release"), options = { home: f.state, env: f.env };
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(pkg, "src/ui"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@staix/vault-mem", version: "1.0.0" }));
  writeFileSync(join(pkg, "bin/vmem.js"), "");
  writeFileSync(join(pkg, "src/ui/plugin.ts"), "");
  const apply = () => runSetup(host, "apply", { ...options, root: pkg });
  const installed = apply();
  expect(installed.console?.change).toBe("add");
  const undo = () => runSetup(host, "undo", host === "opencode"
    ? { ...options, env: { ...f.env, OPENCODE_CONFIG: join(f.root, "routed.json") } } : options, true);
  expect(undo()).toMatchObject({ actions: [{ change: "remove" }], console: { change: "remove", module: installed.console!.module } });
  expect(existsSync(installed.console!.file)).toBe(false);
  const reapplied = apply();
  rmSync(reapplied.actions[0]!.file);
  expect(undo()).toMatchObject({ actions: [{ change: "none" }], console: { change: "remove" } });
  apply();
  const file = installed.console!.file;
  const foreign = { ...JSON.parse(readFileSync(file, "utf8")), module: join(f.root, "other/src/ui/plugin.ts") };
  writeFileSync(file, JSON.stringify(foreign));
  expect(undo().console?.change).toBe("refused");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(foreign);
});

test.each([false, true])("compiled undo retries a failed unlink only for the same manifest (replaced: %s)", replaced => {
  const f = fixture(), options = { home: f.state, env: f.env };
  const installed = runSetup("jcode", "apply", options);
  const file = installed.console!.file, original = readFileSync(file);
  const unlink = fs.unlinkSync;
  const blocked = spyOn(fs, "unlinkSync").mockImplementation(path => {
    if (path === file) throw Object.assign(new Error("denied"), { code: "EACCES" });
    unlink(path);
  });
  const undo = () => runSetup("jcode", "undo", options, true);
  try {
    expect(undo()).toMatchObject({ actions: [{ change: "remove" }], console: { change: "refused", reason: expect.stringContaining("retry") } });
  } finally { blocked.mockRestore(); }
  if (replaced) { fs.unlinkSync(file); writeFileSync(file, original); }
  expect(undo().console?.change).toBe(replaced ? "refused" : "remove");
  expect(existsSync(file)).toBe(replaced);
});

test("all covers user hosts, malformed and linked configs are refused without writes", () => {
  const f = fixture();
  mkdirSync(join(f.files.kimi!, ".."), { recursive: true }); writeFileSync(f.files.kimi!, "{ trailing, }");
  const report = f.setup("all", "apply");
  expect(report.actions.map(a => a.target)).toEqual(SETUP_TARGETS.filter(t => t !== "agy"));
  expect(report.actions.find(a => a.target === "kimi")).toMatchObject({ change: "refused" });
  expect(readFileSync(f.files.kimi!, "utf8")).toBe("{ trailing, }");
  expect(report.actions.filter(a => a.change === "add")).toHaveLength(7);
  expect(existsSync(f.files.agy!)).toBe(false);
  expect(report.console).toMatchObject({ change: "add" });
  expect(readdirSync(join(f.state, "setup"))).toHaveLength(7);
  expect(() => f.setup("cursor", "apply")).toThrow("unknown target");
});

test("CLI setup is non-TTY, dry-run by default, and reports partial refusal", () => {
  const f = fixture();
  const inheritedEnv = { ...process.env };
  for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "KIMI_CODE_HOME", "PI_CODING_AGENT_DIR", "QWEN_HOME", "JCODE_HOME"]) delete inheritedEnv[key];
  const result = Bun.spawnSync([process.execPath, "bin/vmem.js", "setup", "jcode", "--json"], { env: { ...inheritedEnv, ...f.env, CLAUDECODE: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ mode: "dry-run", applied: false, actions: [{ target: "jcode", change: "add" }] });
  expect(existsSync(f.files.jcode!)).toBe(false);
  expect(() => run(["setup", "jcode", "--apply", "--undo"], f.env)).toThrow();
  mkdirSync(join(f.files.jcode!, ".."), { recursive: true }); writeFileSync(f.files.jcode!, "nope");
  const partial = run(["setup", "jcode", "--apply"], f.env);
  expect(partial.code).toBe(0); // The console manifest was installed even though the host file was refused.
  expect(partial.text).toContain("refused");
});

test("help and completion share one command table", () => {
  const text = help();
  // The overview lists every command with its summary; each command's own help carries its usage.
  for (const command of COMMANDS) expect(text).toContain(`  ${command.name}`);
  const defs = completionDefinitions();
  expect(defs.map(d => d.path.join(" "))).toEqual(COMMANDS.map(c => c.name));
  expect(defs.find(d => d.path.join(" ") === "vaults add")!.options["--write"]).toEqual({ value: ["mcp", "cli", "none"] });
  expect(defs.find(d => d.path.join(" ") === "move")!.options).toHaveProperty("--fingerprint");
  for (const shell of ["bash", "zsh", "fish"]) {
    const script = completionScript(shell);
    for (const command of COMMANDS) expect(script).toContain(command.name.split(" ").at(-1)!);
  }
  expect(completionScript("fish")).toContain("__fish_seen_subcommand_from enrichment; and test (commandline -opc)[2] = enrichment' -a 'work intake get reconcile prune'");
  const bash = Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(completionScript("bash")), stdout: "pipe", stderr: "pipe" });
  expect(bash.exitCode).toBe(0);
  expect(() => completionScript("pwsh")).toThrow();
});

test("host profiles sharing VMEM_HOME keep separate receipts", () => {
  const f = fixture(), a = join(f.root, "codex-a"), b = join(f.root, "codex-b");
  const prior = `[mcp_servers.vmem]\ncommand = "/a/old"\nargs = []\n`;
  mkdirSync(a); mkdirSync(b); writeFileSync(join(a, "config.toml"), prior);
  const as = (dir: string, mode: "apply" | "undo") => runSetup("codex", mode, { home: f.state, env: { ...f.env, CODEX_HOME: dir }, cwd: f.work, entry });
  as(a, "apply"); as(b, "apply");
  expect(as(b, "undo").actions[0]!.change).toBe("remove");
  expect(existsSync(join(b, "config.toml"))).toBe(false);
  expect(as(a, "undo").actions[0]!.change).toBe("restore");
  expect(readFileSync(join(a, "config.toml"), "utf8")).toBe(prior);
});

// Permission faults cannot be injected as root, where chmod does not restrict writes.
test.skipIf(process.getuid?.() === 0)("receipt is written before the host file; a failed host write leaves both recoverable", () => {
  const f = fixture(), dir = join(f.home, ".jcode"); mkdirSync(dir);
  writeFileSync(f.files.jcode!, `{"servers":{"other":{"command":"x"}}}`);
  chmodSync(dir, 0o500);
  try {
    const report = f.setup("jcode", "apply");
    expect(report.actions[0]!.change).toBe("refused");
    expect(JSON.parse(readFileSync(f.files.jcode!, "utf8")).servers.vmem).toBeUndefined();
    expect(existsSync(join(f.state, "setup")) ? readdirSync(join(f.state, "setup")).filter(n => n.endsWith(".json")) : []).toEqual([]);
  } finally { chmodSync(dir, 0o700); }
  // A receipt that cannot be written blocks apply before the host file is touched.
  const g = fixture(); mkdirSync(join(g.files.jcode!, "..")); writeFileSync(g.files.jcode!, `{"servers":{}}`);
  const receipts = join(g.state, "setup"); mkdirSync(receipts, { recursive: true }); chmodSync(receipts, 0o500);
  try {
    expect(g.setup("jcode", "apply").actions[0]!.change).toBe("refused");
    expect(readFileSync(g.files.jcode!, "utf8")).toBe(`{"servers":{}}`);
  } finally { chmodSync(receipts, 0o700); }
  expect(g.setup("jcode", "apply").actions[0]!.change).toBe("add");
});

test("TOML subtables of the entry are collected even when separated by another table", () => {
  const f = fixture(), file = f.files.codex!;
  const source = `[mcp_servers.vmem]\ncommand = "/old"\nargs = []\n\n[other]\nkeep = 1\n\n[mcp_servers.vmem.env]\nTOKEN_PATH = "/x"\n`;
  mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, source);
  expect(f.setup("codex", "apply").actions[0]!.change).toBe("replace");
  const doc = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  expect(doc.mcp_servers.vmem).toEqual(entry);
  expect(doc.other).toEqual({ keep: 1 });
  expect(f.setup("codex", "undo").actions[0]!.change).toBe("restore");
  const restored = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  expect(restored).toEqual(Bun.TOML.parse(source));
});

test("blank-line runs outside the vmem tables survive apply and undo byte for byte", () => {
  const f = fixture(), file = f.files.codex!;
  mkdirSync(join(file, ".."), { recursive: true });
  for (const source of [
    `model = "gpt"\n\n\n[profiles.a]\nx = 1\n\n\n\n[profiles.b]\ny = 2\n`,
    `model = "gpt"\n\n\n[mcp_servers.vmem]\ncommand = "/old"\nargs = []\n\n\n[other]\nkeep = 1\n\n[mcp_servers.vmem.env]\nA = "1"\n\n\n[tail]\nz = 3\n`,
  ]) {
    writeFileSync(file, source);
    f.setup("codex", "apply");
    const applied = readFileSync(file, "utf8");
    expect(applied).toContain(`model = "gpt"\n\n\n`);
    if (source.includes("[profiles.a]")) expect(applied).toContain(`[profiles.a]\nx = 1\n\n\n\n[profiles.b]\ny = 2\n`);
    else expect(applied).toMatch(/\[other\]\nkeep = 1\n{3,}\[tail\]\nz = 3\n/);
    f.setup("codex", "undo");
    expect(readFileSync(file, "utf8")).toBe(source);
  }
});
test("setup registers the PATH bun when it is the same binary, else the real runtime path", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vmem-runtime-"))), link = join(dir, "bun"), other = join(dir, "other");
  try {
    symlinkSync(process.execPath, link); writeFileSync(other, "");
    expect(stableRuntime(process.execPath, link)).toBe(link);
    expect(stableRuntime(process.execPath, other)).toBe(process.execPath);
    expect(stableRuntime(process.execPath, null)).toBe(process.execPath);
    expect(stableRuntime(process.execPath, "bun")).toBe(process.execPath);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("quoted and spaced TOML headers of the entry are replaced in place and undo restores their bytes (#116)", () => {
  const f = fixture(), file = f.files.codex!;
  mkdirSync(join(file, ".."), { recursive: true });
  for (const [head, sub] of [[`["mcp_servers".vmem]`, `["mcp_servers".vmem.env]`], [`[mcp_servers."vmem"]`, `[mcp_servers."vmem".env]`], [`[ mcp_servers . vmem ]`, `[ mcp_servers . vmem . env ]`]]) {
    const source = `model = "gpt"\n\n${head}\ncommand = "/old"\nargs = []\n${sub}\nA = "1"\n\n[other]\nkeep = 1\n`;
    writeFileSync(file, source);
    expect(f.setup("codex", "dry-run").actions[0]!.change).toBe("replace");
    expect(f.setup("codex", "apply").actions[0]!.change).toBe("replace");
    const applied = readFileSync(file, "utf8");
    expect(applied).toStartWith('model = "gpt"\n\n');
    expect(applied).toEndWith("[other]\nkeep = 1\n");
    expect(parse("codex", applied).mcp_servers.vmem).toEqual(entry);
    expect(f.setup("codex", "undo").actions[0]!.change).toBe("restore");
    expect(readFileSync(file, "utf8")).toBe(source);
  }
});

test("an inline vmem value in a standard TOML parent can be replaced and undone", () => {
  const f = fixture(), file = f.files.codex!;
  const source = `[mcp_servers]\nvmem = { command = "/old", args = [] }\n[profiles.x]\nmcp_servers = { a = 1 }\n`;
  mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, source);
  expect(f.setup("codex", "dry-run").actions[0]!.change).toBe("replace");
  expect(readFileSync(file, "utf8")).toBe(source);
  expect(f.setup("codex", "apply").actions[0]!.change).toBe("replace");
  const applied = readFileSync(file, "utf8");
  expect(parse("codex", applied)).toEqual({ mcp_servers: { vmem: entry }, profiles: { x: { mcp_servers: { a: 1 } } } });
  expect(f.setup("codex", "undo").actions[0]!.change).toBe("restore");
  expect(readFileSync(file, "utf8")).toBe(source);
});

test("escaped TOML keys of the entry's subtables are owned, so apply leaves no stale table and undo restores (#116)", () => {
  const f = fixture(), file = f.files.codex!;
  const source = `[mcp_servers.vmem]\ncommand = "/old"\nargs = []\n[mcp_servers."\\u0076mem"."\\U00000065nv"]\nA = "1"\n\n[other]\nkeep = 1\n`;
  mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, source);
  expect(f.setup("codex", "apply").actions[0]!.change).toBe("replace");
  expect((Bun.TOML.parse(readFileSync(file, "utf8")) as any).mcp_servers.vmem).toEqual(entry);
  expect(f.setup("codex", "undo").actions[0]!.change).toBe("restore");
  expect(readFileSync(file, "utf8")).toBe(source);
});

test("a table whose quoted key contains ] survives apply byte for byte and undo restores it (#133)", () => {
  const f = fixture(), file = f.files.codex!;
  mkdirSync(join(file, ".."), { recursive: true });
  const after = `[mcp_servers."x]y"]\ncommand = "keep"\n\n[a] # c\nkeep = 1\n\n[[arr.'l]t']]\nn = 1\n`;
  const source = `[mcp_servers.vmem]\ncommand = "/old"\nargs = []\n\n${after}`;
  writeFileSync(file, source);
  expect(f.setup("codex", "apply").actions[0]!.change).toBe("replace");
  expect(readFileSync(file, "utf8")).toEndWith(after);
  expect(Bun.TOML.parse(readFileSync(file, "utf8")) as any).toMatchObject({ mcp_servers: { "x]y": { command: "keep" } }, a: { keep: 1 } });
  expect(f.setup("codex", "undo").actions[0]!.change).toBe("restore");
  expect(readFileSync(file, "utf8")).toBe(source);
});

test("a root inline mcp_servers table is refused with the inline-table fix, in dry run and apply alike (#133)", () => {
  const f = fixture(), file = f.files.codex!;
  const source = `model = "gpt"\nmcp_servers = { other = { command = "x" } }\n`;
  mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, source);
  for (const mode of ["dry-run", "apply"] as const) {
    const action = f.setup("codex", mode).actions[0]!;
    expect(action.change).toBe("refused");
    expect(action.reason).toContain("convert the parent to standard TOML tables");
  }
  expect(readFileSync(file, "utf8")).toBe(source);
  expect(existsSync(join(f.state, "setup"))).toBe(false);
});

test("undo refuses a malformed shared package receipt without modifying the host", () => {
  const f = fixture(), file = f.files.codex!;
  const source = `[mcp_servers.vmem]\ncommand = "/old"\nargs = []\n`;
  mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, source);
  expect(f.setup("codex", "apply").actions[0]!.change).toBe("replace");
  const dir = join(f.state, "setup"), receipt = join(dir, readdirSync(dir)[0]!);
  const value = JSON.parse(readFileSync(receipt, "utf8"));
  value.before.bytes = 123;
  writeFileSync(receipt, JSON.stringify(value));
  const installed = readFileSync(file, "utf8");
  const action = f.setup("codex", "undo").actions[0]!;
  expect(action.change).toBe("refused");
  expect(action.code).toBe("invalid-receipt");
  expect(readFileSync(file, "utf8")).toBe(installed);
  expect(existsSync(receipt)).toBe(true);
});

test("OpenCode and Gemini register MCP entries without installing skills", () => {
  const f = fixture();
  const cases = [
    { target: "opencode", file: join(f.home, ".config", "opencode", "opencode.json"), key: "mcp", installed: { type: "local", command: [entry.command, ...entry.args], enabled: true } },
    { target: "gemini", file: join(f.home, ".gemini", "settings.json"), key: "mcpServers", installed: entry },
  ] as const;
  for (const { target, file, key, installed } of cases) {
    const report = f.setup(target, "apply");
    expect(report.actions).toEqual([{ target, file, change: "add" }]);
    expect(report.skills).toEqual([{ target, reason: expect.stringContaining("vmem skills export") }]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ [key]: { vmem: installed } });
    expect(f.setup(target, "undo").actions[0]!.change).toBe("remove");
    expect(existsSync(file)).toBe(false);
  }
});

test("relative MCP override refuses its own host and keeps the other setup targets available", () => {
  const f = fixture();
  const report = runSetup("all", "dry-run", { home: f.state, env: { ...f.env, CODEX_HOME: "relative" }, entry });
  expect(report.actions.find(action => action.target === "codex")).toMatchObject({
    change: "refused", code: "relative-override", reason: expect.stringContaining("CODEX_HOME"),
  });
  expect(report.actions.find(action => action.target === "claude")?.change).toBe("add");
  expect(existsSync(f.state)).toBe(false);
});

test("skill conflicts are reported without blocking a successful MCP install", () => {
  const f = fixture(), skills = join(f.home, ".codex", "skills"), foreign = join(f.root, "foreign");
  mkdirSync(skills, { recursive: true }); mkdirSync(foreign); writeFileSync(join(foreign, "keep"), "user data");
  symlinkSync(foreign, join(skills, "vault-connect"));
  const result = run(["setup", "codex", "--apply", "--json"], f.env), report = JSON.parse(result.text);
  expect(result.code).toBe(0);
  expect(report.actions[0]).toMatchObject({ change: "add" });
  expect(report.skills[0].report.actions.find((a: { name: string }) => a.name === "vault-connect")).toMatchObject({ change: "foreign", reason: expect.stringContaining("vmem setup codex --apply") });
  expect(readFileSync(join(foreign, "keep"), "utf8")).toBe("user data");
});

test("a non-directory skill root exits nonzero when setup changes nothing", () => {
  const f = fixture();
  run(["setup", "codex", "--apply"], f.env);
  const root = join(f.home, ".codex", "skills"), other = join(f.root, "other");
  rmSync(root, { recursive: true }); mkdirSync(other); writeFileSync(root, "not a directory");
  const result = run(["setup", "codex", "--apply", "--json"], f.env), report = JSON.parse(result.text);
  expect(result.code).toBe(1);
  expect(report.skills[0]).toMatchObject({ target: "codex", refused: true });
});

test("setup all succeeds when a default skill root is an unfollowed link", () => {
  const f = fixture(), foreign = join(f.root, "foreign"), qwen = join(f.home, ".qwen");
  mkdirSync(foreign); writeFileSync(join(foreign, "keep"), "synthetic"); mkdirSync(qwen); symlinkSync(foreign, join(qwen, "skills"));
  const env = { ...f.env, AGENTHUB_HOME: join(f.root, "agenthub") };
  const result = run(["setup", "all", "--apply", "--json"], env), report = JSON.parse(result.text);
  expect(result.code).toBe(0);
  expect(report.skills.find((s: { target: string }) => s.target === "qwen")).toEqual({ target: "qwen", reason: expect.stringContaining(foreign) });
  const plain = run(["setup", "all", "--apply"], env);
  expect(plain.code).toBe(0); expect(plain.text).toMatch(/qwen skills\n\s+-\s+none:/);
  expect(plain.text).toContain(foreign); expect(plain.text).toContain("vmem skills export <dir>");
  expect(readFileSync(join(foreign, "keep"), "utf8")).toBe("synthetic");
  expect(readdirSync(foreign)).toEqual(["keep"]);
});

test("an uninspectable default root is still refused", () => {
  const f = fixture(), profile = join(f.root, "profile"), defaultRoot = join(f.home, ".codex", "skills");
  mkdirSync(profile); mkdirSync(defaultRoot, { recursive: true }); symlinkSync(defaultRoot, join(profile, "skills"));
  const env = { ...f.env, AGENTHUB_HOME: join(f.root, "agenthub"), CODEX_HOME: profile }, original = fs.lstatSync;
  const spy = spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    if (String(args[0]) === defaultRoot) throw Object.assign(new Error("synthetic denied"), { code: "EACCES" });
    return original(...args);
  }) as typeof fs.lstatSync);
  try {
    expect(runSetup("codex", "dry-run", { home: f.state, env, cwd: f.work, entry }).skills![0]).toMatchObject({ target: "codex", refused: true, reason: expect.stringContaining("cannot be inspected") });
  } finally { spy.mockRestore(); }
});

test("hosts without automatic skill roots report the export path", () => {
  for (const target of ["pi", "jcode", "agy"]) {
    const f = fixture(), report = f.setup(target, "dry-run");
    const skill = report.skills?.find(entry => entry.target === target);
    expect(skill?.reason ?? "").toContain("vmem skills export <dir>");
    expect(skill?.reason ?? "").toContain("not installed");
  }
});

test("modified skill reports the actual host repair command", () => {
  const f = fixture();
  f.setup("kimi", "apply");
  const file = join(f.home, ".kimi-code", "skills", "vault-connect", "SKILL.md");
  writeFileSync(file, "local edit");
  const report = f.setup("kimi", "apply");
  const action = report.skills?.find(item => item.target === "kimi")?.report?.actions.find(item => item.name === "vault-connect");
  expect(action?.change).toBe("modified");
  expect(action?.reason).toContain("vmem setup kimi --apply");
  expect(readFileSync(file, "utf8")).toBe("local edit");
  const undo = f.setup("kimi", "undo");
  const undoAction = undo.skills?.find(item => item.target === "kimi")?.report?.actions.find(item => item.name === "vault-connect");
  expect(undoAction?.change).toBe("modified");
  expect(undoAction?.reason).toContain("Remove it by hand, or restore it and rerun vmem setup kimi --undo");
  expect(undoAction?.reason).not.toContain("--apply");
  expect(readFileSync(file, "utf8")).toBe("local edit");
});

test("Kimi MCP setup treats KIMI_CODE_HOME literally", () => {
  const f = fixture(), override = join(f.home, "kimi-profile");
  const action = (value: string) => runSetup("kimi", "dry-run", {
    home: f.state, env: { ...f.env, KIMI_CODE_HOME: value }, entry,
  }).actions[0];
  for (const value of [" " + override, " "]) {
    expect(action(value)).toMatchObject({ change: "refused", code: "relative-override", reason: expect.stringContaining("KIMI_CODE_HOME") });
  }
  expect(action("")).toMatchObject({ change: "add", file: f.files.kimi });
  expect(action(override)).toMatchObject({ change: "add", file: join(override, "mcp.json") });
});

test.each(["leading space", "spaces only"])("Kimi setup refuses both steps with %s in KIMI_CODE_HOME", mode => {
  const f = fixture(), profile = join(f.home, "kimi-profile");
  const env = { ...f.env, KIMI_CODE_HOME: mode === "leading space" ? " " + profile : "   " };
  // Register the independent console manifest before measuring refusal side effects.
  const manifest = consoleManifest("apply", env);
  expect(manifest.change).toBe("add");
  const before = readFileSync(manifest.file);
  const result = runSetup("kimi", "apply", { home: f.state, env, entry });
  expect(result.actions[0]).toMatchObject({ change: "refused", code: "relative-override" });
  expect(result.skills?.[0]).toMatchObject({ refused: true, reason: expect.stringContaining("KIMI_CODE_HOME must be absolute") });
  expect(result.applied).toBe(false);
  expect(result.console?.change).toBe("unchanged");
  expect(readFileSync(manifest.file)).toEqual(before);
  expect(readdirSync(f.home)).toEqual([".agenthub"]);
  expect(existsSync(f.state)).toBe(false);
});

test.each(["empty", "unset", "absolute"])("Kimi setup installs skills in the %s home", mode => {
  const f = fixture(), profile = join(f.home, "kimi-profile ");
  const env = {
    ...f.env,
    ...(mode === "unset" ? {} : { KIMI_CODE_HOME: mode === "empty" ? "" : profile }),
  };
  const result = runSetup("kimi", "apply", { home: f.state, env, entry });
  const root = join(mode === "absolute" ? profile : join(f.home, ".kimi-code"), "skills");
  expect(result.skills?.[0]?.report?.root).toBe(root);
  expect(existsSync(join(root, "vault-connect", "SKILL.md"))).toBe(true);
  expect(result.actions[0]).toMatchObject({ change: "add", file: join(root, "..", "mcp.json") });
});

test.each([
  ["claude", "CLAUDE_CONFIG_DIR", "claude-profiles", ".claude.json"],
  ["codex", "CODEX_HOME", "codex-accounts", "config.toml"],
] as const)("setup redirects managed Orca %s profiles to the personal MCP configuration", (host, variable, profiles, filename) => {
  const f = fixture(), orca = join(f.root, "orca"), profile = join(orca, profiles, "test", "home");
  const env = { ...f.env, ORCA_USER_DATA_PATH: orca, [variable]: profile, AGENT_SUITE_HOME: join(f.root, "suite") };
  mkdirSync(profile, { recursive: true });
  const file = f.files[host]!, profileFile = join(profile, filename);
  writeFileSync(profileFile, seed[host]!);
  const paths = resolveHostPaths({ home: f.home, env, hosts: [host] });
  const plan = planEntry({ host, paths, name: "vmem", owner: "asuite", entry: { ...entry, args: ["mcp-shim", "vmem"] } });
  const { receipt } = applyEntry(plan, { receiptDir: paths.suiteReceipts!, env });
  const configBefore = readFileSync(file), receiptBefore = readFileSync(receipt);

  for (const flags of [[], ["--apply"]]) {
    const result = run(["setup", host, ...flags, "--json"], env);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.text)).toMatchObject({
      applied: false,
      actions: [{ file, change: "refused", code: "suite-managed" }],
    });
    expect(readFileSync(file)).toEqual(configBefore);
    expect(readFileSync(receipt)).toEqual(receiptBefore);
    expect(readFileSync(profileFile, "utf8")).toBe(seed[host]!);
    expect(existsSync(f.state)).toBe(false);
    expect(existsSync(join(profile, "skills"))).toBe(false);
    expect(existsSync(join(f.home, ".agenthub", "console"))).toBe(false);
  }

  rmSync(receipt);
  const preview = JSON.parse(run(["setup", host, "--json"], env).text);
  expect(preview.actions).toMatchObject([{ file, change: "replace" }]);
  expect(readFileSync(file)).toEqual(configBefore);
  const applied = run(["setup", host, "--apply", "--json"], env);
  expect(applied.code).toBe(0);
  expect(JSON.parse(applied.text).actions).toMatchObject([{ file, change: "replace" }]);
  expect(servers(host, parse(host, readFileSync(file, "utf8"))).vmem.args.at(-1)).toBe("mcp");
  expect(readFileSync(profileFile, "utf8")).toBe(seed[host]!);
});

test("setup refuses to register a versioned suite install without a suite receipt", () => {
  const f = fixture();
  const root = join(f.root, "suite", "pkgs", "vmem", "0.19.0", "node_modules", "@staix", "vault-mem");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@staix/vault-mem", version: "0.19.0" }));
  writeFileSync(join(root, "bin", "vmem.js"), "");
  for (const flags of [[], ["--apply"]]) {
    const result = run(["setup", "claude", "--root", root, ...flags, "--json"], f.env);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.text)).toMatchObject({
      applied: false,
      actions: [{ file: f.files.claude, change: "refused", code: "suite-managed", reason: expect.stringContaining("asuite sync") }],
    });
    expect(readdirSync(f.home)).toEqual([]);
    expect(existsSync(f.state)).toBe(false);
  }
});

test("a suite-installed vmem refuses itself but registers a non-suite --root", () => {
  const f = fixture(), repo = realpathSync(join(import.meta.dir, "..")), modules = join(f.root, "suite", "pkgs", "vmem", "0.19.1", "node_modules");
  const suite = join(modules, "@staix", "vault-mem");
  for (const part of ["src", "bin", "skills", "package.json"]) fs.cpSync(join(repo, part), join(suite, part), { recursive: true });
  for (const dep of readdirSync(join(repo, "node_modules"))) {
    if (dep !== "@staix") { symlinkSync(join(repo, "node_modules", dep), join(modules, dep)); continue; }
    for (const pkg of readdirSync(join(repo, "node_modules", "@staix"))) symlinkSync(join(repo, "node_modules", "@staix", pkg), join(modules, "@staix", pkg));
  }
  const vmem = (...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, join(suite, "bin", "vmem.js"), "setup", "claude", ...args, "--json"], { env: { ...f.env, PATH: process.env.PATH ?? "" } });
    return { code: result.exitCode, report: JSON.parse(result.stdout.toString()) };
  };
  const own = vmem();
  expect(own.code).toBe(1);
  expect(own.report.actions).toMatchObject([{ file: f.files.claude, change: "refused", code: "suite-managed" }]);
  const other = vmem("--root", repo);
  expect(other.code).toBe(0);
  expect(other.report.actions).toMatchObject([{ file: f.files.claude, change: "add" }]);
  expect(other.report.entry.args).toEqual(["--smol", join(repo, "bin", "vmem.js"), "mcp"]);
});

test("setup reports suite-managed and preserves the suite-owned entry", () => {
  const f = fixture(), env = { ...f.env, AGENT_SUITE_HOME: join(f.root, "suite") };
  expect(runSetup("jcode", "apply", { home: f.state, env, entry }).actions[0]?.change).toBe("add");
  const receiptDir = join(f.state, "setup");
  const vmemReceipt = join(receiptDir, readdirSync(receiptDir).find(name => name.endsWith(".json"))!);
  const vmemBefore = readFileSync(vmemReceipt);
  const paths = resolveHostPaths({ home: f.home, env, hosts: ["jcode"], redirectManagedProfiles: false });
  const plan = planEntry({ host: "jcode", paths, name: "vmem", owner: "asuite", entry: { ...entry, args: ["suite"] } });
  const { receipt } = applyEntry(plan, { receiptDir: paths.suiteReceipts!, env });
  const before = readFileSync(f.files.jcode!), receiptBefore = readFileSync(receipt);
  for (const flags of [[], ["--apply"]]) {
    const report = JSON.parse(run(["setup", "jcode", ...flags, "--json"], env).text);
    expect(report.actions[0]).toMatchObject({ change: "refused", code: "suite-managed", reason: expect.stringContaining("asuite sync") });
  }
  expect(run(["setup", "jcode"], env).text).toContain("asuite sync");
  expect(readFileSync(f.files.jcode!)).toEqual(before);
  expect(readFileSync(receipt)).toEqual(receiptBefore);

  // Use a console home without a registration so undo cannot succeed by removing the manifest.
  const undoEnv = { ...env, AGENTHUB_HOME: join(f.root, "empty-hub") };
  const relativeEnv = { ...undoEnv, AGENT_SUITE_HOME: "relative-suite" };
  const undo = (vars: typeof undoEnv) => {
    const result = run(["setup", "jcode", "--undo", "--json"], vars);
    return { code: result.code, report: JSON.parse(result.text) };
  };
  const checkUndo = (vars: typeof undoEnv, code: string) => {
    const refused = undo(vars);
    expect(refused.code).toBe(1);
    expect(refused.report.actions[0]).toMatchObject({ change: "refused", code, file: f.files.jcode });
    const noReceiptHome = join(f.root, "no-receipt");
    const absent = undo({ ...vars, VMEM_HOME: noReceiptHome });
    if (code === "suite-managed") {
      expect(absent.code).toBe(1);
      expect(absent.report.actions[0]).toMatchObject({ change: "refused", code });
    } else {
      expect(absent.code).toBe(0);
      expect(absent.report.actions[0]).toMatchObject({ change: "none", reason: "no setup receipt" });
      expect(absent.report.actions[0]).not.toHaveProperty("code");
    }
    expect(existsSync(noReceiptHome)).toBe(false);
    expect(readFileSync(f.files.jcode!)).toEqual(before);
    expect(readFileSync(vmemReceipt)).toEqual(vmemBefore);
    expect(readFileSync(receipt)).toEqual(receiptBefore);
  };
  checkUndo(undoEnv, "suite-managed");
  checkUndo(relativeEnv, "relative-override");
  const linkedTarget = join(f.root, "linked-suite-receipt.json");
  fs.renameSync(receipt, linkedTarget);
  symlinkSync(linkedTarget, receipt);
  checkUndo(undoEnv, "invalid-receipt");
  expect(fs.readlinkSync(receipt)).toBe(linkedTarget);
});

test("setup reports suite undo refusals and gives invalid suite receipts recovery guidance in every mode", () => {
  const f = fixture(), env = { ...f.env, AGENT_SUITE_HOME: join(f.root, "suite") };
  const setup = (mode: "dry-run" | "apply" | "undo", vars = env) => runSetup("jcode", mode, { home: f.state, env: vars, entry }).actions[0];
  const relativeSuite = { ...env, AGENT_SUITE_HOME: "relative-suite" };
  const noReceipt = setup("undo", relativeSuite);
  expect(noReceipt).toMatchObject({ change: "none", reason: "no setup receipt" });
  expect(noReceipt).not.toHaveProperty("code");
  expect(setup("apply")?.change).toBe("add");
  const receiptDir = join(f.state, "setup");
  const vmemReceipt = join(receiptDir, readdirSync(receiptDir).find(name => name.endsWith(".json"))!);
  const vmemBefore = readFileSync(vmemReceipt);
  const paths = resolveHostPaths({ home: f.home, env, hosts: ["jcode"], redirectManagedProfiles: false });
  const plan = planEntry({ host: "jcode", paths, name: "vmem", owner: "asuite", entry: { ...entry, args: ["suite"] } });
  const { receipt } = applyEntry(plan, { receiptDir: paths.suiteReceipts!, env });
  const file = f.files.jcode!, before = readFileSync(file), suiteBefore = readFileSync(receipt);
  const undo = setup("undo");
  expect(undo).toMatchObject({ file, change: "refused", code: "suite-managed" });
  expect(undo?.reason).toContain("run asuite sync --hosts jcode --tools vmem --undo, then rerun vmem setup jcode --undo");
  expect(setup("undo", relativeSuite)).toMatchObject({ file, change: "refused", code: "relative-override", reason: expect.stringContaining("AGENT_SUITE_HOME") });
  expect(readFileSync(receipt)).toEqual(suiteBefore);
  writeFileSync(receipt, "{");
  for (const mode of ["dry-run", "apply", "undo"] as const) {
    const action = setup(mode);
    expect(action).toMatchObject({ file, change: "refused", code: "invalid-receipt" });
    expect(action?.reason).toContain("cannot read the suite receipt");
    expect(action?.reason).toContain("inspect the receipt and check its permissions, or restore it before retrying setup");
  }
  expect(readFileSync(file)).toEqual(before);
  expect(readFileSync(receipt, "utf8")).toBe("{");
  expect(readFileSync(vmemReceipt)).toEqual(vmemBefore);
});

const packageFixtures = new URL("../fixtures/", import.meta.resolve("@staix/agent-hosts"));
type CopyImage = { text: string; mode: number };
type CopyCase = {
  id: string; host: string; file: string; env: Record<string, string>;
  entry: typeof entry; plan: { change: string };
  before: Record<string, CopyImage | null>; afterApply: Record<string, CopyImage | null>;
};
const copy = JSON.parse(readFileSync(new URL("copies/vault-mem.json", packageFixtures), "utf8")) as { cases: CopyCase[] };
function hostFixture<T>(relativePath: string, root: string): T {
  return JSON.parse(readFileSync(new URL(relativePath, packageFixtures), "utf8").replaceAll("$FIXTURE", root)) as T;
}

for (const { id } of copy.cases) {
  test(`replays agent-hosts vault-mem copy fixture ${id}`, () => {
    const f = fixture();
    const sample = hostFixture<typeof copy>("copies/vault-mem.json", f.root).cases.find(item => item.id === id)!;
    const cwd = join(f.root, "workspace");
    mkdirSync(cwd);
    for (const [file, image] of Object.entries(sample.before)) {
      if (!image) continue;
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, image.text, { mode: image.mode });
    }
    const setup = (mode: "dry-run" | "apply" | "undo") =>
      runSetup(sample.host, mode, { home: f.state, env: sample.env, cwd, entry: sample.entry }).actions[0]!;
    if (id === "jcode-empty-home") {
      for (const mode of ["dry-run", "apply", "undo"] as const) {
        expect(setup(mode)).toMatchObject({ change: "refused", code: "empty-override", reason: expect.stringContaining("JCODE_HOME") });
      }
      expect(existsSync(join(f.state, "setup"))).toBe(false);
      expect(existsSync(sample.file)).toBe(false);
      return;
    }
    const change = id === "qwen-tilde-home" ? "add" : sample.plan.change;
    expect(setup("dry-run")).toMatchObject({ file: sample.file, change });
    expect(existsSync(join(f.state, "setup"))).toBe(false);
    expect(setup("apply")).toMatchObject({ file: sample.file, change });
    if (id === "qwen-tilde-home") {
      expect(JSON.parse(readFileSync(sample.file, "utf8")).mcpServers.vmem).toEqual(sample.entry);
    } else {
      for (const [file, image] of Object.entries(sample.afterApply)) {
        if (!image) { expect(existsSync(file)).toBe(false); continue; }
        expect(parse(sample.host, readFileSync(file, "utf8"))).toEqual(parse(sample.host, image.text));
        expect(statSync(file).mode & 0o777).toBe(image.mode);
      }
    }
    expect(setup("undo").change).toBe(change === "replace" ? "restore" : "remove");
    for (const [file, image] of Object.entries(sample.before)) {
      if (!image) { expect(existsSync(file)).toBe(false); continue; }
      expect(readFileSync(file, "utf8")).toBe(image.text);
      expect(statSync(file).mode & 0o777).toBe(image.mode);
    }
  });
}

for (const variant of ["v1", "agy-v1"]) {
  for (const migrate of [false, true]) {
    test(`replays vault-mem legacy ${variant} with ${migrate ? "apply then undo" : "direct undo"}`, () => {
      const f = fixture();
      const sample = hostFixture<{
        host: string; file: string; workspaceRoot?: string; receiptDir: string; mode: number;
        before: string; after: string; receipt: { installed: typeof entry };
      }>(`receipts/vault-mem/${variant}.json`, f.root);
      mkdirSync(join(sample.file, ".."), { recursive: true });
      writeFileSync(sample.file, sample.after, { mode: sample.mode });
      mkdirSync(sample.receiptDir, { recursive: true });
      const hash = createHash("sha256").update(sample.file).digest("hex").slice(0, 16);
      const legacy = join(sample.receiptDir, `${sample.host}-${hash}.json`);
      writeFileSync(legacy, JSON.stringify(sample.receipt), { mode: 0o600 });
      const options = {
        home: join(sample.receiptDir, ".."), env: { HOME: f.root, AGENTHUB_HOME: join(f.root, "hub") },
        cwd: sample.workspaceRoot ?? f.work, entry: sample.receipt.installed,
      };
      if (migrate) {
        expect(runSetup(sample.host, "apply", options).actions[0]!.change).toBe("unchanged");
        expect(existsSync(legacy)).toBe(false);
        expect(readdirSync(sample.receiptDir)).toEqual([expect.stringMatching(/^entry-/)]);
        expect(runSetup(sample.host, "apply", { ...options, entry }).actions[0]!.change).toBe("replace");
      }
      expect(runSetup(sample.host, "undo", options).actions[0]!.change).toBe("restore");
      expect(JSON.parse(readFileSync(sample.file, "utf8"))).toEqual(JSON.parse(sample.before));
      expect(readdirSync(sample.receiptDir)).toEqual([]);
    });
  }
}

// OCR P2 on #334: a legacy receipt that cannot be removed after the host change committed keeps the committed action.
test.each(["apply", "undo"] as const)("a failed legacy receipt removal reports the committed %s, not a refusal", mode => {
  const f = fixture();
  const sample = hostFixture<{ host: string; file: string; workspaceRoot?: string; receiptDir: string; mode: number; after: string; receipt: { installed: typeof entry } }>("receipts/vault-mem/v1.json", f.root);
  mkdirSync(join(sample.file, ".."), { recursive: true });
  writeFileSync(sample.file, sample.after, { mode: sample.mode });
  mkdirSync(sample.receiptDir, { recursive: true });
  const legacy = join(sample.receiptDir, `${sample.host}-${createHash("sha256").update(sample.file).digest("hex").slice(0, 16)}.json`);
  writeFileSync(legacy, JSON.stringify(sample.receipt), { mode: 0o600 });
  const options = { home: join(sample.receiptDir, ".."), env: { HOME: f.root, AGENTHUB_HOME: join(f.root, "hub") }, cwd: sample.workspaceRoot ?? f.work, entry };
  const real = fs.rmSync, rm = spyOn(fs, "rmSync").mockImplementation(((path: fs.PathLike, opts?: fs.RmOptions) => {
    if (String(path) === legacy) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return real(path, opts);
  }) as typeof fs.rmSync);
  try {
    const applied = runSetup(sample.host, mode, options);
    expect(applied.actions[0]!.change).toBe(mode === "apply" ? "replace" : "restore");
    expect(applied.actions[0]!.reason).toContain(`superseded legacy receipt could not be removed at ${legacy}`);
    expect(applied.applied).toBe(true);
    expect(existsSync(legacy)).toBe(true);
  } finally { rm.mockRestore(); }
});

test("suite skill handover preserves registrations and removes only unchanged vmem copies", () => {
  const f = fixture();
  const env = { ...f.env, AGENT_SUITE_HOME: join(f.root, "suite"), AGENTHUB_HOME: join(f.root, "family") };
  const report = runSetup("claude", "apply", { home: f.state, env, entry });
  expect(report.applied).toBe(true);
  const skills = join(f.home, ".claude", "skills");
  const modified = join(skills, "vault-enrich", "SKILL.md");
  const foreign = join(skills, "vault-extract");
  writeFileSync(modified, "local edit");
  rmSync(foreign, { recursive: true });
  const linked = join(f.root, "linked-skill");
  mkdirSync(linked);
  writeFileSync(join(linked, "SKILL.md"), "foreign skill");
  symlinkSync(linked, foreign, "dir");

  const paths = resolveHostPaths({ home: f.home, env, hosts: ["claude"] });
  const plan = planEntry({ host: "claude", paths, name: "vmem", owner: "asuite", entry: { ...entry, args: ["suite"] } });
  const { receipt } = applyEntry(plan, { receiptDir: paths.suiteReceipts!, env });
  const localReceipts = join(f.state, "setup");
  const localReceipt = join(localReceipts, readdirSync(localReceipts).find(name => name.endsWith(".json"))!);
  const protectedFiles = [f.files.claude!, localReceipt, receipt, report.console!.file];
  const before = protectedFiles.map(file => readFileSync(file));
  const unchanged = join(skills, "vault-connect", "SKILL.md");
  const unchangedBytes = readFileSync(unchanged);

  const apply = run(["setup", "claude", "--apply", "--json"], env);
  expect(apply.code).toBe(1);
  expect(JSON.parse(apply.text)).toMatchObject({
    applied: false,
    actions: [{ code: "suite-managed" }],
    skills: [{ target: "claude", reason: expect.stringContaining("vmem setup claude --undo, then run asuite sync --tools vmem --apply") }],
  });
  expect(readFileSync(unchanged)).toEqual(unchangedBytes);
  expect(protectedFiles.map(file => readFileSync(file))).toEqual(before);
  expect(run(["setup", "claude", "--apply"], env).text).toContain("skills are managed by asuite");

  const all = runSetup("all", "apply", { home: f.state, env, entry });
  expect(all.actions).toContainEqual(expect.objectContaining({ target: "codex", change: "add" }));
  expect(all.console).toBeUndefined();
  expect(protectedFiles.map(file => readFileSync(file))).toEqual(before);

  const undo = run(["setup", "claude", "--undo", "--json"], env);
  expect(undo.code).toBe(0);
  const undone = JSON.parse(undo.text);
  expect(undone).toMatchObject({
    applied: true,
    actions: [{ code: "suite-managed", reason: expect.stringContaining("asuite sync --tools vmem --apply") }],
    skills: [{ target: "claude", report: { actions: expect.arrayContaining([
      expect.objectContaining({ name: "vault-connect", change: "remove" }),
      expect.objectContaining({ name: "vault-enrich", change: "modified", reason: expect.stringContaining("restore it and rerun vmem setup claude --undo") }),
      expect.objectContaining({ name: "vault-extract", change: "foreign", reason: expect.stringContaining("Remove it by hand or keep it") }),
    ]) } }],
  });
  expect(existsSync(unchanged)).toBe(false);
  expect(readFileSync(modified, "utf8")).toBe("local edit");
  expect(fs.readlinkSync(foreign)).toBe(linked);
  expect(readFileSync(join(linked, "SKILL.md"), "utf8")).toBe("foreign skill");

  // Suite ownership still protects the shared manifest without a local MCP receipt.
  const absent = run(["setup", "claude", "--undo", "--json"], { ...env, VMEM_HOME: join(f.root, "unregistered-state") });
  expect(JSON.parse(absent.text)).toMatchObject({ applied: false, actions: [{ code: "suite-managed" }] });
  expect(protectedFiles.map(file => readFileSync(file))).toEqual(before);
});
