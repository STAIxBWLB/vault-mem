// Measure a `bun compile` (AOT) vmem against the JIT CLI and MCP server (#453).
//
// Nothing built here is committed or published: the executables are built in a temporary stage outside the package,
// moved away from their build tree, and removed at the end unless --keep-stage is given. Every call runs against a
// synthetic 5,000-note vault with its own HOME, VMEM_HOME, AMEM_HOME and AGENTHUB_HOME and a PATH of the fixture bin
// plus the system directories, so no real vault, host config or network is touched.
//
//   bun scripts/aot-measure.ts [--runs N] [--warmup N] [--out FILE.json] [--keep-stage]
//   bun scripts/aot-measure.ts --probes --out FILE.json
//   bun scripts/aot-measure.ts --merge MACOS.json LINUX.json --out RECEIPT.json
//
// Prints the receipt tables as Markdown on stdout; --out also writes the raw samples as JSON.
import { spawn, spawnSync } from "bun";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const KNOWN = new Set(["--runs", "--warmup", "--out", "--keep-stage", "--probes", "--merge"]);
for (const arg of argv) if (arg.startsWith("--") && !KNOWN.has(arg)) throw new Error(`unknown option ${arg}`);
for (const name of KNOWN) {
  const allowed = name === "--merge" ? 2 : 1;
  if (argv.filter(arg => arg === name).length > allowed) throw new Error(`${name} is given more than once`);
}
const flag = (name: string, fallback: string) => {
  const at = argv.indexOf(name);
  if (at < 0) return fallback;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") throw new Error(`${name} needs a non-empty value`);
  return value;
};
const integer = (text: string) => /^\d+$/.test(text) ? Number(text) : Number.NaN;
const RUNS = integer(flag("--runs", "15")), WARMUP = integer(flag("--warmup", "2"));
if (!Number.isSafeInteger(RUNS) || RUNS < 1 || !Number.isSafeInteger(WARMUP) || WARMUP < 0) {
  throw new Error("--runs takes a positive integer and --warmup a non-negative integer");
}
const OUT = argv.includes("--out") ? resolve(flag("--out", "")) : undefined;
const KEEP = argv.includes("--keep-stage");
const PROBES = argv.includes("--probes");
const ROOT = resolve(import.meta.dir, "..");
const BUN = process.execPath;
const SYSTEM_PATH = "/usr/bin:/bin";
const FIXED_DATE = "2026-01-01T00:00:00Z";
const NOTES = 5000;
const MCP_WARMUP = 5, MCP_CALLS = 10;

