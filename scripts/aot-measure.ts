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
//   bun scripts/aot-measure.ts --check [--out FILE.json] [--keep-stage]
//
// Prints the receipt tables as Markdown on stdout; --out also writes the raw samples as JSON. --check times nothing:
// it builds one AOT executable and exits nonzero on any difference from the JIT entry, naming the operation.
import { spawn, spawnSync } from "bun";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ASSUMPTION_IDS, EQUIVALENCE_CALLS, GATED_OPS, GATE_VERDICT_OPS, MCP_CALLS, MCP_WARMUP, MIN_RUNS,
  TIMED_OPS, assumptionOutcome, blankCheckOutput, classifyCheck, derive, mergeRecords, pct, readPlatformRecord,
  type PlatformRecord, type Probes, type Sample } from "./aot-record.ts";

const USAGE = ["usage:", "  bun scripts/aot-measure.ts [--runs N] [--warmup N] [--out FILE.json] [--keep-stage]",
  "  bun scripts/aot-measure.ts --probes --out FILE.json",
  "  bun scripts/aot-measure.ts --merge MACOS.json LINUX.json --out RECEIPT.json",
  "  bun scripts/aot-measure.ts --check [--out FILE.json] [--keep-stage]"].join("\n");
// Every option refusal prints the usage, so a rejected command says what it may do and not only what it may not.
function refuse(message: string): never { throw new Error(`${message}\n${USAGE}`); }
const VALUED = new Map([["--runs", 1], ["--warmup", 1], ["--out", 1], ["--merge", 2]]);
const BARE = new Set(["--keep-stage", "--probes", "--check"]);
const argv = process.argv.slice(2), values = new Map<string, string[]>();
for (let index = 0; index < argv.length; index++) {
  const arg = argv[index]!;
  if (values.has(arg)) refuse(`${arg} is given more than once`);
  if (BARE.has(arg)) { values.set(arg, []); continue; }
  const arity = VALUED.get(arg);
  if (arity === undefined) refuse(arg.startsWith("-") ? `unknown option ${arg}` : `unexpected argument ${arg}; only --merge takes file names`);
  const input = argv.slice(index + 1, index + 1 + arity);
  if (input.length !== arity || input.some(text => text.startsWith("--") || text.trim() === "")) {
    refuse(`${arg} needs ${arity === 1 ? "a non-empty value" : "two records: --merge MACOS.json LINUX.json"}`);
  }
  values.set(arg, input); index += arity;
}
const value = (name: string, fallback: string) => values.get(name)?.[0] ?? fallback;
const integer = (text: string) => /^\d+$/.test(text) ? Number(text) : Number.NaN;
const RUNS = integer(value("--runs", String(MIN_RUNS))), WARMUP = integer(value("--warmup", "2"));
if (!Number.isSafeInteger(RUNS) || RUNS < MIN_RUNS || !Number.isSafeInteger(WARMUP) || WARMUP < 0) {
  refuse(`--runs takes an integer of at least ${MIN_RUNS}, the floor #453 sets, and --warmup a non-negative integer`);
}
const OUT = values.has("--out") ? resolve(value("--out", "")) : undefined;
const KEEP = values.has("--keep-stage");
const PROBES = values.has("--probes");
const CHECK = values.has("--check");
// A check compares one build against the JIT entry and times nothing, so the measurement's flags are refused with it
// instead of being silently ignored.
if (CHECK && (PROBES || values.has("--runs") || values.has("--warmup") || values.has("--merge"))) {
  refuse("--check runs alone: it takes --out and --keep-stage only");
}
const ROOT = resolve(import.meta.dir, "..");
const BUN = process.execPath;
const SYSTEM_PATH = "/usr/bin:/bin";
const FIXED_DATE = "2026-01-01T00:00:00Z";
const NOTES = 5000;