function writeReceipt(file: string | undefined, body: unknown): void {
  if (!file) return;
  mkdirSync(resolve(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(body, null, 2) + "\n");
}

// --merge joins one record per platform into the single receipt the docs cite.
if (argv.indexOf("--merge") >= 0) {
  const at = argv.indexOf("--merge"), inputs = argv.slice(at + 1, at + 3);
  if (inputs.length !== 2 || inputs.some(name => name.startsWith("--"))) {
    throw new Error("--merge takes two platform records: --merge MACOS.json LINUX.json --out RECEIPT.json");
  }
  if (!OUT) throw new Error("--merge needs --out");
  const parts = inputs.map(name => JSON.parse(readFileSync(resolve(name), "utf8")) as Record<string, unknown>);
  const gates = parts.map(part => (part.gate ?? {}) as Record<string, { met: boolean | null }>);
  const ops = [...new Set(gates.flatMap(gate => Object.keys(gate)))];
  const byOp = Object.fromEntries(ops.map(op => [op, parts.map((part, index) => ({
    platform: `${String(part.platform)} ${String(part.arch)}`, met: gates[index]?.[op]?.met ?? null,
  }))]));
  writeReceipt(OUT, { schema: 1, issue: 453, measuredAt: new Date().toISOString(), commit: parts[0]?.commit,
    bun: parts[0]?.bun, runs: parts[0]?.runs, warmup: parts[0]?.warmup, fixture: parts[0]?.fixture,
    gate: byOp, gateMetEverywhere: Object.fromEntries(ops.map(op => [op, parts.every((_, index) => gates[index]?.[op]?.met === true)])),
    platforms: parts });
  console.log(`merged ${inputs.join(" + ")} into ${OUT}`);
  process.exit(0);
}

// The stage must sit outside the package, so no executable, fixture or build artifact can land under `files`.
const tempRoot = realpathSync(tmpdir());
if (tempRoot === realpathSync(ROOT) || tempRoot.startsWith(realpathSync(ROOT) + "/")) {
  throw new Error(`TMPDIR (${tempRoot}) is inside the package; point TMPDIR outside ${ROOT} and run again`);
}
const stage = mkdtempSync(join(tempRoot, "vmem-aot-stage-"));
process.on("exit", () => {
  if (KEEP) console.error(`stage kept at ${stage}`);
  else rmSync(stage, { recursive: true, force: true });
});

function sh(command: string[], cwd: string, env: Record<string, string> = process.env as Record<string, string>) {
  const result = spawnSync(command, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}
function must(command: string[], cwd: string, env?: Record<string, string>): string {
  const result = sh(command, cwd, env);
  if (result.status !== 0) throw new Error(`${command.join(" ")} exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}
function hostGit(): string {
  const found = sh(["/bin/sh", "-c", "command -v git"], ROOT).stdout.trim();
  if (!found.startsWith("/")) throw new Error("git is not on PATH");
  return found;
}

// AC1: what `bun check --aot` says about the entry point. The classes are the three the issue asks for.
const CHECK_CLASS: Record<string, { kind: string; because: string }> = {
  TS100058: { kind: "fixable in source", because: "build the pattern from a constant, or precompile it; the run-time RegExp constructor works and does not block the build" },
  TS100098: { kind: "needs a build flag", because: "`--asset skills` embeds the read paths; measured: `skills export` installs 14 skills from that build and 0 from the plain one" },
  TS100173: { kind: "fixable in source", because: "in @staix/agent-mem, not here: its hooks worker must ship beside the executable and be found through process.execPath; it is not on the measured paths" },
  TS100175: { kind: "needs a build flag", because: "`--asset node_modules/.bun/@staix+agent-mem@<version>/node_modules/@staix/agent-mem` embeds the folder agent-mem lists at run time; a dependency finding, reached only on the amem paths" },
  AOT: { kind: "informational", because: "the compiler reports an operand type with no file or line and no build effect" },
};
function readCheck() {
  const result = sh([BUN, "check", "--aot", "--no-pretty", "bin/vmem.js"], ROOT);
  const groups = new Map<string, { code: string; severity: string; count: number; files: string[]; example: string }>();
  const add = (code: string, severity: string, file: string, example: string) => {
    const group = groups.get(code) ?? { code, severity, count: 0, files: [], example };
    group.count++;
    if (file && !group.files.includes(file)) group.files.push(file);
    groups.set(code, group);
  };
  for (const line of result.stdout.split("\n")) {
    const located = /^(.+?)\(\d+,\d+\): (warning|error) (TS\d+): (.*)$/.exec(line);
    if (located) add(located[3]!, located[2]!, located[1]!, located[4]!);
    else if (line.startsWith("AOT: ")) add("AOT", "note", "", line);
  }
  const findings = [...groups.values()].map(group => ({
    code: group.code, severity: group.severity, count: group.count, files: group.files, example: group.example,
    class: CHECK_CLASS[group.code]?.kind ?? "unclassified", because: CHECK_CLASS[group.code]?.because ?? "",
  }));
  // The class "blocks" is measured, not judged: the build below fails or it does not.
  return { status: result.status, exit: result.status === 0 ? 0 : 1, findings,
    output: (result.stdout + result.stderr).split(ROOT).join("<ROOT>"), totalLines: result.stdout.trim().split("\n").length };
}

// T2: build in the stage, then move the executable away from its build tree. Two builds: the plain one the timing
// uses, and one with the asset flag AC1 names.
function buildExecutable(name: string, assets: string[]): { name: string; exe: string; bytes: number; ms: number; status: number | null; output: string } {
  const buildDir = join(stage, `build-${name}`), runDir = join(stage, `run-${name}`);
  mkdirSync(buildDir); mkdirSync(runDir);
  const start = performance.now();
  const result = sh([BUN, "compile", "bin/vmem.js", ...assets, "--outfile", join(buildDir, "vmem")], ROOT);
  const ms = performance.now() - start;
  const output = (result.stdout + result.stderr).split(ROOT).join("<ROOT>").split(stage).join("<STAGE>");
  if (result.status !== 0) throw new Error(`bun compile (${name}) failed:\n${output}`);
  const exe = join(runDir, "vmem");
  renameSync(join(buildDir, "vmem"), exe);
  rmSync(buildDir, { recursive: true, force: true });
  return { name, exe, bytes: statSync(exe).size, ms, status: result.status, output };
}

type Variant = "jit" | "aot";
const VARIANTS: readonly Variant[] = ["jit", "aot"];

interface Sample { wallMs: number; cpuMs: number; rssMb: number }
interface Observation { status: number | null; stdout: string; stderr: string; written: string[] }
interface Fixture { root: string; work: string; vault: string; state: string; repo: string; bin: string; env: Record<string, string> }

let AOT_EXE = "";
function command(variant: Variant): string[] {
  // The JIT arm is the shebang's own command: `#!/usr/bin/env -S bun --smol` around bin/vmem.js.
  return variant === "aot" ? [AOT_EXE] : [BUN, "--smol", join(ROOT, "bin", "vmem.js")];
}

function syntheticVault(vault: string): void {
  const notes = join(vault, "notes");
  mkdirSync(notes, { recursive: true });
  writeFileSync(join(notes, "research.md"), "---\ntype: moc\ndescription: Synthetic benchmark navigation.\n---\n# Research\n");
  for (let i = 0; i < NOTES - 1; i++) {
    const id = String(i).padStart(4, "0"), next = String((i + 1) % (NOTES - 1)).padStart(4, "0");
    writeFileSync(join(notes, `finding-${id}.md`),
      `---\ntitle: Synthetic Finding ${id}\ntype: insight\ndomain: research\ndescription: Synthetic benchmark observation ${id}.\ntopics: ["[[research]]"]\n---\n` +
      `# Synthetic Finding ${id}\n\nSynthetic marker${id} evidence. Revision 0.\n\n## Connections\n\n- [[finding-${next}]]\n\n## Topics\n\n- [[research]]\n`);
  }
}

// One fixture per variant, built identically with the JIT command, so the two differ only in which executable runs.
function fixture(variant: Variant, withVault: boolean): Fixture {
  const root = join(stage, `fx-${variant}`), work = join(root, "work"), vault = join(root, "vault"), repo = join(root, "repo");
  const bin = join(root, "bin"), home = join(root, "home"), state = join(root, "state"), hub = join(root, "hub"), tmp = join(root, "tmp");
  for (const dir of [work, repo, bin, home, state, hub, tmp]) mkdirSync(dir, { recursive: true });
  symlinkSync(hostGit(), join(bin, "git"));
  const env: Record<string, string> = {
    HOME: home, VMEM_HOME: state, AMEM_HOME: join(root, "amem"), AGENTHUB_HOME: hub, TMPDIR: tmp,
    PATH: `${bin}:${SYSTEM_PATH}`, LANG: "C", NO_COLOR: "1", CODEX_THREAD_ID: "aot-measure",
    GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", KIMI_CODE_HOME: "", PI_CODING_AGENT_DIR: "",
  };
  const git = (...args: string[]) => must(["git", ...args], repo, env);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# Fixture\n");
  git("add", "."); git("commit", "-qm", "base");
  const vmem = command("jit");
  if (withVault) {
    syntheticVault(vault);
    must([...vmem, "vaults", "add", "bench", vault, "--kind", "personal", "--write", "mcp"], work, env);
    must([...vmem, "rebuild", "bench"], work, env);
  }
  must([...vmem, "specs", "add", "fixture", repo, "--write", "cli", "--json"], work, env);
  return { root, work, vault, state, repo, bin, env };
}

// Masking covers paths and times only. A `$bunfs` path is never masked: whether one appears is the finding.
function mask(text: string, fx: Fixture): string {
  return text
    .split(fx.root).join("<FX>")
    .split(stage).join("<STAGE>")
    .split(ROOT).join("<ROOT>")
    .split(BUN).join("<BUN>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/g, "<TIME>")
    .replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?/g, "<TIME>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<UUID>")
    .replace(/\b\d+(?:\.\d+)? ?(?:ms|s)\b/g, "<DUR>");
}
/** `patch` receipts carry a `fingerprint` that hashes the vault root, so it differs per fixture by design. */
function dropVolatile(text: string): string {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "fingerprint" in parsed) {
      delete parsed.fingerprint;
      return JSON.stringify(parsed);
    }
  } catch { /* not one JSON object */ }
  return text;
}

// Files written: the vault itself and the vmem state outside its derived indexes, keyed and hashed after masking.
function snapshot(fx: Fixture): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path === join(fx.state, "indexes")) continue;
        walk(path);
      } else if (entry.isSymbolicLink()) files.set(mask(path, fx), "link:" + mask(readlinkSync(path), fx));
      else if (entry.isFile()) {
        const info = statSync(path);
        const body = info.size > 4 * 1024 * 1024 ? `size:${info.size}` : mask(readFileSync(path, "utf8"), fx);
        files.set(mask(path, fx), createHash("sha256").update(body).digest("hex").slice(0, 16));
      }
    }
  };
  walk(fx.vault); walk(fx.state);
  return files;
}
function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [path, hash] of after) if (before.get(path) !== hash) out.push(`${path}=${hash}`);
  for (const path of before.keys()) if (!after.has(path)) out.push(`${path}=removed`);
  return out.sort();
}

const probeSource = join(stage, "probe.ts");
writeFileSync(probeSource, `
const { cmd, cwd, env } = JSON.parse(await Bun.stdin.text());
const start = performance.now();
const result = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
const wallMs = performance.now() - start;
const usage = result.resourceUsage;
process.stdout.write(JSON.stringify({ wallMs, cpuMs: Number(usage.cpuTime.user + usage.cpuTime.system) / 1000,
  rssMb: Number(usage.maxRSS) / (1024 * 1024), status: result.exitCode,
  stdout: result.stdout.toString("base64"), stderr: result.stderr.toString("base64") }));
`);

// Each CLI call runs under a fresh probe process that starts it once: its own start is outside the timed span, and on
// Linux the parent's per-child maxRSS is the high-water of every child it waited for, so the probe cannot reuse one.
function measure(variant: Variant, fx: Fixture, args: string[]): { sample: Sample; obs: Observation } {
  const before = snapshot(fx);
  const result = spawnSync([BUN, "--no-env-file", probeSource], { cwd: stage, env: process.env as Record<string, string>,
    stdout: "pipe", stderr: "pipe", stdin: Buffer.from(JSON.stringify({ cmd: [...command(variant), ...args], cwd: fx.work, env: fx.env })) });
  if (result.exitCode !== 0) throw new Error(`probe failed: ${result.stderr.toString()}`);
  const report = JSON.parse(result.stdout.toString()) as Sample & { status: number | null; stdout: string; stderr: string };
  const text = (value: string) => mask(Buffer.from(value, "base64").toString("utf8"), fx);
  return {
    sample: { wallMs: report.wallMs, cpuMs: report.cpuMs, rssMb: report.rssMb },
    obs: { status: report.status, stdout: dropVolatile(text(report.stdout)), stderr: text(report.stderr),
      written: changes(before, snapshot(fx)) },
  };
}