function writeReceipt(file: string | undefined, body: unknown): void {
  if (!file) return;
  mkdirSync(resolve(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(body, null, 2) + "\n");
}

// --merge joins one record per platform into the single receipt the docs cite; the record core reads and checks both,
// so a record of one platform, of two commits, or one missing an evidence section is refused before anything is combined.
if (values.has("--merge")) {
  const inputs = values.get("--merge")! as [string, string];
  if (!OUT) refuse("--merge needs --out");
  const parts = inputs.map(readPlatformRecord) as [PlatformRecord, PlatformRecord];
  writeReceipt(OUT, mergeRecords(parts, new Date().toISOString()));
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

// AC1 asks what `bun check --aot` says about the entry point, and AC7 asks the record to keep the output that says it.
// Both readings live in scripts/aot-record.ts, so this run, --merge and the tests classify one text with one table.
function readCheck() {
  const result = sh([BUN, "check", "--aot", "--no-pretty", "bin/vmem.js"], ROOT);
  // The checker splits across both streams: the located TS diagnostics arrive on stdout and the `AOT:` operand lines on
  // stderr, so the text a record stores is the concatenation and every count is a count of lines in it.
  const output = result.stdout + result.stderr;
  if (blankCheckOutput(output)) {
    // A checker that printed nothing and a lost transcript read the same, and evidenceOf refuses both, so the run stops
    // here rather than writing a record its own merge would refuse.
    const detail = { status: result.status, totalLines: 0 };
    if (CHECK) throw new Error(`bun check --aot printed nothing, so there is no classification to record`);
    fail("check-aot", detail, `bun check --aot printed nothing on either stream; there is no classification to record`);
  }
  const { findings, totalLines } = classifyCheck(output);
  // AC1 classes every finding, so a diagnostic this table does not know is a failure instead of a row shipped as
  // "unclassified": a receipt that named neither class would answer a different question.
  const unclassified = findings.filter(finding => finding.class === "unclassified").map(finding => finding.code);
  const reading = { status: result.status, exit: result.status === 0 ? 0 : 1, findings,
    output: output.split(ROOT).join("<ROOT>"), totalLines, unclassified };
  // A measurement records the reading and stops on it. --check keeps the same reading for its receipt and its table --
  // AC7 asks that run to show the stderr rows classified -- and reports the code as a failing row, so the remaining
  // comparisons and the evidence for them are still produced before the run ends nonzero.
  if (unclassified.length && !CHECK) {
    fail("check-aot", { checkAot: reading },
      `bun check --aot reported ${unclassified.join(", ")}, which has no class; add each code to CHECK_CLASS in ` +
      "scripts/aot-record.ts with the class it belongs to, then rerun so the record can classify it");
  }
  // The class "blocks" is measured, not judged: the build below fails or it does not.
  return reading;
}

// T2: build in the stage, then move the executable away from its build tree. Two builds: the plain one the timing
// uses, and one with the asset flag AC1 names.
// A failed build writes its receipt before the run's own check has been read only in --check, which builds first.
let checkAot: ReturnType<typeof readCheck> | undefined;
function buildExecutable(name: string, assets: string[], flags: string[] = []): { name: string; exe: string; bytes: number; ms: number; status: number | null; output: string } {
  const buildDir = join(stage, `build-${name}`), runDir = join(stage, `run-${name}`);
  mkdirSync(buildDir); mkdirSync(runDir);
  const start = performance.now();
  const result = sh([BUN, "compile", "bin/vmem.js", ...flags, ...assets, "--outfile", join(buildDir, "vmem")], ROOT);
  const ms = performance.now() - start;
  const output = (result.stdout + result.stderr).split(ROOT).join("<ROOT>").split(stage).join("<STAGE>");
  if (result.status !== 0) {
    fail("build", { name, assets, flags, command: `${BUN} compile bin/vmem.js ${[...flags, ...assets].join(" ")}`, status: result.status, output, checkAot },
      `bun compile (${name}) failed:\n${output}`);
  }
  const exe = join(runDir, "vmem");
  renameSync(join(buildDir, "vmem"), exe);
  rmSync(buildDir, { recursive: true, force: true });
  return { name, exe, bytes: statSync(exe).size, ms, status: result.status, output };
}

// The console surface has no CLI or MCP entry: src/ui/inbox.ts is reached only through the package's consolePlugin
// export, which the agent-console host loads. This entry calls the function that starts the worker, so the worker the
// assumption names is started by the code that starts it, in an executable moved away from its build tree.
const inboxProbe = join(stage, "inbox-probe.ts");
writeFileSync(inboxProbe, `
import { runInboxSource } from ${JSON.stringify(join(ROOT, "src", "ui", "inbox.ts"))};
const { result } = runInboxSource(process.argv[2] ?? "", { kind: "candidates" });
try {
  const page = await result;
  console.log(JSON.stringify({ ok: true, rows: page.items.length, more: page.more }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: String((error as Error)?.message ?? error).slice(0, 300) }));
}
`);
// Same stage rules as the measured build: compiled in a build tree, then moved out of it.
function buildInboxProbe(name: string, assets: string[]): string {
  const buildDir = join(stage, `build-inbox-${name}`), runDir = join(stage, `run-inbox-${name}`);
  mkdirSync(buildDir); mkdirSync(runDir);
  const result = sh([BUN, "compile", inboxProbe, ...assets, "--outfile", join(buildDir, "inbox-probe")], ROOT);
  if (result.status !== 0) {
    const output = (result.stdout + result.stderr).split(ROOT).join("<ROOT>");
    fail("build-inbox", { name, assets, status: result.status, output }, `bun compile (inbox ${name}) failed:\n${output}`);
  }
  const exe = join(runDir, "inbox-probe");
  renameSync(join(buildDir, "inbox-probe"), exe);
  rmSync(buildDir, { recursive: true, force: true });
  return exe;
}

type Variant = "jit" | "aot";
const VARIANTS: readonly Variant[] = ["jit", "aot"];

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

// AC2: run each source-assumption item through the built executable, in the stage, away from the build tree.
function probesOf(executable: string[], inboxArgv: string[], fx: Fixture, suffix: string): Probes {
  const run = (args: string[]) => sh([...executable, ...args], fx.work, fx.env);
  const statusCall = run(["status", "--json"]);
  const setup = run(["setup", "codex", "--json"]);
  const skills = run(["skills", "export", join(fx.root, `skills-${suffix}`), "--json"]);
  const spec = run(["spec", "create", `specs/${suffix}.md`, "--id", `${suffix}goal`, "--type", "goal", "--title", "AOT probe", "--source", "fixture", "--json"]);
  const inbox = sh([...inboxArgv, fx.state], fx.work, fx.env);
  let answer: { ok?: unknown; rows?: unknown; more?: unknown; error?: unknown } | undefined;
  try { answer = JSON.parse(inbox.stdout) as typeof answer; } catch { answer = undefined; }
  const started = answer?.ok === true;
  // A control that only the worker can answer: a home whose config cannot be parsed, so the error text is the worker's
  // own parser reporting from inside the worker, which no-empty-result path could produce.
  const corruptHome = join(fx.root, "inbox-corrupt");
  mkdirSync(corruptHome, { recursive: true });
  writeFileSync(join(corruptHome, "vmem.config.json"), "{");
  const control = sh([...inboxArgv, corruptHome], fx.work, fx.env);
  let controlAnswer: { ok?: unknown; error?: unknown } | undefined;
  try { controlAnswer = JSON.parse(control.stdout) as typeof controlAnswer; } catch { controlAnswer = undefined; }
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
    inbox: { status: inbox.status, started, rows: typeof answer?.rows === "number" ? answer.rows : null,
      more: typeof answer?.more === "number" ? answer.more : null,
      control: controlAnswer?.ok === false ? mask(String(controlAnswer.error ?? ""), fx) : "",
      error: started ? "" : mask(answer?.error === undefined ? inbox.stdout + inbox.stderr : String(answer.error), fx).slice(0, 300) },
  };
}

// AC2's outcome of each source assumption is decided by scripts/aot-record.ts, where --merge re-decides every row from
// the record's own probes, so a run and a merge cannot disagree about what a probe meant.
function assumptionRows(jit: Probes, plain: Probes, asset: Probes) {
  const rows = [
    { id: "amem-version", item: "agent-mem resolved at load: src/platform.ts:4 -> createRequire(import.meta.url).resolve(\"@staix/agent-mem/platform\") (src/amem/host-api.ts:18)",
      plain, asset, signal: "status --json agentMem.version",
      outcome: assumptionOutcome("amem-version", jit, plain, asset) },
    { id: "own-root-entry", item: "OWN_ROOT from import.meta.url: src/setup.ts:62 OWN_ROOT, :69 defaultEntry() writes the MCP entry",
      plain, asset, signal: "setup codex --json entry.args",
      outcome: assumptionOutcome("own-root-entry", jit, plain, asset) },
    { id: "own-root-console", item: "OWN_ROOT from import.meta.url: src/setup.ts:193 consoleManifest(), :203 plugin module path, hashed from disk",
      plain, asset, signal: "setup codex --json console.module",
      outcome: assumptionOutcome("own-root-console", jit, plain, asset) },
    { id: "package-root-skills", item: "PACKAGE_ROOT from import.meta.url: src/skills-install.ts:13 reads skills/ from disk",
      plain, asset, signal: "skills export --json actions",
      outcome: assumptionOutcome("package-root-skills", jit, plain, asset) },
    { id: "inbox-worker", item: "Worker URL from import.meta.url: src/ui/inbox.ts:55 starts inbox-worker.ts",
      plain, asset, signal: "compiled entry calling runInboxSource, plus a bad-config control answered inside the worker",
      outcome: assumptionOutcome("inbox-worker", jit, plain, asset) },
    { id: "spec-gitlink-worker", item: "self re-spawn with process.execPath and its own .ts path: src/spec-gitlinks.ts:63, reached by vmem spec create",
      plain, asset, signal: "spec create --json ok",
      outcome: assumptionOutcome("spec-gitlink-worker", jit, plain, asset) },
  ];
  // evidenceOf holds a merged record to ASSUMPTION_IDS, so a row added or dropped here stops the run rather than
  // producing a record the merge would refuse later with a message about ids instead of about the run.
  const ids = rows.map(row => row.id);
  if (ids.join("\n") !== ASSUMPTION_IDS.join("\n")) {
    throw new Error(`the assumption rows are ${ids.join(", ")} instead of ${ASSUMPTION_IDS.join(", ")}`);
  }
  return rows;
}

const bunVersion = sh([BUN, "--version"], ROOT).stdout.trim();
// A remote mirror carries no .git, so the caller names the commit there.
const commit = process.env.AOT_MEASURE_COMMIT ?? sh(["git", "rev-parse", "HEAD"], ROOT).stdout.trim();
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
const header = { schema: 1, issue: 453, measuredAt: new Date().toISOString(), platform: platform(), arch: arch(),
  cpus: cpus().length, kernel: release(), commit, version: pkg.version, bun: bunVersion, runs: RUNS, warmup: WARMUP,
  fixture: { kind: "synthetic", notes: PROBES ? 0 : NOTES, bodiesPrivate: false, generator: "scripts/aot-measure.ts, note recipe from scripts/release-performance.ts" },
  variants: { jit: "bun --smol bin/vmem.js (the shebang's command)", aot: "bun compile bin/vmem.js, moved out of its build tree" } };

// AC1 asks a blocker to be classified and AC4 a failing call to be named. Both are answers a run gives by stopping, so
// a stage that stops the run writes what it observed before it throws: the failure is recorded, not only printed.
function fail(stage: string, detail: Record<string, unknown>, message: string): never {
  writeReceipt(OUT, { ...header, failure: { stage, at: new Date().toISOString(), ...detail } });
  throw new Error(message);
}

// The dispatch comes before the measurement's own steps, so --check never runs the checker or the timing loop.
if (CHECK) {
  await checkMode();
  process.exit(0);
}
const check = readCheck();
checkAot = check;
const plain = buildExecutable("plain", []);
const asset = buildExecutable("asset", ["--asset", "skills"]);
AOT_EXE = plain.exe;
const fixtures = { jit: fixture("jit", !PROBES), aot: fixture("aot", !PROBES) } as const;

function brief(row: { id: string }, probes: Probes): string {
  if (row.id === "amem-version") return `agentMem ${String(probes.statusCall.agentMem)} (exit ${String(probes.statusCall.status)})`;
  if (row.id === "own-root-entry") return `${String(probes.setup.entryCommand)} ${JSON.stringify(probes.setup.entryArgs)}`;
  if (row.id === "own-root-console") return `${String(probes.setup.consoleModule)} (${String(probes.setup.consoleChange)})`;
  if (row.id === "package-root-skills") return `${probes.skills.install} installed, ${probes.skills.refused} refused`;
  if (row.id === "inbox-worker") return probes.inbox.started
    ? `worker started, ${String(probes.inbox.rows)} rows, more ${String(probes.inbox.more)}; bad-config control: ${probes.inbox.control || "no error"}`
    : `worker did not start (exit ${String(probes.inbox.status)}): ${probes.inbox.error}`;
  return `exit ${String(probes.spec.status)}, ok ${String(probes.spec.ok)} ${probes.spec.codes.length ? probes.spec.codes.join(",") : ""}`.trim();
}

// AC1 and AC2 stay in one place because both are decided by running the built executable in the stage.
function probeReport() {
  const jitProbes = probesOf(command("jit"), [BUN, "--no-env-file", inboxProbe], fixtures.jit, "jit");
  const inboxPlain = buildInboxProbe("plain", []), inboxAsset = buildInboxProbe("asset", ["--asset", "skills"]);
  const plainProbes = probesOf([plain.exe], [inboxPlain], fixtures.aot, "plain");
  const assetProbes = probesOf([asset.exe], [inboxAsset], fixtures.aot, "asset");
  const assumptions = assumptionRows(jitProbes, plainProbes, assetProbes);
  const lines = [`### ${platform()} ${arch()} build and source-assumption probes`, "",
    `- commit \`${commit}\` (vault-mem ${pkg.version}), Bun ${bunVersion}`, "",
    "| AOT finding | count | files | class |", "|---|---|---|---|",
    ...check.findings.map(finding => `| \`${finding.code}\` ${finding.severity} | ${finding.count} | ${finding.files.length ? finding.files.map(file => `\`${file}\``).join(", ") : "-"} | ${finding.class} |`),
    "", `\`bun check --aot\` exited ${check.status}; \`bun compile\` exited ${plain.status} at ${(plain.bytes / 1e6).toFixed(1)} MB` +
      ` and the \`--asset skills\` build ${asset.status} at ${(asset.bytes / 1e6).toFixed(1)} MB.`, "",
    "| assumption | plain build | `--asset skills` | outcome |", "|---|---|---|---|",
    ...assumptions.map(row => `| ${row.id} | ${brief(row, plainProbes)} | ${brief(row, assetProbes)} | ${row.outcome} |`)];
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
function differences(jit: Observation, aot: Observation): string[] {
  const parts: string[] = [];
  if (jit.status !== aot.status) parts.push(`exit ${jit.status} vs ${aot.status}`);
  if (jit.stdout !== aot.stdout) parts.push("stdout differs");
  if (jit.stderr !== aot.stderr) parts.push("stderr differs");
  if (JSON.stringify(jit.written) !== JSON.stringify(aot.written)) parts.push(`files written differ: ${[...new Set([...jit.written, ...aot.written])]
    .filter(item => !(jit.written.includes(item) && aot.written.includes(item))).slice(0, 3).join(", ")}`);
  return parts;
}
/** The first line that differs, clipped, so a drift entry names what changed and not only that something did. */
function firstDifferingLine(jit: string, aot: string): string {
  const left = jit.split("\n"), right = aot.split("\n");
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const a = left[index], b = right[index];
    if (a !== b) return `first differing line: jit ${JSON.stringify((a ?? "<absent>").slice(0, 200))} vs aot ${JSON.stringify((b ?? "<absent>").slice(0, 200))}`;
  }
  return "";
}
function describeDifference(jit: Observation, aot: Observation): string {
  const parts = differences(jit, aot);
  const pair = jit.stdout !== aot.stdout ? [jit.stdout, aot.stdout] : jit.stderr !== aot.stderr ? [jit.stderr, aot.stderr] : undefined;
  const line = pair ? firstDifferingLine(pair[0]!, pair[1]!) : "";
  return [...parts, ...(line ? [line] : [])].join("; ");
}

// --check's one MCP claim is the tool table the release advertises, read straight off the server: initialize,
// `tools/list`, then stdin closed. Nothing here is timed, so the measurement's session -- with its warm-up calls and
// its RSS sampling -- stays the only place a session is measured.
async function mcpToolsList(variant: Variant, fx: Fixture): Promise<{ status: number | null; tools: string; stderr: string }> {
  const proc = spawn([...command(variant), "mcp"], { cwd: fx.work, env: fx.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stderrText = new Response(proc.stderr).text();
  const reader = proc.stdout.getReader(), decoder = new TextDecoder();
  let buffer = "";
  type Message = { id?: number; result?: Record<string, unknown>; error?: unknown };
  // The answers arrive in the order they were asked for and nothing else does, so one reader hands them back in turn.
  // Each one is matched to the id it was asked under: a server that answered another request would otherwise pass the
  // comparison with a table it was never asked for.
  const answer = async (method: string, id: number): Promise<Message> => {
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as Message;
        if (typeof message.id === "number") {
          if (message.id !== id) throw new Error(`vmem mcp (${variant}) answered id ${String(message.id)} while ${method} was pending as id ${String(id)}`);
          return message;
        }
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error(`vmem mcp (${variant}) closed stdout before answering ${method}`);
      buffer += decoder.decode(value);
    }
  };
  const send = (message: object) => { proc.stdin.write(JSON.stringify(message) + "\n"); proc.stdin.flush(); };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stall = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { proc.kill(); reject(new Error(`vmem mcp (${variant}) answered no tools/list in 30 s`)); }, 30_000);
  });
  try {
    const listed = await Promise.race([(async () => {
      send({ jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "aot-check", version: "1" } } });
      const ready = await answer("initialize", 1);
      if (ready.error !== undefined || typeof ready.result?.protocolVersion !== "string") {
        throw new Error(`vmem mcp (${variant}) refused initialize: ${JSON.stringify(ready).slice(0, 300)}`);
      }
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const table = await answer("tools/list", 2);
      if (table.error !== undefined || !Array.isArray(table.result?.tools)) {
        throw new Error(`vmem mcp (${variant}) listed no tools: ${JSON.stringify(table).slice(0, 300)}`);
      }
      return JSON.stringify(table.result.tools);
    })(), stall]).finally(() => clearTimeout(timer));
    proc.stdin.end();
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const status = await Promise.race([proc.exited, new Promise<never>((_, reject) => {
      exitTimer = setTimeout(() => reject(new Error(`vmem mcp (${variant}) did not exit within 10 s of stdin closing`)), 10_000);
    })]).finally(() => clearTimeout(exitTimer));
    return { status, tools: listed, stderr: mask(await stderrText, fx) };
  } finally {
    if (proc.exitCode === null) { proc.kill(); await proc.exited; }
  }
}