function highWaterMb(pid: number): number | undefined {
  try {
    const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find(row => row.startsWith("VmHWM:"));
    return line === undefined ? undefined : Number(line.replace(/\D+/g, "")) / 1024;
  } catch { return undefined; }
}

interface McpSession {
  status: number | null; startMs: number; idleRssMb: number; peakRssMb: number; searchMs: number[]; hits: number[];
  toolsHash: string; tools: string; transcriptHash: string; transcript: string; stderr: string; written: string[];
}

// MCP over stdio: start, initialize, tools/list; idle RSS; then warm `vmem_search` calls and timed ones.
async function runMcp(variant: Variant, fx: Fixture): Promise<McpSession> {
  const before = snapshot(fx);
  const start = performance.now();
  const proc = spawn([...command(variant), "mcp"], { cwd: fx.work, env: fx.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stderrText = new Response(proc.stderr).text();
  const reader = proc.stdout.getReader(), decoder = new TextDecoder();
  let buffer = "";
  const transcript: string[] = [];
  const waiters = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value);
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        transcript.push(mask(line, fx));
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { id?: number };
        if (typeof message.id === "number") waiters.get(message.id)?.resolve(message);
      }
    }
  })().finally(() => {
    for (const waiter of waiters.values()) waiter.reject(new Error(`vmem mcp (${variant}) closed stdout with a request pending`));
  });
  const send = (message: object) => { proc.stdin.write(JSON.stringify(message) + "\n"); proc.stdin.flush(); };
  const request = (id: number, method: string, params: object) => {
    const answer = new Promise<unknown>((res, rej) => waiters.set(id, { resolve: res, reject: rej }));
    send({ jsonrpc: "2.0", id, method, params });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { proc.kill(); reject(new Error(`vmem mcp (${variant}) gave no answer to ${method} in 30 s`)); }, 30_000);
    });
    return Promise.race([answer, deadline]).finally(() => clearTimeout(timer));
  };
  const ok = (answer: unknown, what: string) => {
    const message = answer as { error?: unknown; result?: { isError?: boolean } };
    if (message.error !== undefined || message.result?.isError === true) throw new Error(`vmem mcp (${variant}) failed ${what}: ${JSON.stringify(answer).slice(0, 300)}`);
    return answer;
  };
  try {
    ok(await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "aot-measure", version: "1" } }), "initialize");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const listed = ok(await request(2, "tools/list", {}), "tools/list") as { result: { tools: { name: string }[] } };
    const startMs = performance.now() - start;
    await Bun.sleep(300);
    const ps = sh(["ps", "-o", "rss=", "-p", String(proc.pid)], fx.work);
    if (ps.status !== 0 || !/^\d+$/.test(ps.stdout.trim())) throw new Error(`ps gave no RSS for vmem mcp (${variant})`);
    const idleRssMb = Number(ps.stdout.trim()) / 1024;
    const searchMs: number[] = [], hits: number[] = [];
    for (let index = 0; index < MCP_WARMUP + MCP_CALLS; index++) {
      const callStart = performance.now();
      const answer = ok(await request(10 + index, "tools/call", { name: "vmem_search", arguments: { vault: "bench", query: "marker0007", limit: 10 } }), "vmem_search");
      const elapsed = performance.now() - callStart;
      const payload = JSON.parse(((answer as { result: { content: { text: string }[] } }).result.content[0]!).text) as { hits?: unknown[] };
      if (!payload.hits?.length) throw new Error(`vmem mcp (${variant}) search returned no hit`);
      if (index >= MCP_WARMUP) { searchMs.push(elapsed); hits.push(payload.hits.length); }
    }
    const hwm = highWaterMb(proc.pid);
    proc.stdin.end();
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const status = await Promise.race([proc.exited, new Promise<never>((_, reject) => {
      exitTimer = setTimeout(() => reject(new Error(`vmem mcp (${variant}) did not exit within 10 s of stdin closing`)), 10_000);
    })]).finally(() => clearTimeout(exitTimer));
    await pump.catch(() => undefined);
    if (status !== 0) throw new Error(`vmem mcp (${variant}) exited ${status}`);
    const usage = proc.resourceUsage();
    const peakRssMb = hwm ?? (usage === undefined ? undefined : Number(usage.maxRSS) / (1024 * 1024));
    if (peakRssMb === undefined || !(peakRssMb > 0)) throw new Error(`no peak RSS reading for vmem mcp (${variant})`);
    const tools = JSON.stringify(listed.result.tools);
    return { status, startMs, idleRssMb, peakRssMb, searchMs, hits, tools, toolsHash: createHash("sha256").update(tools).digest("hex").slice(0, 16),
      transcript: transcript.join("\n"), transcriptHash: createHash("sha256").update(transcript.join("\n")).digest("hex").slice(0, 16),
      stderr: mask(await stderrText, fx), written: changes(before, snapshot(fx)) };
  } finally {
    if (proc.exitCode === null) { proc.kill(); await proc.exited; }
  }
}

function pct(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}
const f1 = (value: number) => value.toFixed(1);

function pick(text: string, ...path: string[]): unknown {
  try {
    let value: unknown = JSON.parse(text);
    for (const key of path) {
      if (value === null || typeof value !== "object") return undefined;
      value = (value as Record<string, unknown>)[key];
    }
    return value;
  } catch { return undefined; }
}
function countActions(text: string, field: "change"): { install: number; refused: number; first: string | undefined } {
  const actions = pick(text, "actions");
  if (!Array.isArray(actions)) return { install: 0, refused: 0, first: undefined };
  let install = 0, refused = 0, first: string | undefined;
  for (const action of actions as Record<string, unknown>[]) {
    if (action[field] === "install") install++;
    else if (action[field] === "refused") { refused++; first ??= String(action.reason ?? "").slice(0, 200); }
  }
  return { install, refused, first };
}

interface Probes {
  statusCall: { status: number | null; agentMem: unknown };
  setup: { status: number | null; entryCommand: unknown; entryArgs: unknown; consoleModule: unknown; consoleChange: unknown;
    skills: { install: number; refused: number; first: string | undefined } };
  skills: { status: number | null; install: number; refused: number; first: string | undefined };
  spec: { status: number | null; ok: unknown; codes: string[] };
}

// AC2: run each source-assumption item through the built executable, in the stage, away from the build tree.
function probesOf(executable: string[], fx: Fixture, suffix: string): Probes {
  const run = (args: string[]) => sh([...executable, ...args], fx.work, fx.env);
  const statusCall = run(["status", "--json"]);
  const setup = run(["setup", "codex", "--json"]);
  const skills = run(["skills", "export", join(fx.root, `skills-${suffix}`), "--json"]);
  const spec = run(["spec", "create", `specs/${suffix}.md`, "--id", `${suffix}goal`, "--type", "goal", "--title", "AOT probe", "--source", "fixture", "--json"]);
  const setupText = mask(setup.stdout, fx);
  const issues = pick(mask(spec.stdout, fx), "issues");
  return {
    statusCall: { status: statusCall.status, agentMem: pick(mask(statusCall.stdout, fx), "agentMem", "version") },
    setup: { status: setup.status, entryCommand: pick(setupText, "entry", "command"), entryArgs: pick(setupText, "entry", "args"),
      consoleModule: pick(setupText, "console", "module"), consoleChange: pick(setupText, "console", "change"),
      skills: countActions(mask(JSON.stringify(pick(setupText, "skills", "0", "report") ?? {}), fx), "change") },
    skills: { status: skills.status, ...countActions(mask(skills.stdout, fx), "change") },
    spec: { status: spec.status, ok: pick(mask(spec.stdout, fx), "ok"),
      codes: Array.isArray(issues) ? (issues as Record<string, unknown>[]).map(issue => String(issue.code)) : [] },
  };
}

type Outcome = "works unchanged" | "works with a named flag" | "needs a code change";
function classify(pass: (probes: Probes) => boolean, plain: Probes, asset: Probes): Outcome {
  if (pass(plain)) return "works unchanged";
  if (pass(asset)) return "works with a named flag";
  return "needs a code change";
}
const resolvedOnDisk = (value: unknown) => Array.isArray(value) && !JSON.stringify(value).includes("$bunfs");

function assumptionRows(jit: Probes, plain: Probes, asset: Probes) {
  const onDisk = (value: unknown) => typeof value === "string" && value.length > 0 && !value.includes("$bunfs");
  return [
    { id: "amem-version", item: "agent-mem resolved at load: src/platform.ts:4 -> createRequire(import.meta.url).resolve(\"@staix/agent-mem/platform\") (src/amem/host-api.ts:18)",
      plain, asset, signal: "status --json agentMem.version",
      outcome: classify(p => p.statusCall.status === 0 && p.statusCall.agentMem === jit.statusCall.agentMem, plain, asset) },
    { id: "own-root-entry", item: "OWN_ROOT from import.meta.url: src/setup.ts:62 OWN_ROOT, :69 defaultEntry() writes the MCP entry",
      plain, asset, signal: "setup codex --json entry.args",
      outcome: classify(p => resolvedOnDisk(p.setup.entryArgs) && p.setup.status === jit.setup.status, plain, asset) },
    { id: "own-root-console", item: "OWN_ROOT from import.meta.url: src/setup.ts:193 consoleManifest(), :203 plugin module path, hashed from disk",
      plain, asset, signal: "setup codex --json console.module",
      outcome: classify(p => onDisk(p.setup.consoleModule) && p.setup.consoleChange === jit.setup.consoleChange, plain, asset) },
    { id: "package-root-skills", item: "PACKAGE_ROOT from import.meta.url: src/skills-install.ts:13 reads skills/ from disk",
      plain, asset, signal: "skills export --json actions",
      outcome: classify(p => p.skills.status === jit.skills.status && p.skills.install === jit.skills.install, plain, asset) },
    { id: "inbox-worker", item: "Worker URL from import.meta.url: src/ui/inbox.ts:55 starts inbox-worker.ts",
      plain, asset, signal: "no CLI path", outcome: "not exercised" as const },
    { id: "spec-gitlink-worker", item: "self re-spawn with process.execPath and its own .ts path: src/spec-gitlinks.ts:63, reached by vmem spec create",
      plain, asset, signal: "spec create --json ok",
      outcome: classify(p => p.spec.status === jit.spec.status && p.spec.ok === jit.spec.ok, plain, asset) },
  ];
}