interface Check { operation: string; same: boolean; detail?: string }
// --check is the release job's equivalence gate: one build with the flags the release ships, moved out of its build
// tree, compared with the JIT entry on the calls #453 names, on `skills export` file by file and on the MCP tool table,
// and on the spec gitlink scan the compiled entry answers by re-spawning itself. It times nothing, so the whole
// comparison fits a CI job, and it exits nonzero naming every operation that differed.
async function checkMode(): Promise<void> {
  const checks: Check[] = [];
  const verdict = (operation: string, same: boolean, detail = ""): void => {
    checks.push({ operation, same, ...(same ? {} : { detail }) });
  };
  let built: { bytes: number; exe: string } | undefined;
  try {
    // AC7: the checker's reading is the record's evidence in a measurement, so the release check takes it too and puts
    // it in its one receipt, classified from both streams, instead of timing a build nobody diagnosed.
    const checked = readCheck();
    checkAot = checked;
    // A diagnostic `bun check --aot` refuses to build on is exactly what this job must not call a passing build, and a
    // code with no class is a diagnostic this job cannot report, so both fail the row. The reading is kept either way:
    // the receipt carries the raw output and the table prints its rows, and the run ends nonzero on its own total.
    verdict("bun check --aot classes every finding and exits 0", checked.status === 0 && checked.unclassified.length === 0,
      [checked.status === 0 ? "" : `bun check exited ${String(checked.status)}`,
        checked.unclassified.length === 0 ? "" :
          `${checked.unclassified.join(", ")} has no class; add each code to CHECK_CLASS in scripts/aot-record.ts, then rerun`]
        .filter(part => part !== "").join("; "));
    built = buildExecutable("check", ["--asset", "skills"], ["--aot"]);
    AOT_EXE = built.exe;
    const pairs = { jit: fixture("jit", true), aot: fixture("aot", true) };
    // The measurement's equivalence core without its probe: one call per arm in the same order, on two fixtures built
    // identically, comparing exit status, masked stdout and stderr, and the vault and state files the call wrote.
    const observe = (variant: Variant, args: string[]): Observation => {
      const fx = pairs[variant], before = snapshot(fx);
      const result = sh([...command(variant), ...args], fx.work, fx.env);
      return { status: result.status, stdout: dropVolatile(mask(result.stdout, fx)), stderr: mask(result.stderr, fx),
        written: changes(before, snapshot(fx)) };
    };
    const observed = new Map<string, Record<Variant, Observation>>();
    // The note the one write in the list patches, read before any call: the proof below compares the receipt with the
    // bytes on disk, so the text the patch started from is part of the evidence.
    const patchArgs = EQUIVALENCE_CALLS.find(args => args[0] === "patch")!;
    const note = patchArgs[2]!, noteRel = `notes/${note}.md`;
    const noteFile = (variant: Variant) => join(pairs[variant].vault, noteRel);
    const flag = (name: string) => patchArgs[patchArgs.indexOf(name) + 1]!;
    const noteBefore = { jit: readFileSync(noteFile("jit"), "utf8"), aot: readFileSync(noteFile("aot"), "utf8") };
    for (const args of EQUIVALENCE_CALLS) {
      const jit = observe("jit", args), aot = observe("aot", args);
      observed.set(args.join(" "), { jit, aot });
      verdict(args.join(" "), differences(jit, aot).length === 0, describeDifference(jit, aot));
    }
    // A read both entries fail the same way compares equal and proves nothing, so every read call must have exited 0 in
    // both arms, and the two that report counts must report the fixture's: hits from `search`, and the 5,000 notes.
    const reads = EQUIVALENCE_CALLS.filter(args => args[0] !== "patch").map(args => args.join(" "));
    const failedReads = reads.flatMap(call => VARIANTS.filter(variant => observed.get(call)![variant].status !== 0)
      .map(variant => `${call} (${variant}) exited ${String(observed.get(call)![variant].status)}`));
    verdict("every read call exits 0 in both entries", failedReads.length === 0, failedReads.slice(0, 3).join("; "));
    const hits = (variant: Variant): number => {
      try {
        const value = JSON.parse(observed.get("search bench marker0007 --limit 10 --json")![variant].stdout) as unknown;
        return Array.isArray(value) ? value.length : -1;
      } catch { return -1; }
    };
    verdict("search returns hits from both entries", hits("jit") > 0 && hits("jit") === hits("aot"),
      `jit ${String(hits("jit"))} hit(s), aot ${String(hits("aot"))} hit(s)`);
    const counted = (variant: Variant) => pick(observed.get("stats bench --json")![variant].stdout, "notes", "total");
    verdict("stats counts the fixture's notes in both entries", counted("jit") === NOTES && counted("aot") === NOTES,
      `jit ${String(counted("jit"))}, aot ${String(counted("aot"))}`);
    // The list holds exactly one write, and two arms that both refused it would compare equal and prove nothing: each
    // arm's own receipt must say the patch applied to the note the call names, and the fixture must show that note changed.
    const wrote = (variant: Variant): string | undefined => {
      const observation = observed.get(patchArgs.join(" "))![variant];
      if (observation.status !== 0) return `${variant} exited ${String(observation.status)}: ${observation.stderr.slice(0, 200)}`;
      let receipt: { ok?: unknown; applied?: unknown; changes?: { path?: unknown; beforeSha?: unknown; sha256?: unknown }[] };
      try {
        receipt = JSON.parse(observation.stdout) as typeof receipt;
      } catch { return `${variant} printed no patch receipt`; }
      // The receipt is held to the worktree, not to words in it: exactly one row must name the note, its beforeSha must
      // be the hash of the text read before the call and its sha256 the hash of the text now, and the note must have
      // gone from the patch's own old string to its new one. A suffix match on the marker alone accepted a receipt
      // describing another file, a deletion or a write whose bytes the receipt never described.
      const text = readFileSync(noteFile(variant), "utf8");
      const before = createHash("sha256").update(noteBefore[variant]).digest("hex");
      const after = createHash("sha256").update(text).digest("hex");
      const rows = (Array.isArray(receipt.changes) ? receipt.changes : []).filter(row => row.path === noteRel);
      const edited = rows.length === 1 ? rows[0] : undefined;
      if (receipt.ok !== true || receipt.applied !== true || edited === undefined || edited.beforeSha !== before ||
        edited.sha256 !== after || before === after) {
        return `${variant} did not apply the patch to ${noteRel}: ${observation.stdout.slice(0, 200)}`;
      }
      if (!noteBefore[variant].includes(flag("--old")) || !text.includes(flag("--new"))) {
        return `${variant} wrote ${noteRel} without the patch's own old and new strings`;
      }
      const row = observation.written.find(entry => entry.startsWith(`${mask(noteFile(variant), pairs[variant])}=`));
      if (row === undefined) return `${variant} changed no file for ${noteRel} in its own listing`;
      if (row.endsWith("=removed")) return `${variant} removed ${noteRel} instead of rewriting it`;
      return undefined;
    };
    const refusals = VARIANTS.map(wrote).filter((reason): reason is string => reason !== undefined);
    verdict(`patch applies to ${note} in both entries`, refusals.length === 0, refusals.join("; "));
    // `skills export` is compared on unmasked bytes file by file: the mask absorbs fixture paths and times, and a file
    // whose bytes the mask would hide is exactly the difference this step exists to find.
    const exported = (variant: Variant) => {
      const fx = pairs[variant], dir = join(fx.root, "skills-export"), files = new Map<string, string>();
      const result = sh([...command(variant), "skills", "export", dir, "--json"], fx.work, fx.env);
      const walk = (base: string) => {
        for (const entry of readdirSync(base, { withFileTypes: true })) {
          const path = join(base, entry.name);
          if (entry.isDirectory()) walk(path);
          else if (entry.isFile()) files.set(path.slice(dir.length + 1), createHash("sha256").update(readFileSync(path)).digest("hex"));
        }
      };
      if (existsSync(dir)) walk(dir);
      return { status: result.status, installed: countActions(mask(result.stdout, fx), "change").install, files };
    };
    const skills = { jit: exported("jit"), aot: exported("aot") };
    const skillDiff = [
      ...[...skills.jit.files.keys()].filter(name => skills.aot.files.get(name) !== skills.jit.files.get(name)).map(name => `${name} differs or is missing`),
      ...[...skills.aot.files.keys()].filter(name => !skills.jit.files.has(name)).map(name => `${name} is not in the JIT export`),
    ];
    verdict("skills export", skills.jit.status === skills.aot.status && skillDiff.length === 0,
      [`exit ${String(skills.jit.status)} vs ${String(skills.aot.status)}`, ...skillDiff.slice(0, 3)].join("; "));
    // An export both entries refuse would compare equal and prove nothing, so the install count is checked as well.
    verdict("skills export installs the same skills from both entries",
      skills.jit.installed > 0 && skills.jit.installed === skills.aot.installed,
      `jit installed ${String(skills.jit.installed)}, aot installed ${String(skills.aot.installed)}`);
    const tools = { jit: await mcpToolsList("jit", pairs.jit), aot: await mcpToolsList("aot", pairs.aot) };
    // Two servers that both failed to start print the same empty table and compare equal, so both exits are held to 0.
    verdict("mcp tools/list",
      tools.jit.status === 0 && tools.aot.status === 0 && tools.jit.tools === tools.aot.tools && tools.jit.stderr === tools.aot.stderr,
      [`exit ${String(tools.jit.status)} vs ${String(tools.aot.status)}`, tools.jit.tools === tools.aot.tools ? "" : "the tool tables differ",
        tools.jit.stderr === tools.aot.stderr ? "" : "stderr differs"].filter(part => part !== "").join("; "));
    // The gitlink scan: `sub` becomes a submodule gitlink in the fixture repository, so a spec created beneath it must be
    // refused by the guard the compiled entry re-spawns itself for, while one created beside it must be written. Each arm
    // must show that shape, and the two arms must agree on every call's own output and on what they wrote. The refusal is
    // the guard's word, so the worktree is read too: the spec beside the gitlink must be on disk carrying the id it was
    // asked for, and nothing may sit under the gitlink after either call, not only after the one meant to be refused.
    const tree = (fx: Fixture): string[] => {
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === ".git") continue;
          const path = join(dir, entry.name);
          if (entry.isDirectory()) walk(path);
          else files.push(path.slice(fx.repo.length + 1));
        }
      };
      walk(fx.repo);
      return files.sort();
    };
    const scan = (variant: Variant) => {
      const fx = pairs[variant];
      const git = (...args: string[]) => sh(["git", ...args], fx.repo, fx.env);
      const added = git("update-index", "--add", "--cacheinfo", "160000", git("rev-parse", "HEAD").stdout.trim(), "sub");
      if (added.status !== 0) throw new Error(`${variant} fixture could not gain a gitlink: ${added.stderr}`);
      // One call, one observation: its own exit, its own streams and its own files. Folding the three calls into one blob
      // let a difference in the refused call hide behind the allowed call's output, and a repository the vault snapshot
      // never walks left every file the calls wrote there outside the evidence.
      const call = (path: string, id: string): { observation: Observation; repo: string[] } => {
        const repoBefore = tree(fx), before = snapshot(fx);
        const result = sh([...command(variant), "spec", "create", path, "--id", id, "--type", "goal",
          "--title", "Gitlink check", "--source", "fixture", "--json"], fx.work, fx.env);
        const repo = tree(fx);
        return { repo, observation: { status: result.status, stdout: mask(result.stdout, fx), stderr: mask(result.stderr, fx),
          written: [...changes(before, snapshot(fx)), ...repo.filter(name => !repoBefore.includes(name)).map(name => `repo/${name}`)] } };
      };
      const crossed = call("sub/check.md", "subcheck");
      const allowed = call("local/check.md", "localcheck");
      // The id is the file's own claim: a call can print `changed: true` and write nothing, or write some other spec.
      const beside = join(fx.repo, "local", "check.md");
      const body = existsSync(beside) ? readFileSync(beside, "utf8") : "";
      // The frontmatter is emitted with JSON-quoted keys, so the id line reads `"id": "localcheck"`.
      const declared = /(?:^|\n)"?id"?: "?([^"\n]+?)"?\n/.exec(body)?.[1];
      const written = (): string | undefined => {
        if (allowed.observation.status !== 0)
          return `${variant} exited ${String(allowed.observation.status)} on the create beside the gitlink: ` +
            (allowed.observation.stdout + allowed.observation.stderr).slice(0, 200);
        if (pick(allowed.observation.stdout, "changed") !== true)
          return `${variant} printed no changed: true for the create beside the gitlink: ${allowed.observation.stdout.slice(0, 200)}`;
        if (!existsSync(beside)) return `${variant} wrote no ${beside.slice(fx.repo.length + 1)} in its own repository`;
        if (declared !== "localcheck")
          return `${variant} wrote ${beside.slice(fx.repo.length + 1)} with id ${String(declared)} instead of localcheck`;
        return undefined;
      };
      // Each entry reaches its worker its own way: the compiled build re-executes itself with a flag (bin/vmem.js:8),
      // the JIT entry re-executes the module by path (src/spec-gitlinks.ts:63, whose import.meta.main runs the worker).
      const worker = variant === "aot" ? [...command(variant), "--vmem-spec-gitlinks", fx.repo]
        : [BUN, join(ROOT, "src", "spec-gitlinks.ts"), fx.repo];
      const beforeWorker = snapshot(fx);
      const respawn = spawnSync(worker,
        { cwd: fx.work, env: fx.env, stdin: Buffer.from("not JSON"), stdout: "pipe", stderr: "pipe" });
      const respawned: Observation = { status: respawn.exitCode, stdout: mask(respawn.stdout.toString(), fx),
        stderr: mask(respawn.stderr.toString(), fx), written: changes(beforeWorker, snapshot(fx)) };
      return {
        crossed: crossed.observation, allowed: allowed.observation, respawned,
        refused: crossed.observation.status === 1 &&
          /crosses or aliases a submodule gitlink/.test(crossed.observation.stdout + crossed.observation.stderr),
        written: written(),
        respawn: respawn.exitCode === 1 && pick(respawned.stdout, "code") === "IO",
        underGitlink: allowed.repo.filter(name => name === "sub" || name.startsWith("sub/")),
      };
    };
    const scans = { jit: scan("jit"), aot: scan("aot") };
    const both = (one: (arm: typeof scans.jit) => boolean) => one(scans.jit) && one(scans.aot);
    verdict("a spec beneath a gitlink is refused by both entries", both(arm => arm.refused),
      `jit ${String(scans.jit.refused)}, aot ${String(scans.aot.refused)}`);
    verdict("nothing is written beneath a gitlink in both entries", both(arm => arm.underGitlink.length === 0),
      `jit wrote ${scans.jit.underGitlink.join(", ") || "nothing"}, aot wrote ${scans.aot.underGitlink.join(", ") || "nothing"}`);
    verdict("a spec beside a gitlink is written by both entries", both(arm => arm.written === undefined),
      [scans.jit.written, scans.aot.written].filter((reason): reason is string => reason !== undefined).join("; "));
    verdict("the gitlink scan worker refuses malformed input in both entries", both(arm => arm.respawn),
      `jit ${String(scans.jit.respawn)}, aot ${String(scans.aot.respawn)}`);
    // Three calls, three comparisons: the arms must agree on the refused create, on the allowed one and on the worker.
    for (const [label, field] of [["the crossed create", "crossed"], ["the allowed create", "allowed"],
      ["the worker", "respawned"]] as const) {
      verdict(`spec gitlink scan: ${label}`, differences(scans.jit[field], scans.aot[field]).length === 0,
        describeDifference(scans.jit[field], scans.aot[field]));
    }
  } catch (error) {
    // A probe that threw would otherwise take every comparison already made and the receipt carrying them with it, so the
    // error becomes one more failing row and the receipt is written around it.
    verdict("the check ran to completion", false, error instanceof Error ? error.message : String(error));
  }
  const failures = checks.filter(check => !check.same);
  writeReceipt(OUT, { schema: 1, issue: 455, checkedAt: new Date().toISOString(), platform: platform(), arch: arch(),
    commit, version: pkg.version, bun: bunVersion,
    build: { flags: ["--aot", "--asset", "skills"], ...(built ? { bytes: built.bytes } : {}) }, checkAot, checks });
  // AC7 asks the receipt and this table to show the stderr rows classified, not only counted, so each finding is a row
  // of its own beneath the comparisons with the class it was given.
  console.log([`AOT --check on ${platform()} ${arch()}: ${checks.length - failures.length} of ${checks.length} comparisons same`,
    ...checks.map(check => `${check.same ? "same   " : "DIFFERS"} ${check.operation}${check.same ? "" : `: ${check.detail}`}`),
    ...(checkAot?.findings ?? []).map(row => `check    ${row.code} ${row.class} x${String(row.count)} ${row.files.join(", ") || "no file"}`)].join("\n"));
  if (existsSync(join(ROOT, "vmem"))) throw new Error("a compiled executable appeared in the package root");
  if (failures.length) {
    throw new Error(`--check found ${failures.length} difference(s) between the AOT build and the JIT entry:\n` +
      failures.map(check => `- ${check.operation}: ${check.detail}`).join("\n"));
  }
}