const check = readCheck();
const plain = buildExecutable("plain", []);
const asset = buildExecutable("asset", ["--asset", "skills"]);
AOT_EXE = plain.exe;
const fixtures = { jit: fixture("jit", !PROBES), aot: fixture("aot", !PROBES) } as const;
const bunVersion = sh([BUN, "--version"], ROOT).stdout.trim();
// A remote mirror carries no .git, so the caller names the commit there.
const commit = process.env.AOT_MEASURE_COMMIT ?? sh(["git", "rev-parse", "HEAD"], ROOT).stdout.trim();
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
const header = { schema: 1, issue: 453, measuredAt: new Date().toISOString(), platform: platform(), arch: arch(),
  cpus: cpus().length, kernel: release(), commit, version: pkg.version, bun: bunVersion, runs: RUNS, warmup: WARMUP,
  fixture: { kind: "synthetic", notes: PROBES ? 0 : NOTES, bodiesPrivate: false, generator: "scripts/aot-measure.ts, note recipe from scripts/release-performance.ts" },
  variants: { jit: "bun --smol bin/vmem.js (the shebang's command)", aot: "bun compile bin/vmem.js, moved out of its build tree" } };

function brief(row: { id: string }, probes: Probes): string {
  if (row.id === "amem-version") return `agentMem ${String(probes.statusCall.agentMem)} (exit ${String(probes.statusCall.status)})`;
  if (row.id === "own-root-entry") return `${String(probes.setup.entryCommand)} ${JSON.stringify(probes.setup.entryArgs)}`;
  if (row.id === "own-root-console") return `${String(probes.setup.consoleModule)} (${String(probes.setup.consoleChange)})`;
  if (row.id === "package-root-skills") return `${probes.skills.install} installed, ${probes.skills.refused} refused`;
  return `exit ${String(probes.spec.status)}, ok ${String(probes.spec.ok)} ${probes.spec.codes.length ? probes.spec.codes.join(",") : ""}`.trim();
}

// AC1 and AC2 stay in one place because both are decided by running the built executable in the stage.
function probeReport() {
  const jitProbes = probesOf(command("jit"), fixtures.jit, "jit");
  const plainProbes = probesOf([plain.exe], fixtures.aot, "plain");
  const assetProbes = probesOf([asset.exe], fixtures.aot, "asset");
  const assumptions = assumptionRows(jitProbes, plainProbes, assetProbes);
  const lines = [`### ${platform()} ${arch()} build and source-assumption probes`, "",
    `- commit \`${commit}\` (vault-mem ${pkg.version}), Bun ${bunVersion}`, "",
    "| AOT finding | count | files | class |", "|---|---|---|---|",
    ...check.findings.map(finding => `| \`${finding.code}\` ${finding.severity} | ${finding.count} | ${finding.files.length ? finding.files.map(file => `\`${file}\``).join(", ") : "-"} | ${finding.class} |`),
    "", `\`bun check --aot\` exited ${check.status}; \`bun compile\` exited ${plain.status} at ${(plain.bytes / 1e6).toFixed(1)} MB` +
      ` and the \`--asset skills\` build ${asset.status} at ${(asset.bytes / 1e6).toFixed(1)} MB.`, "",
    "| assumption | plain build | `--asset skills` | outcome |", "|---|---|---|---|",
    ...assumptions.map(row => `| ${row.id} | ${row.outcome === "not exercised" ? row.signal : brief(row, plainProbes)} | ` +
      `${row.outcome === "not exercised" ? "-" : brief(row, assetProbes)} | ${row.outcome} |`)];
  return { lines, body: { checkAot: check, build: { plain, asset }, assumptions,
    probes: { jit: jitProbes, plain: plainProbes, asset: assetProbes } } };
}

if (PROBES) {
  const probes = probeReport();
  console.log(probes.lines.join("\n"));
  writeReceipt(OUT, { ...header, ...probes.body });
  process.exit(check.status === 0 ? 0 : 1);
}

// AC4: exit status, masked stdout and stderr and the vault files written, on both variants of the same fixture.
const equivalenceCalls: string[][] = [
  ["--version"], ["--help"], ["manifest", "--json"], ["status", "--json"], ["vaults", "list", "--json"],
  ["search", "bench", "marker0007", "--limit", "10", "--json"], ["show", "bench", "finding-0001"],
  ["stats", "bench", "--json"], ["specs", "list", "--json"],
  ["patch", "bench", "finding-4998", "--old", "Revision 0.", "--new", "Revision 1.", "--json"],
];
function differences(jit: Observation, aot: Observation): string[] {
  const parts: string[] = [];
  if (jit.status !== aot.status) parts.push(`exit ${jit.status} vs ${aot.status}`);
  if (jit.stdout !== aot.stdout) parts.push("stdout differs");
  if (jit.stderr !== aot.stderr) parts.push("stderr differs");
  if (JSON.stringify(jit.written) !== JSON.stringify(aot.written)) parts.push(`files written differ: ${[...new Set([...jit.written, ...aot.written])]
    .filter(item => !(jit.written.includes(item) && aot.written.includes(item))).slice(0, 3).join(", ")}`);
  return parts;
}
const equivalence: { call: string; same: boolean; detail?: string }[] = [];
for (const args of equivalenceCalls) {
  const jit = measure("jit", fixtures.jit, args).obs, aot = measure("aot", fixtures.aot, args).obs;
  const parts = differences(jit, aot);
  equivalence.push({ call: args.join(" "), same: parts.length === 0, ...(parts.length ? { detail: parts.join("; ") } : {}) });
}

// AC3: timed CLI ops, interleaved, after warm-up, both variants on the same sequence of calls.
const OPS: { name: string; args: (index: number) => string[]; stateful?: boolean; gated: boolean }[] = [
  { name: "--version", args: () => ["--version"], gated: false },
  { name: "search --json", args: () => ["search", "bench", "marker0007", "--limit", "10", "--json"], gated: true },
  { name: "show", args: () => ["show", "bench", "finding-0000"], gated: true },
  { name: "stats --json", args: () => ["stats", "bench", "--json"], gated: false },
  { name: "patch --json", args: index => ["patch", "bench", `finding-${String(index).padStart(4, "0")}`, "--old", "Revision 0.",
    "--new", "Revision 1.", "--json"], stateful: true, gated: false },
];
const samples: Record<string, Record<Variant, Sample[]>> = {};
const drift: string[] = [];
for (const op of OPS) {
  samples[op.name] = { jit: [], aot: [] };
  const reference: Partial<Record<Variant, string>> = {};
  for (let index = 0; index < WARMUP + RUNS; index++) {
    const ids = new Map<Variant, string>();
    for (const variant of index % 2 === 0 ? VARIANTS : [...VARIANTS].reverse()) {
      const { sample, obs } = measure(variant, fixtures[variant], op.args(index));
      if (obs.status !== 0) throw new Error(`timed op ${op.name} (${variant}) exited ${obs.status}: ${obs.stderr.slice(0, 300)}`);
      if (op.name === "stats --json" && pick(obs.stdout, "notes", "total") !== NOTES) throw new Error(`timed op stats saw the wrong note count`);
      // `search --json` prints the hit array itself, not an object around it.
      if (op.name === "search --json") {
        const hits = JSON.parse(obs.stdout) as unknown;
        if (!Array.isArray(hits) || hits.length === 0) throw new Error(`timed op search saw no hits`);
      }
      // A read op must repeat itself; a write op changes one fresh note per round, so only the round is comparable.
      const key = `${obs.status}\n${obs.stdout}\n${obs.stderr}\n${obs.written.join("\n")}`;
      if (!op.stateful) {
        reference[variant] ??= key;
        if (reference[variant] !== key) drift.push(`${op.name} ${variant} run ${index} drifted`);
      }
      ids.set(variant, key);
      if (index >= WARMUP) samples[op.name]![variant].push(sample);
    }
    if (ids.get("jit") !== ids.get("aot")) drift.push(`${op.name} run ${index}: jit and aot differ`);
  }
}

// MCP sessions, interleaved the same way; each session's whole masked stdout is compared on the same round.
const sessions: Record<Variant, McpSession[]> = { jit: [], aot: [] };
const mcpDrift: string[] = [];
const sessionKey = (session: McpSession) => `${session.status}\n${session.transcript}\n${session.stderr}\n${session.written.join("\n")}\n${session.toolsHash}`;
const mcpReference: Partial<Record<Variant, string>> = {};
for (let index = 0; index < WARMUP + RUNS; index++) {
  const keys = new Map<Variant, string>();
  for (const variant of index % 2 === 0 ? VARIANTS : [...VARIANTS].reverse()) {
    const session = await runMcp(variant, fixtures[variant]);
    const key = sessionKey(session);
    keys.set(variant, key);
    mcpReference[variant] ??= key;
    if (mcpReference[variant] !== key) mcpDrift.push(`mcp ${variant} run ${index} drifted`);
    if (session.written.length) mcpDrift.push(`mcp ${variant} run ${index} wrote ${session.written.join(",")}`);
    if (index >= WARMUP) sessions[variant].push(session);
  }
  if (keys.get("jit") !== keys.get("aot")) mcpDrift.push(`mcp run ${index}: jit and aot stdout differ`);
}