const equivalence: { call: string; same: boolean; detail?: string }[] = [];
for (const args of EQUIVALENCE_CALLS) {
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
if (OPS.map(op => op.name).join("\n") !== TIMED_OPS.join("\n")) throw new Error("OPS and TIMED_OPS disagree");
if (OPS.filter(op => op.gated).map(op => op.name).join("\n") !== GATED_OPS.join("\n")) throw new Error("OPS and GATED_OPS disagree");
const samples: Record<string, Record<Variant, Sample[]>> = {};
const drift: string[] = [];
const shown = (text: string) => text.split(ROOT).join("<ROOT>").split(stage).join("<STAGE>");
for (const op of OPS) {
  samples[op.name] = { jit: [], aot: [] };
  const reference: Partial<Record<Variant, string>> = {};
  for (let index = 0; index < WARMUP + RUNS; index++) {
    const ids = new Map<Variant, string>(), seen = new Map<Variant, Observation>();
    for (const variant of index % 2 === 0 ? VARIANTS : [...VARIANTS].reverse()) {
      const { sample, obs } = measure(variant, fixtures[variant], op.args(index));
      const call = { op: op.name, run: index, variant, command: shown([...command(variant), ...op.args(index)].join(" ")),
        status: obs.status, stdout: obs.stdout, stderr: obs.stderr, written: obs.written, equivalence, samples };
      if (obs.status !== 0) fail("timed", call, `timed op ${op.name} (${variant}) exited ${obs.status}: ${obs.stderr.slice(0, 300)}`);
      if (op.name === "stats --json" && pick(obs.stdout, "notes", "total") !== NOTES) fail("timed", call, `timed op stats saw the wrong note count`);
      // `search --json` prints the hit array itself, not an object around it. A zero-exit search can still print
      // something that is not JSON, and that is a failed call like any other, so it takes the receipt route through
      // fail() instead of throwing past it.
      if (op.name === "search --json") {
        let hits: unknown;
        try {
          hits = JSON.parse(obs.stdout) as unknown;
        } catch {
          fail("timed", call, `timed op search printed no JSON: ${obs.stdout.slice(0, 300)}`);
        }
        if (!Array.isArray(hits) || hits.length === 0) fail("timed", call, `timed op search saw no hits`);
      }
      // A read op must repeat itself; a write op changes one fresh note per round, so only the round is comparable.
      const key = `${obs.status}\n${obs.stdout}\n${obs.stderr}\n${obs.written.join("\n")}`;
      if (!op.stateful) {
        reference[variant] ??= key;
        if (reference[variant] !== key) drift.push(`${op.name} ${variant} run ${index} drifted`);
      }
      ids.set(variant, key);
      seen.set(variant, obs);
      if (index >= WARMUP) samples[op.name]![variant].push(sample);
    }
    if (ids.get("jit") !== ids.get("aot")) drift.push(`${op.name} run ${index}: jit and aot differ (${describeDifference(seen.get("jit")!, seen.get("aot")!)})`);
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
    const session = await runMcp(variant, fixtures[variant]).catch(error => fail("mcp",
      { run: index, variant, sessions, mcpDrift }, error instanceof Error ? error.message : String(error)));
    const key = sessionKey(session);
    keys.set(variant, key);
    mcpReference[variant] ??= key;
    if (mcpReference[variant] !== key) mcpDrift.push(`mcp ${variant} run ${index} drifted`);
    if (session.written.length) mcpDrift.push(`mcp ${variant} run ${index} wrote ${session.written.join(",")}`);
    if (index >= WARMUP) sessions[variant].push(session);
  }
  if (keys.get("jit") !== keys.get("aot")) mcpDrift.push(`mcp run ${index}: jit and aot stdout differ`);
}

// AC5 and AC3: the gate and the statistics, from the one derivation --merge also applies to a record it is given.
const { gate, summary } = derive(samples, sessions);
const startChange = gate["mcp start to tools/list"]!.changePct;
// #453's Decisions define the gate as performance plus equivalence: a timing win beside a call that no longer behaves
// the same is not the gate met, so the equivalence verdict is stated with it and carried by the receipt.
const equivalenceHolds = equivalence.every(row => row.same) && drift.length === 0 && mcpDrift.length === 0;
const gateVerdict = GATE_VERDICT_OPS.every(op => gate[op]!.met === true) && equivalenceHolds;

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
  mcpRow(`\`vmem_search\` ms (first ${MCP_WARMUP} calls excluded, ${MCP_CALLS} per session)`, session => pct(session.searchMs, 50)),
  "", `MCP start to \`tools/list\` p50 change ${startChange.toFixed(0)}%: ${gate["mcp start to tools/list"]!.met ? "met" : "not met"}.`,
  `Gate as #453's Decisions define it (p50 wall on the gated operations and MCP start, plus equivalence): ${gateVerdict ? "met" : "not met"}.`);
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
writeReceipt(OUT, { ...header, ...probes.body, summary, samples, equivalence, gate, drift, mcpDrift,
  gateBasis: "p50 wall on the gated operations and MCP start to tools/list, plus equivalence",
  equivalenceHolds,
  mcpSessions: { jit: sessions.jit.map(receiptSession), aot: sessions.aot.map(receiptSession) } });
if (existsSync(join(ROOT, "vmem"))) throw new Error("a compiled executable appeared in the package root");