// AC5: the gate is 25% lower p50 wall on the CLI read path and on MCP start to tools/list; nothing else is gated.
const gate: Record<string, { jitP50: number; aotP50: number; changePct: number; thresholdPct: number; met: boolean | null }> = {};
for (const op of OPS) {
  const jitWall = samples[op.name]!.jit.map(sample => sample.wallMs), aotWall = samples[op.name]!.aot.map(sample => sample.wallMs);
  const jitP50 = pct(jitWall, 50), aotP50 = pct(aotWall, 50), changePct = (aotP50 - jitP50) / jitP50 * 100;
  gate[op.name] = { jitP50, aotP50, changePct, thresholdPct: -25, met: op.gated ? changePct <= -25 : null };
}
const mcpStartJit = sessions.jit.map(session => session.startMs), mcpStartAot = sessions.aot.map(session => session.startMs);
const startChange = (pct(mcpStartAot, 50) - pct(mcpStartJit, 50)) / pct(mcpStartJit, 50) * 100;
gate["mcp start to tools/list"] = { jitP50: pct(mcpStartJit, 50), aotP50: pct(mcpStartAot, 50), changePct: startChange, thresholdPct: -25, met: startChange <= -25 };

const report: string[] = [`### ${platform()} ${arch()}`, "",
  `- commit \`${commit}\` (vault-mem ${pkg.version}), Bun ${bunVersion} for both variants, ${cpus().length} CPUs, kernel ${release()}`,
  `- JIT: \`bun --smol bin/vmem.js\`; AOT: \`bun compile bin/vmem.js\`, moved out of its build tree, ${(plain.bytes / 1e6).toFixed(1)} MB built in ${(plain.ms / 1000).toFixed(1)} s`,
  `- ${NOTES}-note synthetic vault per variant, ${RUNS} timed runs per op after ${WARMUP} warm-ups, variants interleaved, cwd the fixture work directory`, "",
  "| op | JIT p50 / p95 wall ms | AOT p50 / p95 wall ms | JIT p50 CPU ms | AOT p50 CPU ms | JIT peak RSS MiB | AOT peak RSS MiB | p50 wall change | gate |",
  "|---|---|---|---|---|---|---|---|---|"];
for (const op of OPS) {
  const jit = samples[op.name]!.jit, aot = samples[op.name]!.aot;
  const row = gate[op.name]!;
  report.push(`| \`${op.name}\` | ${f1(pct(jit.map(s => s.wallMs), 50))} / ${f1(pct(jit.map(s => s.wallMs), 95))} | ` +
    `${f1(pct(aot.map(s => s.wallMs), 50))} / ${f1(pct(aot.map(s => s.wallMs), 95))} | ${f1(pct(jit.map(s => s.cpuMs), 50))} | ` +
    `${f1(pct(aot.map(s => s.cpuMs), 50))} | ${f1(Math.max(...jit.map(s => s.rssMb)))} | ${f1(Math.max(...aot.map(s => s.rssMb)))} | ` +
    `${row.changePct.toFixed(0)}% | ${row.met === null ? "reported only" : row.met ? "met" : "not met"} |`);
}
const mcpRow = (label: string, pickValue: (session: McpSession) => number) =>
  `| ${label} | ${f1(pct(sessions.jit.map(pickValue), 50))} / ${f1(pct(sessions.jit.map(pickValue), 95))} | ` +
  `${f1(pct(sessions.aot.map(pickValue), 50))} / ${f1(pct(sessions.aot.map(pickValue), 95))} |`;
report.push("", "| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |", "|---|---|---|",
  mcpRow("start to `tools/list` ms", session => session.startMs),
  mcpRow("idle RSS MiB (300 ms after `tools/list`)", session => session.idleRssMb),
  mcpRow("peak RSS MiB over the session", session => session.peakRssMb),
  mcpRow("`vmem_search` ms (first call excluded, 10 per session)", session => pct(session.searchMs, 50)),
  "", `MCP start to \`tools/list\` p50 change ${startChange.toFixed(0)}%: ${gate["mcp start to tools/list"]!.met ? "met" : "not met"}.`);
report.push("", "Equivalence (exit status, masked stdout and stderr, vault and state files written):", "");
for (const row of equivalence) report.push(`- \`vmem ${row.call}\`: ${row.same ? "same" : `DIFFERS (${row.detail})`}`);
report.push(`- MCP sessions, whole masked stdout and stderr: ${mcpDrift.filter(line => line.includes("jit and aot")).length === 0 ? "same" : "DIFFERS"}`,
  `- timed calls: ${drift.length === 0 ? "every timed call matched its round" : drift.join("; ")}`,
  `- MCP session files written: ${sessions.jit.every(session => session.written.length === 0) && sessions.aot.every(session => session.written.length === 0) ? "none" : "DIFFERS"}`);
// The spec probes create a spec inside the fixture repository, so they run after every comparison above.
const probes = probeReport();
report.push("", ...probes.lines);
console.log(report.join("\n"));

// The receipt keeps each session's hashes and sizes: the transcripts and tool schemas are compared in process, and
// storing them would grow the evidence file by megabytes without adding a claim the hashes do not already carry.
const receiptSession = ({ transcript, tools, ...session }: McpSession) =>
  ({ ...session, transcriptBytes: transcript.length, toolsBytes: tools.length });
writeReceipt(OUT, { ...header, ...probes.body, samples, equivalence, gate, drift, mcpDrift,
  mcpSessions: { jit: sessions.jit.map(receiptSession), aot: sessions.aot.map(receiptSession) },
  equivalenceHolds: equivalence.every(row => row.same) && drift.length === 0 && mcpDrift.length === 0 });
if (existsSync(join(ROOT, "vmem"))) throw new Error("a compiled executable appeared in the package root");
