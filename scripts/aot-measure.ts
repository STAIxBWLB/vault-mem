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
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync,
  readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ASSUMPTION_IDS, EQUIVALENCE_CALLS, GATED_OPS, GATE_VERDICT_OPS, MCP_CALLS, MCP_SEARCH_LIMIT, MCP_WARMUP,
  MIN_RUNS, TIMED_OPS, assumptionOutcome, blankCheckOutput, callEnd, changes, classifyCheck, decodeText, derive, frameProblem,
  howEnded, initializeProblem, maskText, mergeRecords, pct, readPlatformRecord,
  type CheckFinding, type PlatformRecord, type Probes, type Sample } from "./aot-record.ts";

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
// test/compiled-workers.ts compiles these two entries into one executable, the pairing src/ui/inbox.ts:55 needs for the
// worker it starts, so --check builds the same pair: a check over bin/vmem.js alone would pass a tree in which the inbox
// worker does not compile into the binary. That covers compilation only; whether the moved worker starts belongs to
// that probe, which no workflow runs at this head.
const CHECK_ENTRIES = ["bin/vmem.js", "src/ui/inbox-worker.ts"];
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

// A synchronous call has no deadline of its own, so every probe --check runs gets one: a wedged call then becomes a named
// failing row -- `did not exit (signal SIGKILL, 60 s deadline)` -- instead of a job that never finishes, and the receipt
// that records it is still written.
const CHECKER_DEADLINE_MS = 180_000, CALL_DEADLINE_MS = 60_000, BUILD_DEADLINE_MS = 300_000;
// Every synchronous call carries its own end reading: the deadline it ran past, and the status `callEnd` derives from
// Bun's exit code and timeout flag together.
function sh(command: string[], cwd: string, env: Record<string, string> = process.env as Record<string, string>, deadline?: number) {
  const result = spawnSync(command, { cwd, env, stdout: "pipe", stderr: "pipe",
    ...(deadline === undefined ? {} : { timeout: deadline, killSignal: "SIGKILL" as const }) });
  return { ...callEnd(result), deadline, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}
// --check builds two fixtures, and its first work is their git, `vaults add`, `rebuild` and `specs add` calls, so those
// take the same call deadline as its probes: a wedged one becomes a named failure instead of a job that never reaches a build.
function must(command: string[], cwd: string, env?: Record<string, string>): string {
  const result = sh(command, cwd, env, CHECK ? CALL_DEADLINE_MS : undefined);
  if (result.status !== 0) throw new Error(`${command.join(" ")} ${howEnded(result)}: ${result.stderr}`);
  return result.stdout;
}
function hostGit(): string {
  const found = sh(["/bin/sh", "-c", "command -v git"], ROOT).stdout.trim();
  if (!found.startsWith("/")) throw new Error("git is not on PATH");
  return found;
}

interface CheckReading {
  status: number | null; exit: number; findings: CheckFinding[]; output: string; totalLines: number;
  unclassified: string[]; blank: boolean; ended: string;
}
// AC1 asks what `bun check --aot` says about the entry point, and AC7 asks the record to keep the output that says it.
// Both readings live in scripts/aot-record.ts, so this run, --merge and the tests classify one text with one table.
function readCheck(): CheckReading {
  // The checker reads the whole entry, so it gets the longest bound: a killed check is a named failing row, not a job
  // that never finishes.
  const result = sh([BUN, "check", "--aot", "--no-pretty", "bin/vmem.js"], ROOT, undefined,
    CHECK ? CHECKER_DEADLINE_MS : undefined);
  // The checker splits across both streams: the located TS diagnostics arrive on stdout and the `AOT:` operand lines on
  // stderr, so the text a record stores is the concatenation and every count is a count of lines in it.
  const output = result.stdout + result.stderr;
  const read = (text: string): CheckReading => {
    // The record stores this text with the checkout root replaced by `<ROOT>`, and --merge re-derives the findings from
    // what the record stores: classifying the raw text first left absolute paths in `files` and `example`, so a
    // diagnostic naming the root failed the producer's own validation. The reading is taken from the storable text.
    const storable = text.split(ROOT).join("<ROOT>");
    const { findings, totalLines } = classifyCheck(storable);
    // AC1 classes every finding, so a diagnostic this table does not know is a failure instead of a row shipped as
    // "unclassified": a receipt that named neither class would answer a different question.
    return { status: result.status, exit: result.status === 0 ? 0 : 1, findings, output: storable, totalLines,
      unclassified: findings.filter(finding => finding.class === "unclassified").map(finding => finding.code),
      blank: blankCheckOutput(storable), ended: howEnded(result) };
  };
  const reading = read(output);
  if (reading.blank) {
    // A checker that printed nothing and a lost transcript read the same, and evidenceOf refuses both. A measurement
    // stops here rather than writing a record its own merge would refuse; --check keeps the empty reading, so its
    // receipt still says the command ran and printed nothing, and its classification row fails on it below instead of
    // passing on an empty list of unclassified findings.
    if (CHECK) return reading;
    fail("check-aot", { checkAot: reading },
      `bun check --aot ${reading.ended} and printed nothing on either stream, so there is no classification to record; ` +
      "run `bun check --aot bin/vmem.js` by hand to see what the checker prints, then measure again");
  }
  // A measurement records the reading and stops on it. --check keeps the same reading for its receipt and its table --
  // AC7 asks that run to show the stderr rows classified -- and reports the code as a failing row, so the remaining
  // comparisons and the evidence for them are still produced before the run ends nonzero.
  if (reading.unclassified.length && !CHECK) {
    fail("check-aot", { checkAot: reading },
      `bun check --aot reported ${reading.unclassified.join(", ")}, which has no class; add each code to CHECK_CLASS in ` +
      "scripts/aot-record.ts with the class it belongs to, then rerun so the record can classify it");
  }
  // The class "blocks" is measured, not judged: the build below fails or it does not.
  return reading;
}

// T2: build in the stage, then move the executable away from its build tree. Two builds: the plain one the timing
// uses, and one with the asset flag AC1 names.
// A failed build writes its receipt before the run's own check has been read only in --check, which builds first.
let checkAot: ReturnType<typeof readCheck> | undefined;
function buildExecutable(name: string, assets: string[], flags: string[] = [], entries: string[] = ["bin/vmem.js"]): { name: string; exe: string; bytes: number; ms: number; status: number | null; output: string } {
  const buildDir = join(stage, `build-${name}`), runDir = join(stage, `run-${name}`);
  mkdirSync(buildDir); mkdirSync(runDir);
  const start = performance.now();
  // --check's one build is bounded like its probes, so a wedged compile is a failing row with its end in the message.
  const result = sh([BUN, "compile", ...entries, ...flags, ...assets, "--outfile", join(buildDir, "vmem")], ROOT,
    undefined, CHECK ? BUILD_DEADLINE_MS : undefined);
  const ms = performance.now() - start;
  const output = (result.stdout + result.stderr).split(ROOT).join("<ROOT>").split(stage).join("<STAGE>");
  if (result.status !== 0) {
    fail("build", { name, assets, flags, entries, command: `${BUN} compile ${[...entries, ...flags, ...assets].join(" ")}`, status: result.status, output, checkAot },
      `bun compile (${name}) ${howEnded(result)}:\n${output}`);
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
  const result = sh([BUN, "compile", inboxProbe, ...assets, "--outfile", join(buildDir, "inbox-probe")], ROOT,
    undefined, CHECK ? BUILD_DEADLINE_MS : undefined);
  if (result.status !== 0) {
    const output = (result.stdout + result.stderr).split(ROOT).join("<ROOT>");
    fail("build-inbox", { name, assets, status: result.status, output },
      `bun compile (inbox ${name}) ${howEnded(result)}:\n${output}`);
  }
  const exe = join(runDir, "inbox-probe");
  renameSync(join(buildDir, "inbox-probe"), exe);
  rmSync(buildDir, { recursive: true, force: true });
  return exe;
}

type Variant = "jit" | "aot";
const VARIANTS: readonly Variant[] = ["jit", "aot"];

// `ended` is set where the call carries a deadline, so a row can name the deadline instead of a bare null status.
interface Observation { status: number | null; stdout: string; stderr: string; written: string[]; ended?: string }
/** A call's exit, or the deadline it ran past: what a failing row says happened. */
const how = (observation: Observation): string => observation.ended ?? howEnded(observation);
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

// Masking covers paths and times only, through the table scripts/aot-record.ts holds, so a shape a test pins is the one
// this run reads and a `$bunfs` path, which is never masked, stays the finding.
function mask(text: string, fx: Fixture): string {
  return maskText(text, [[fx.root, "<FX>"], [stage, "<STAGE>"], [ROOT, "<ROOT>"], [BUN, "<BUN>"]]);
}
/**
 * `patch` receipts carry a `fingerprint` that hashes the vault root, so its value differs per fixture by design. Only
 * the value is masked: an arm whose receipt omits the field or answers something that is not a hash keeps what it
 * printed, so the comparison sees the difference instead of having the field deleted from both sides.
 */
function dropVolatile(text: string): string {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "fingerprint" in parsed) {
      const value = parsed.fingerprint;
      parsed.fingerprint = typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? "<FINGERPRINT>" : value;
      return JSON.stringify(parsed);
    }
  } catch { /* not one JSON object */ }
  return text;
}

// A file below the bound is read as text and masked before hashing; past it, or when its bytes are not UTF-8, its bytes
// are hashed in bounded chunks so neither a large file nor an invalid sequence has to be held whole. `decodeText` comes
// from scripts/aot-record.ts, so the decoder a test pins is the one this walk reads with.
const SNAPSHOT_TEXT_LIMIT = 4 * 1024 * 1024, HASH_CHUNK = 1024 * 1024;
function digestBytes(path: string): string {
  const hash = createHash("sha256"), chunk = Buffer.alloc(HASH_CHUNK), fd = openSync(path, "r");
  try {
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally { closeSync(fd); }
  return hash.digest("hex").slice(0, 16);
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
        // Past 4 MiB a file is hashed by its bytes instead of being masked, because masking megabytes of text is what
        // the bound keeps out of every snapshot. It used to record the size alone, and a rewrite that kept the length read
        // as unchanged; an unmasked hash can report a difference the mask would have absorbed, but it cannot hide one.
        // The hash is read in bounded chunks, and a file below the bound that the strict decoder refuses is hashed by its
        // bytes too: a replacement-character decode would report two different byte sequences as the same text.
        let body: string | undefined;
        if (statSync(path).size <= SNAPSHOT_TEXT_LIMIT) {
          const text = decodeText(readFileSync(path));
          if (text !== undefined) body = mask(text, fx);
        }
        const digest = body === undefined ? digestBytes(path) : createHash("sha256").update(body).digest("hex").slice(0, 16);
        files.set(mask(path, fx), body === undefined ? `unmasked:${digest}` : digest);
      }
    }
  };
  walk(fx.vault); walk(fx.state);
  return files;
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

// A server past its own deadline is killed outright, and the reaping is bounded too: SIGTERM is a request that a wedged
// child never answers, so awaiting `exited` on it is how a check hangs after the row it was about to fail.
async function reap(proc: { exitCode: number | null; kill: (signal?: "SIGKILL") => unknown; exited: Promise<unknown> }) {
  if (proc.exitCode !== null) return;
  proc.kill("SIGKILL");
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([proc.exited, new Promise<void>(done => { timer = setTimeout(done, 10_000); })])
    .finally(() => clearTimeout(timer));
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
      // The limit is imported rather than written here: a record reads its hit count against the number the run asked for,
      // so the two must be one value.
      const answer = ok(await request(10 + index, "tools/call",
        { name: "vmem_search", arguments: { vault: "bench", query: "marker0007", limit: MCP_SEARCH_LIMIT } }), "vmem_search");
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
    await reap(proc);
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
// A fresh export writes every skill its report names, so a write is the only successful change there: `foreign` and
// `modified` name a target the run left alone, and `absent` or `unchanged` one it reported without writing. `skills
// export` exits 0 as soon as one action changed something (`failed && !changed` in src/cli.ts), so a partial export is a
// successful exit; every action is read, and each one that wrote nothing is kept with the reason it gave. The probes
// record the refusal count and its first reason, so those stay beside the new list.
function countActions(text: string): { install: number; refused: number; first: string | undefined; unwritten: string[] } {
  const actions = pick(text, "actions");
  if (!Array.isArray(actions)) return { install: 0, refused: 0, first: undefined, unwritten: [] };
  let install = 0, refused = 0, first: string | undefined;
  const unwritten: string[] = [];
  for (const action of actions as Record<string, unknown>[]) {
    const change = String(action.change);
    if (change === "install" || change === "replace") { install++; continue; }
    if (change === "refused") { refused++; first ??= String(action.reason ?? "").slice(0, 200); }
    unwritten.push(`${String(action.name)}: ${change}${action.reason === undefined ? "" : `; ${String(action.reason).slice(0, 200)}`}`);
  }
  return { install, refused, first, unwritten };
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
  // The record keeps the three fields its rows are decided on, so the list of actions that wrote nothing stays on the
  // --check surface, which is where a completely written export is the claim.
  const setupSkills = countActions(mask(JSON.stringify(pick(setupText, "skills", "0", "report") ?? {}), fx));
  const exported = countActions(mask(skills.stdout, fx));
  return {
    statusCall: { status: statusCall.status, agentMem: pick(mask(statusCall.stdout, fx), "agentMem", "version") },
    // `setup <host> --json` is a dry run, so `actions[0].change` is the write it planned for the host target and not a
    // registration it made: recording it is what keeps a refused plan from reading as a successful one, because the run
    // constructs the entry before that plan can refuse it.
    setup: { status: setup.status, hostChange: pick(setupText, "actions", "0", "change"),
      entryCommand: pick(setupText, "entry", "command"), entryArgs: pick(setupText, "entry", "args"),
      consoleModule: pick(setupText, "console", "module"), consoleChange: pick(setupText, "console", "change"),
      skills: { install: setupSkills.install, refused: setupSkills.refused, first: setupSkills.first } },
    skills: { status: skills.status, install: exported.install, refused: exported.refused, first: exported.first },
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

// The running interpreter answers its own version without a child process, so this header field costs no unbounded call.
const bunVersion = Bun.version;
// A remote mirror carries no .git, so the caller names the commit there. The lookup that replaces it is bounded like
// every other call this script makes, and its failure is recorded rather than thrown: --check is dispatched below this
// line, so a throw here wrote no receipt at all and a previous success at the same path stayed in place. A measurement
// still stops on it, because an empty commit would title a receipt nothing points back to, and --check reports it as a
// failing row beside a `commitProblem` field.
const lookup = process.env.AOT_MEASURE_COMMIT === undefined ? (() => {
  const result = sh(["git", "rev-parse", "HEAD"], ROOT, undefined, CALL_DEADLINE_MS);
  return result.status === 0
    ? { commit: result.stdout.trim() }
    : { problem: `git rev-parse HEAD ${howEnded(result)}: ${result.stderr.trim() || "no stderr"}` };
})() : { commit: process.env.AOT_MEASURE_COMMIT };
const commit = lookup.commit, commitProblem = lookup.problem;
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
const header = { schema: 1, issue: 453, measuredAt: new Date().toISOString(), platform: platform(), arch: arch(),
  cpus: cpus().length, kernel: release(), ...(commit === undefined ? {} : { commit }), version: pkg.version, bun: bunVersion,
  runs: RUNS, warmup: WARMUP,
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
// Nothing else may run on a checkout whose commit could not be read: --merge refuses a record without one, so the run
// stops here and its receipt names the lookup that failed and the override that replaces it.
if (commit === undefined) {
  fail("metadata", { commitProblem },
    `${commitProblem ?? "git rev-parse HEAD printed no commit"}\n--merge needs the commit a record was measured at; ` +
    "set AOT_MEASURE_COMMIT on a tree without .git and run again");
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

/** The files one arm changed and the other did not, so a call that wrote only on one side names them. */
function writtenDifference(jit: string[], aot: string[]): string {
  if (JSON.stringify(jit) === JSON.stringify(aot)) return "";
  const both = jit.filter(item => aot.includes(item));
  return `files written differ: ${[...new Set([...jit, ...aot])].filter(item => !both.includes(item)).slice(0, 3).join(", ")}`;
}
// AC4: exit status, masked stdout and stderr and the vault files written, on both variants of the same fixture.
function differences(jit: Observation, aot: Observation): string[] {
  const parts: string[] = [];
  if (jit.status !== aot.status) parts.push(`exit ${jit.status} vs ${aot.status}`);
  if (jit.stdout !== aot.stdout) parts.push("stdout differs");
  if (jit.stderr !== aot.stderr) parts.push("stderr differs");
  const written = writtenDifference(jit.written, aot.written);
  if (written !== "") parts.push(written);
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

// --check's one MCP claim is the handshake and the whole `tools/list` result the release advertises, read straight off
// the server: initialize, `tools/list`, then stdin closed and stdout read to EOF. The result is kept entire, so a cursor
// one entry answered with and the other did not is a difference, not a field the comparison drops, and the protocol
// around it is held too -- both envelopes at 2.0, the revision asked for honoured, and nothing but notifications after
// the answer, so a server that kept the table and lost the protocol fails instead of matching. The session's own effect
// on the fixture is read as well. Nothing here is timed, so the measurement's session -- with its warm-up calls and its
// RSS sampling -- stays the only session time.
async function mcpToolsList(variant: Variant, fx: Fixture): Promise<{ status: number | null; result: string; stderr: string; written: string[]; problem?: string }> {
  const before = snapshot(fx);
  const proc = spawn([...command(variant), "mcp"], { cwd: fx.work, env: fx.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout.getReader(), decoder = new TextDecoder();
  const errorReader = proc.stderr.getReader(), errorDecoder = new TextDecoder();
  const stderrText = (async (): Promise<string> => {
    let seen = "";
    for (;;) {
      const { value, done } = await errorReader.read();
      if (done) return seen;
      seen += errorDecoder.decode(value, { stream: true });
    }
  })();
  let buffer = "";
  const revision = "2025-06-18";
  type Message = { jsonrpc?: string; id?: number; method?: string; result?: Record<string, unknown>; error?: unknown };
  // The answers arrive in the order they were asked for and nothing else does, so one reader hands them back in turn.
  // Each one is matched to the id it was asked under: a server that answered another request would otherwise pass the
  // comparison with a table it was never asked for. A line that is neither is held to the one frame rule, so an
  // unsolicited result printed between the calls fails here instead of being skipped while the answer is waited for.
  const answer = async (method: string, id: number): Promise<Message> => {
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const problem = frameProblem(line);
        if (problem !== undefined) {
          throw new Error(`vmem mcp (${variant}) printed a frame that ${problem} while ${method} was pending: ` +
            JSON.stringify(line.slice(0, 200)));
        }
        const message = JSON.parse(line) as Message;
        if (typeof message.id === "number") {
          if (message.id !== id) throw new Error(`vmem mcp (${variant}) answered id ${String(message.id)} while ${method} was pending as id ${String(id)}`);
          return message;
        }
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error(`vmem mcp (${variant}) closed stdout before answering ${method}`);
      buffer += decoder.decode(value, { stream: true });
    }
  };
  // What is left of the session once stdin closes, read to EOF under the shutdown deadline: a server is free to notify
  // and to print, so every line here must still be a JSON-RPC 2.0 message the session did not ask for by id.
  const drain = async (): Promise<string> => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return buffer + decoder.decode();
      buffer += decoder.decode(value, { stream: true });
    }
  };
  const offProtocol = (rest: string): string => {
    const bad = rest.split("\n").filter(line => line.trim() !== "").filter(line => {
      // The same rule the pending calls hold a frame to, plus the id this session did not ask for by then: a notification
      // is what a server may still send, and a result without an id is not one.
      if (frameProblem(line) !== undefined) return true;
      return (JSON.parse(line) as Message).id !== undefined;
    });
    return bad.length === 0 ? "" : `${String(bad.length)} line(s) outside the protocol, the first ${JSON.stringify(bad[0]!.slice(0, 200))}`;
  };
  const send = (message: object) => { proc.stdin.write(JSON.stringify(message) + "\n"); proc.stdin.flush(); };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stall = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { proc.kill(); reject(new Error(`vmem mcp (${variant}) answered no tools/list in 30 s`)); }, 30_000);
  });
  try {
    const listed = await Promise.race([(async () => {
      send({ jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: revision, capabilities: {}, clientInfo: { name: "aot-check", version: "1" } } });
      const ready = await answer("initialize", 1);
      // A client reads the capabilities before it asks, so the answer has to name them: the revision alone let a server
      // that never said it serves tools pass this step and be judged on a table it should not have been asked for. The
      // fields that answer has to hold are `initializeProblem`'s, so the rule a test pins is the rule this asks under.
      const problem = initializeProblem(ready, revision);
      if (problem !== undefined) {
        throw new Error(`vmem mcp (${variant}) answered initialize so that it ${problem}: ${JSON.stringify(ready).slice(0, 300)}`);
      }
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const table = await answer("tools/list", 2);
      if (table.jsonrpc !== "2.0" || table.error !== undefined || !Array.isArray(table.result?.tools)) {
        throw new Error(`vmem mcp (${variant}) listed no tools in a JSON-RPC 2.0 result: ${JSON.stringify(table).slice(0, 300)}`);
      }
      return JSON.stringify(table.result);
    })(), stall]).finally(() => clearTimeout(timer));
    proc.stdin.end();
    // The deadline covers the exit, stdout to EOF and stderr to EOF together, because a child the server starts can hold
    // a pipe after the server itself has exited: waiting on `proc.exited` alone returned success 10.26 s after a 10 s
    // deadline with the stderr read still open, so the whole session's completion is what is bounded here.
    let shutter: ReturnType<typeof setTimeout> | undefined;
    const closed = Promise.race([Promise.all([proc.exited, drain(), stderrText]), new Promise<never>((_, reject) => {
      shutter = setTimeout(() => reject(new Error("deadline")), 10_000);
    })]);
    try {
      const [status, rest, stderr] = await closed;
      // Read after the process exited: the server is what writes, and a file it changed before answering is in this set.
      const written = changes(before, snapshot(fx)), trailing = offProtocol(rest);
      return { status, result: listed, stderr: mask(stderr, fx), written,
        ...(trailing === "" ? {} : { problem: `printed ${trailing} after its tools/list answer` }) };
    } catch {
      proc.kill("SIGKILL");
      await reader.cancel().catch(() => undefined);
      await errorReader.cancel().catch(() => undefined);
      return { status: null, result: listed, stderr: "", written: changes(before, snapshot(fx)),
        problem: "held stdout or stderr open 10 s after stdin closed, so its output was never read to the end" };
    } finally { clearTimeout(shutter); }
  } finally {
    await reap(proc);
  }
}

// A note's own frontmatter block and the text after it, so a write can be compared with the note it started from.
function splitNote(text: string): { header: string; body: string } {
  const closed = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return closed === null ? { header: "", body: text } : { header: closed[1]!, body: text.slice(closed[0].length) };
}
// src/write-operations.ts stamps every authored write with `updated: <date>` through src/frontmatter.ts, which emits the
// one key it changes in canonical form (`"updated": "2026-12-19"`), so that line is the only header change a patch may
// make; the comparison ignores it and holds the rest of the header word for word. Declared rather than assigned, because
// --check dispatches above this line and a `const` would still be in its temporal dead zone.
function stampLine(line: string): boolean {
  return /^[ \t]*["']?updated["']?[ \t]*:/.test(line);
}
function undated(header: string): string {
  return header.split("\n").filter(line => !stampLine(line)).join("\n").trim();
}
/** The first header line the write changed beyond the stamp, named with what the note it started from holds there. */
function headerDifference(original: string, patched: string): string | undefined {
  const before = original.split("\n").filter(line => !stampLine(line)), after = patched.split("\n").filter(line => !stampLine(line));
  for (let index = 0; index < Math.max(before.length, after.length); index++) {
    if (before[index] !== after[index]) {
      return `its header line ${String(index + 1)} is ${JSON.stringify(after[index] ?? "(nothing)")} where the note it ` +
        `started from has ${JSON.stringify(before[index] ?? "(nothing)")}`;
    }
  }
  return undefined;
}
/** The text with its one occurrence of `from` replaced, or undefined when it does not hold that text exactly once. */
function substituted(text: string, from: string, to: string): string | undefined {
  const at = text.indexOf(from);
  if (at < 0 || text.indexOf(from, at + 1) >= 0) return undefined;
  return text.slice(0, at) + to + text.slice(at + from.length);
}

interface Check { operation: string; same: boolean; detail?: string }
// --check is the equivalence gate for the AOT build: one build with the flags a release build uses, moved out of its
// build tree, compared with the JIT entry on the calls #453 names, on `skills export` file by file and on the MCP
// tools/list result, and on the spec gitlink scan the compiled entry answers by re-spawning itself. It times nothing, so
// the whole comparison fits a CI job, and it exits nonzero naming every operation that differed. No workflow runs it at
// this head; T3 wires the release job to it.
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
    // code with no class is a diagnostic this job cannot report, so both fail the row. An empty reading fails it too: a
    // checker that printed nothing classified nothing, and its empty finding list is not a passing one. The reading is
    // kept either way, so the receipt carries the raw output and the table prints its rows, and the run ends nonzero on
    // its own total.
    verdict("bun check --aot classes every finding and exits 0",
      checked.status === 0 && !checked.blank && checked.unclassified.length === 0,
      [checked.status === 0 ? "" : `bun check --aot ${checked.ended}`,
        checked.blank ? "it printed nothing on either stream, so no finding was classified; run `bun check --aot bin/vmem.js` by hand" : "",
        checked.unclassified.length === 0 ? "" :
          `${checked.unclassified.join(", ")} has no class; add each code to CHECK_CLASS in scripts/aot-record.ts, then rerun`]
        .filter(part => part !== "").join("; "));
    // test/compiled-workers.ts compiles both entries into one executable, so the checked build is that build: a check
    // over the CLI entry alone would pass a tree in which the inbox worker does not compile into the binary. Whether the
    // moved worker starts is that probe's question, not this build's.
    built = buildExecutable("check", ["--asset", "skills"], ["--aot"], CHECK_ENTRIES);
    AOT_EXE = built.exe;
    const pairs = { jit: fixture("jit", true), aot: fixture("aot", true) };
    // The measurement's equivalence core without its probe: one call per arm in the same order, on two fixtures built
    // identically, comparing exit status, masked stdout and stderr, and the vault and state files the call wrote.
    const observe = (variant: Variant, args: string[]): Observation => {
      const fx = pairs[variant], before = snapshot(fx);
      const result = sh([...command(variant), ...args], fx.work, fx.env, CALL_DEADLINE_MS);
      return { status: result.status, stdout: dropVolatile(mask(result.stdout, fx)), stderr: mask(result.stderr, fx),
        written: changes(before, snapshot(fx)), ended: howEnded(result) };
    };
    const observed = new Map<string, Record<Variant, Observation>>();
    // The note the one write in the list patches, read before any call: the proof below compares the receipt with the
    // bytes on disk, so the text the patch started from is part of the evidence. A fixture without the note fails a row
    // rather than throwing past the receipt with a bare ENOENT.
    const patchArgs = EQUIVALENCE_CALLS.find(args => args[0] === "patch")!;
    const note = patchArgs[2]!, noteRel = `notes/${note}.md`;
    const noteFile = (variant: Variant) => join(pairs[variant].vault, noteRel);
    const flag = (name: string) => patchArgs[patchArgs.indexOf(name) + 1]!;
    // The note is read only as a bounded regular file of the fixture: `existsSync` follows a link, and opening a FIFO at
    // this path blocks past every deadline the call it follows was held to, so a link, a special entry or a file past the
    // snapshot's text bound is a named problem the patch row fails on instead of content from outside the fixture.
    const noteNow = (variant: Variant): { text?: string; problem?: string } => {
      let entry: ReturnType<typeof lstatSync>;
      try { entry = lstatSync(noteFile(variant)); } catch { return { problem: `${variant} fixture has no ${noteRel}` }; }
      if (entry.isSymbolicLink()) return { problem: `${variant}'s ${noteRel} is a symbolic link` };
      if (!entry.isFile()) return { problem: `${variant}'s ${noteRel} is not a regular file` };
      if (entry.size > SNAPSHOT_TEXT_LIMIT) {
        return { problem: `${variant}'s ${noteRel} is ${String(entry.size)} bytes, past the ${String(SNAPSHOT_TEXT_LIMIT)}-byte text bound` };
      }
      return { text: readFileSync(noteFile(variant), "utf8") };
    };
    const noteBefore: Partial<Record<Variant, string>> = {}, unreadable: string[] = [];
    for (const variant of VARIANTS) {
      const read = noteNow(variant);
      if (read.text !== undefined) noteBefore[variant] = read.text;
      else unreadable.push(read.problem ?? `${variant} fixture has no ${noteRel}`);
    }
    verdict(`${noteRel} is a regular file in both fixtures before the patch`, unreadable.length === 0, unreadable.join("; "));
    // The patch is the one write, and src/writer.ts stamps every authored write with the local calendar date
    // (`stampContentChanges` takes it from `localDate`), so a pair of calls that straddles local midnight writes two
    // different dates into two notes that are otherwise identical: each arm's receipt still hashes its own note, and the
    // pair differs anyway. The day is read around the pair, a pair that crossed it is put back from the text read before
    // the calls and observed once more, and a rollover that survives that is named as the row's cause.
    const localDay = (now: Date) => `${String(now.getFullYear())}-${String(now.getMonth() + 1)}-${String(now.getDate())}`;
    for (const args of EQUIVALENCE_CALLS) {
      const day = localDay(new Date());
      let rollover = "";
      let jit = observe("jit", args), aot = observe("aot", args);
      if (args[0] === "patch" && localDay(new Date()) !== day) {
        const missing = VARIANTS.filter(variant => noteBefore[variant] === undefined);
        for (const variant of VARIANTS) {
          const original = noteBefore[variant];
          if (original !== undefined) writeFileSync(noteFile(variant), original);
        }
        if (missing.length > 0) {
          rollover = `the patch pair crossed local midnight and ${missing.join(" and ")} held no ${noteRel} to restore`;
        } else {
          jit = observe("jit", args); aot = observe("aot", args);
        }
      }
      observed.set(args.join(" "), { jit, aot });
      const detail = [describeDifference(jit, aot), rollover].filter(part => part !== "").join("; ");
      verdict(args.join(" "), differences(jit, aot).length === 0, detail);
    }
    // A read both entries fail the same way compares equal and proves nothing, so every read call must have exited 0 in
    // both arms, and the two that report counts must report the fixture's: hits from `search`, and the 5,000 notes.
    const reads = EQUIVALENCE_CALLS.filter(args => args[0] !== "patch").map(args => args.join(" "));
    const failedReads = reads.flatMap(call => VARIANTS.filter(variant => observed.get(call)![variant].status !== 0)
      .map(variant => `${call} (${variant}) ${how(observed.get(call)![variant])}`));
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
      if (observation.status !== 0) return `${variant} ${how(observation)} on the patch: ${observation.stderr.slice(0, 200)}`;
      const original = noteBefore[variant];
      if (original === undefined) return `${variant} had no ${noteRel} before the patch`;
      const after = noteNow(variant);
      if (after.text === undefined) return `${variant} left no readable ${noteRel} after the patch: ${after.problem ?? "unreadable"}`;
      const text = after.text;
      let receipt: { ok?: unknown; applied?: unknown; changes?: { path?: unknown; beforeSha?: unknown; sha256?: unknown }[] };
      try {
        receipt = JSON.parse(observation.stdout) as typeof receipt;
      } catch { return `${variant} printed no patch receipt`; }
      // The receipt is held to the worktree, not to words in it: exactly one row must name the note, its beforeSha must
      // be the hash of the text read before the call and its sha256 the hash of the text now, and the write must have
      // changed the bytes. A suffix match on the marker alone accepted a receipt describing another file or a deletion.
      const beforeSha = createHash("sha256").update(original).digest("hex");
      const afterSha = createHash("sha256").update(text).digest("hex");
      const rows = (Array.isArray(receipt.changes) ? receipt.changes : []).filter(row => row.path === noteRel);
      const edited = rows.length === 1 ? rows[0] : undefined;
      if (receipt.ok !== true || receipt.applied !== true || edited === undefined || edited.beforeSha !== beforeSha ||
        edited.sha256 !== afterSha || beforeSha === afterSha) {
        return `${variant} did not apply the patch to ${noteRel}: ${observation.stdout.slice(0, 200)}`;
      }
      // The write must be the one substitution that was asked for: the body is the original body with `--old` replaced
      // by `--new` exactly once, and the header may gain only the writer's automatic `updated` stamp. Reading the result
      // for the old and the new string accepted an append that left the old line in place.
      const started = splitNote(original), patched = splitNote(text);
      const body = substituted(started.body, flag("--old"), flag("--new"));
      if (body === undefined) {
        return `${variant}'s ${noteRel} does not hold ${JSON.stringify(flag("--old"))} exactly once in its body`;
      }
      if (patched.body !== body) {
        return `${variant} wrote ${noteRel} with a body that is not the text before the patch with ` +
          `${JSON.stringify(flag("--old"))} replaced by ${JSON.stringify(flag("--new"))}: ` +
          JSON.stringify(patched.body.slice(0, 200));
      }
      if (undated(patched.header) !== undated(started.header)) {
        return `${variant} rewrote the header of ${noteRel} beyond the automatic updated stamp: ` +
          (headerDifference(started.header, patched.header) ?? "the headers hold different lines");
      }
      const row = observation.written.find(entry => entry.startsWith(`${mask(noteFile(variant), pairs[variant])}=`));
      if (row === undefined) return `${variant} changed no file for ${noteRel} in its own listing`;
      if (row.endsWith("=removed")) return `${variant} removed ${noteRel} instead of rewriting it`;
      return undefined;
    };
    const refusals = VARIANTS.map(wrote).filter((reason): reason is string => reason !== undefined);
    verdict(`patch applies to ${note} in both entries`, refusals.length === 0, refusals.join("; "));
    // `skills export` is compared on unmasked bytes file by file: the mask absorbs fixture paths and times, and a file
    // whose bytes the mask would hide is exactly the difference this step exists to find. The report names the root it
    // resolved and every skill it acted on, so the files are held to it: a file set compared only with the other arm's
    // compared two empty exports as equal, and a stderr explaining a refusal was dropped before the comparison.
    const exported = (variant: Variant) => {
      const fx = pairs[variant], dir = join(fx.root, "skills-export"), files = new Map<string, string>();
      // The export destination is outside the vault and state trees the snapshot walks, so this set is what the call
      // did to the fixture and not what it was asked to write.
      const before = snapshot(fx);
      const result = sh([...command(variant), "skills", "export", dir, "--json"], fx.work, fx.env, CALL_DEADLINE_MS);
      // Anything the walk cannot hash is named instead of passed over: `readdirSync` reports a symbolic link and a socket
      // as neither a directory nor a file, so an export holding one compared only its other files and called the arms
      // equal. The destination is held to the same rule without being followed, because a linked root would hand this
      // arm the files of whatever it points at.
      const unsupported: string[] = [];
      const walk = (base: string, prefix: string): void => {
        for (const entry of readdirSync(base, { withFileTypes: true })) {
          const path = join(base, entry.name), rel = `${prefix}${entry.name}`;
          // A directory is part of the export's shape even when it holds nothing: src/skills-install.ts refuses an empty
          // nested directory ("skill contains an unexpected empty directory") and reports the skill modified on
          // reinspection, so a walk that recorded only files passed an extra empty directory as no difference at all.
          if (entry.isDirectory()) {
            walk(path, `${rel}/`);
            files.set(`${rel}/`, "dir");
            if (readdirSync(path).length === 0) unsupported.push(`${variant} export holds an empty directory at ${rel}/`);
          } else if (entry.isFile()) files.set(rel, createHash("sha256").update(readFileSync(path)).digest("hex"));
          else unsupported.push(`${variant} export holds ${entry.isSymbolicLink() ? "a symbolic link" : "a special file"} at ${rel}`);
        }
      };
      const root = (() => {
        try { return lstatSync(dir); } catch { return undefined; }
      })();
      if (root?.isSymbolicLink() === true) unsupported.push(`${variant} exported into a symbolic link, ${mask(dir, fx)}`);
      else if (root?.isDirectory() === true) walk(dir, "");
      else if (root !== undefined) unsupported.push(`${variant} export destination ${mask(dir, fx)} is not a directory`);
      let report: { root?: unknown; actions?: { name?: unknown; change?: unknown }[] } = {};
      try { report = JSON.parse(result.stdout) as typeof report; } catch { /* the rows below report no report */ }
      const actions = Array.isArray(report.actions) ? report.actions : [];
      const counted = countActions(mask(result.stdout, fx));
      return { status: result.status, ended: howEnded(result), installed: counted.install, unwritten: counted.unwritten,
        unsupported, report: actions.length > 0, root: typeof report.root === "string" ? report.root : undefined,
        // The report says which skills it installed, so the file set can be held to the skills the run claims it wrote.
        names: actions.filter(action => action.change === "install" || action.change === "replace").map(action => String(action.name)),
        // Paths are masked, so the two arms' reports are comparable word for word; the unmasked bytes stay in `files`.
        output: mask(result.stdout, fx), stderr: mask(result.stderr, fx), files, written: changes(before, snapshot(fx)) };
    };
    const skills = { jit: exported("jit"), aot: exported("aot") };
    const skillDiff = [
      ...[...skills.jit.files.keys()].filter(name => skills.aot.files.get(name) !== skills.jit.files.get(name)).map(name => `${name} differs or is missing`),
      ...[...skills.aot.files.keys()].filter(name => !skills.jit.files.has(name)).map(name => `${name} is not in the JIT export`),
    ];
    // The first line of the two masked reports that differs, so a failing row names where the arms part instead of only
    // that they did.
    const reportDiff = (() => {
      const jitLines = skills.jit.output.split("\n"), aotLines = skills.aot.output.split("\n");
      for (let index = 0; index < Math.max(jitLines.length, aotLines.length); index++) {
        if (jitLines[index] !== aotLines[index]) {
          return `reports differ at line ${String(index + 1)}: ${JSON.stringify(jitLines[index] ?? "<end>")} on jit, ` +
            `${JSON.stringify(aotLines[index] ?? "<end>")} on aot`;
        }
      }
      return "";
    })();
    // Both exports must have succeeded with every skill written, nothing unsupported in the tree and nothing on stderr,
    // and their masked reports must agree: `skills export` exits 0 on a partial export, so an action that wrote nothing,
    // a `foreign` or `modified` target beside it, or a warning only one arm printed would otherwise pass beside identical
    // file bytes.
    verdict("skills export",
      skills.jit.status === 0 && skills.aot.status === 0 && skills.jit.report && skills.aot.report &&
      skills.jit.stderr === "" && skills.aot.stderr === "" && skills.jit.unsupported.length === 0 &&
      skills.aot.unsupported.length === 0 && skills.jit.unwritten.length === 0 && skills.aot.unwritten.length === 0 &&
      reportDiff === "" && skillDiff.length === 0,
      [skills.jit.status === 0 ? "" : `jit ${skills.jit.ended}`,
        skills.aot.status === 0 ? "" : `aot ${skills.aot.ended}`,
        skills.jit.stderr === "" ? "" : `jit wrote to stderr: ${skills.jit.stderr.slice(0, 200)}`,
        skills.aot.stderr === "" ? "" : `aot wrote to stderr: ${skills.aot.stderr.slice(0, 200)}`,
        ...skills.jit.unsupported, ...skills.aot.unsupported,
        ...skills.jit.unwritten.map(action => `jit wrote no file for ${action}`),
        ...skills.aot.unwritten.map(action => `aot wrote no file for ${action}`),
        skills.jit.report && skills.aot.report ? "" : "no install report on stdout",
        reportDiff,
        ...skillDiff.slice(0, 3)].filter(part => part !== "").join("; "));
    // An export both entries refuse would compare equal and prove nothing, so each report must name the same nonempty
    // set of skills, its root must be the directory that was walked, and every named skill must have written files there.
    const sameNames = skills.jit.names.length > 0 && skills.jit.names.join(",") === skills.aot.names.join(",");
    const skillRoots = VARIANTS.filter(variant => skills[variant].root === undefined ||
      resolve(skills[variant].root!) !== resolve(join(pairs[variant].root, "skills-export")))
      .map(variant => `${variant} reported root ${String(skills[variant].root)} instead of its export directory`);
    const unwritten = VARIANTS.flatMap(variant => skills[variant].names
      .filter(name => ![...skills[variant].files.keys()].some(file => file === name || file.startsWith(`${name}/`)))
      .map(name => `${variant} reported ${name} installed but wrote no file for it`));
    verdict("skills export installs the same skills from both entries",
      sameNames && skills.jit.installed === skills.aot.installed && skills.jit.installed > 0 &&
      skillRoots.length === 0 && unwritten.length === 0,
      [`jit installed ${String(skills.jit.installed)}, aot installed ${String(skills.aot.installed)}`,
        sameNames ? "" : `jit ${skills.jit.names.join(",") || "nothing"} vs aot ${skills.aot.names.join(",") || "nothing"}`,
        ...skillRoots, ...unwritten.slice(0, 3)].filter(part => part !== "").join("; "));
    // The export writes its destination only, so an entry that also changed the vault or the state while exporting would
    // leave the file-by-file comparison looking equal: the fixture is read around the call and held to the other arm's
    // set, as the measurement reads its calls.
    const exportWrites = writtenDifference(skills.jit.written, skills.aot.written);
    verdict("skills export changes the same vault and state files in both entries", exportWrites === "", exportWrites);
    const tools = { jit: await mcpToolsList("jit", pairs.jit), aot: await mcpToolsList("aot", pairs.aot) };
    // Two servers that both failed to start answer the same empty page and compare equal, so both exits are held to 0
    // and each page must hold the tools the release advertises -- the search tool among them. An empty table was a
    // passing row as long as both arms were empty. The rows are read out of the result, and a `nextCursor` on either arm
    // fails: the pinned server answers one page, so a cursor means the compared table is not the whole one.
    const page = (variant: Variant): { names: string[]; paged: boolean } => {
      try {
        const listed = JSON.parse(tools[variant].result) as { tools?: unknown; nextCursor?: unknown };
        return {
          names: Array.isArray(listed.tools) ? listed.tools.map(tool => String((tool as { name?: unknown }).name)) : [],
          paged: listed.nextCursor !== undefined,
        };
      } catch { return { names: [], paged: false }; }
    };
    const pages: Record<Variant, { names: string[]; paged: boolean }> = { jit: page("jit"), aot: page("aot") };
    const advertises = VARIANTS.filter(variant => pages[variant].names.length === 0 || !pages[variant].names.includes("vmem_search"));
    const paged = VARIANTS.filter(variant => pages[variant].paged);
    const tablesDiffer = tools.jit.result !== tools.aot.result;
    // What the session found around the result rather than in it: a line outside the protocol, or a pipe still held past
    // the shutdown deadline. Both fail the row whether the arms agree or not, because agreeing on a session that never
    // completed the protocol is not agreement about the server the release ships.
    const problems = VARIANTS.flatMap(variant => tools[variant].problem === undefined ? [] : [`${variant} ${tools[variant].problem}`]);
    verdict("mcp tools/list",
      tools.jit.status === 0 && tools.aot.status === 0 && !tablesDiffer && tools.jit.stderr === tools.aot.stderr &&
      advertises.length === 0 && paged.length === 0 && problems.length === 0,
      [`exit ${String(tools.jit.status)} vs ${String(tools.aot.status)}`, tablesDiffer ? "the tools/list results differ" : "",
        `jit listed ${String(pages.jit.names.length)} tool(s), aot listed ${String(pages.aot.names.length)}`,
        ...advertises.map(variant => `${variant} lists no vmem_search among ${String(pages[variant].names.length)} tool(s)`),
        ...paged.map(variant => `${variant} answered a page with a nextCursor`), ...problems,
        tools.jit.stderr === tools.aot.stderr ? "" : "stderr differs"].filter(part => part !== "").join("; "));
    // A server that changed the vault or the state while answering would leave the tool table equal, so the same read
    // around startup is held to the other arm's set.
    const mcpWrites = writtenDifference(tools.jit.written, tools.aot.written);
    verdict("mcp tools/list changes the same vault and state files in both entries", mcpWrites === "", mcpWrites);
    // The gitlink scan: `sub` becomes a submodule gitlink in the fixture repository, so a spec created beneath it must be
    // refused by the guard the compiled entry re-spawns itself for, while one created beside it must be written. Each arm
    // must show that shape, and the two arms must agree on every call's own output and on what they wrote. The refusal is
    // the guard's word, so the worktree is read too: the spec beside the gitlink must be on disk carrying the id it was
    // asked for, and nothing may sit under the gitlink after either call, not only after the one meant to be refused.
    // The fixture repository is outside the vault snapshot's walk, so its files are read separately: their paths alone
    // recorded a write by path, and two arms that wrote different bytes to the same path compared equal.
    //
    // Only the fixture root's own git metadata is left out: skipping every `.git` would hide a file a call wrote at
    // `sub/.git`, and opening whatever is not a directory would follow a link out of the fixture or block on a FIFO. A
    // link is recorded by its target, and any other special entry by its kind, so the name it holds is still evidence.
    const repository = (fx: Fixture): Map<string, string> => {
      const files = new Map<string, string>(), gitMeta = join(fx.repo, ".git");
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name), rel = path.slice(fx.repo.length + 1);
          if (entry.isDirectory()) {
            if (path === gitMeta) continue;
            walk(path);
            // A directory is recorded after the walk that entered it, so an empty one is still an entry: a refused create
            // that left `sub/created` held no file at all, and a listing of files alone called the gitlink untouched.
            files.set(rel, "dir:");
          } else if (entry.isFile()) files.set(rel, `file:${digestBytes(path)}`);
          else if (entry.isSymbolicLink()) files.set(rel, `link:${readlinkSync(path)}`);
          else files.set(rel, `special:${String(lstatSync(path).mode)}`);
        }
      };
      walk(fx.repo);
      return files;
    };
    const scan = (variant: Variant) => {
      const fx = pairs[variant];
      const git = (...args: string[]) => sh(["git", ...args], fx.repo, fx.env, CALL_DEADLINE_MS);
      // The revision is looked up on its own: nested in the update-index argument list, a lookup that ran past its
      // deadline after printing an object ID handed that ID to a call that then succeeded, and the fixture's Git failure
      // was never named. Each call's own end is reported with its own message.
      const head = git("rev-parse", "HEAD");
      if (head.status !== 0) {
        throw new Error(`${variant} fixture could not read its own HEAD: git rev-parse HEAD ${howEnded(head)}, ` +
          `${head.stderr.trim() || "no stderr"}`);
      }
      const added = git("update-index", "--add", "--cacheinfo", "160000", head.stdout.trim(), "sub");
      if (added.status !== 0) {
        throw new Error(`${variant} fixture could not gain a gitlink: git update-index ${howEnded(added)}, ` +
          `${added.stderr.trim() || "no stderr"}`);
      }
      // One call, one observation: its own exit, its own streams and its own files. Folding the three calls into one blob
      // let a difference in the refused call hide behind the allowed call's output, and a repository the vault snapshot
      // never walks left every file the calls wrote there outside the evidence.
      const call = (path: string, id: string): { observation: Observation; repo: Map<string, string> } => {
        const repoBefore = repository(fx), before = snapshot(fx);
        const result = sh([...command(variant), "spec", "create", path, "--id", id, "--type", "goal",
          "--title", "Gitlink check", "--source", "fixture", "--json"], fx.work, fx.env, CALL_DEADLINE_MS);
        const repo = repository(fx);
        return { repo, observation: { status: result.status, stdout: mask(result.stdout, fx), stderr: mask(result.stderr, fx),
          written: [...changes(before, snapshot(fx)), ...changes(repoBefore, repo).map(entry => `repo/${entry}`)],
          ended: howEnded(result) } };
      };
      const crossed = call("sub/check.md", "subcheck");
      const allowed = call("local/check.md", "localcheck");
      // The id is the file's own claim: a call can print `changed: true` and write nothing, or write some other spec.
      // It has to be a regular file: `existsSync` follows a link, and the row reads the note's own bytes.
      const beside = join(fx.repo, "local", "check.md");
      const regular = (() => { try { return lstatSync(beside).isFile(); } catch { return false; } })();
      const body = regular ? readFileSync(beside, "utf8") : "";
      // The frontmatter is emitted with JSON-quoted keys, so the id line reads `"id": "localcheck"`.
      const declared = /(?:^|\n)"?id"?: "?([^"\n]+?)"?\n/.exec(body)?.[1];
      // Each reason is named without the arm: the row prints the arm beside how(observation), which carries the signal
      // and the deadline a killed call ended with, so a refused create is reported with its cause.
      const written = (): string | undefined => {
        if (allowed.observation.status !== 0)
          return `${how(allowed.observation)} on the create beside the gitlink: ` +
            (allowed.observation.stdout + allowed.observation.stderr).slice(0, 200);
        if (pick(allowed.observation.stdout, "changed") !== true)
          return `printed no changed: true for the create beside the gitlink: ${allowed.observation.stdout.slice(0, 200)}`;
        if (!regular) return `wrote ${existsSync(beside) ? "no regular file" : "no file"} at ${beside.slice(fx.repo.length + 1)} in its own repository`;
        if (declared !== "localcheck")
          return `wrote ${beside.slice(fx.repo.length + 1)} with id ${String(declared)} instead of localcheck`;
        return undefined;
      };
      // Each entry reaches its worker its own way: the compiled build re-executes itself with a flag (bin/vmem.js:8),
      // the JIT entry re-executes the module by path (src/spec-gitlinks.ts:63, whose import.meta.main runs the worker).
      const worker = variant === "aot" ? [...command(variant), "--vmem-spec-gitlinks", fx.repo]
        : [BUN, join(ROOT, "src", "spec-gitlinks.ts"), fx.repo];
      const beforeWorker = snapshot(fx), repoBeforeWorker = repository(fx);
      const respawn = spawnSync(worker,
        { cwd: fx.work, env: fx.env, stdin: Buffer.from("not JSON"), stdout: "pipe", stderr: "pipe",
          timeout: CALL_DEADLINE_MS, killSignal: "SIGKILL" as const });
      // The worker writes into the fixture repository the same way a call does, so the repository is read once more
      // after it: the vault snapshot never walks there, and a file it left beneath the gitlink was unobserved before.
      const afterWorker = repository(fx);
      // The worker's own deadline is read the same way `sh` reads every other call's: a descendant holding a pipe sets
      // Bun's timeout flag beside exit code 0, and a killed worker did not exit cleanly however its code reads.
      const workerEnd = callEnd(respawn);
      const respawned: Observation = { status: workerEnd.status, stdout: mask(respawn.stdout.toString(), fx),
        stderr: mask(respawn.stderr.toString(), fx),
        written: changes(beforeWorker, snapshot(fx)).concat(changes(repoBeforeWorker, afterWorker).map(entry => `repo/${entry}`)),
        ended: howEnded({ ...workerEnd, deadline: CALL_DEADLINE_MS }) };
      // Every call is read on its own, so a file beneath the gitlink is named whether the refused create, the allowed
      // one or the worker wrote it, and a call that later removed what an earlier one left still leaves the name here.
      const beneath = (repo: Map<string, string>) => [...repo.keys()].filter(name => name === "sub" || name.startsWith("sub/"));
      return {
        crossed: crossed.observation, allowed: allowed.observation, respawned,
        refused: crossed.observation.status === 1 &&
          /crosses or aliases a submodule gitlink/.test(crossed.observation.stdout + crossed.observation.stderr),
        written: written(),
        respawn: workerEnd.status === 1 && pick(respawned.stdout, "code") === "IO",
        underGitlink: [...new Set([...beneath(crossed.repo), ...beneath(allowed.repo), ...beneath(afterWorker)])],
      };
    };
    const scans = { jit: scan("jit"), aot: scan("aot") };
    const both = (one: (arm: typeof scans.jit) => boolean) => one(scans.jit) && one(scans.aot);
    // A row that only printed `jit false, aot true` named neither the signal nor the deadline behind it, so every arm
    // prints how the call it judged ended.
    const armHow = (label: string, observation: Observation, reason?: string): string =>
      `${label} ${how(observation)}${reason === undefined ? "" : `: ${reason}`}`;
    verdict("a spec beneath a gitlink is refused by both entries", both(arm => arm.refused),
      [armHow("jit", scans.jit.crossed, String(scans.jit.refused)), armHow("aot", scans.aot.crossed, String(scans.aot.refused))]
        .join("; "));
    verdict("nothing is written beneath a gitlink in both entries", both(arm => arm.underGitlink.length === 0),
      `jit wrote ${scans.jit.underGitlink.join(", ") || "nothing"}, aot wrote ${scans.aot.underGitlink.join(", ") || "nothing"}`);
    verdict("a spec beside a gitlink is written by both entries", both(arm => arm.written === undefined),
      [armHow("jit", scans.jit.allowed, scans.jit.written), armHow("aot", scans.aot.allowed, scans.aot.written)].join("; "));
    verdict("the gitlink scan worker refuses malformed input in both entries", both(arm => arm.respawn),
      [armHow("jit", scans.jit.respawned, String(scans.jit.respawn)), armHow("aot", scans.aot.respawned, String(scans.aot.respawn))]
        .join("; "));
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
  // A compiled executable in the package root is what `bun build --compile bin/vmem.js` writes when no --outfile is
  // given, and this run builds in its own stage: the leftover is a failing row, written before the receipt so the
  // receipt carries it, instead of a throw after the receipt that names neither the file nor what to do about it.
  const stray = join(ROOT, "vmem");
  verdict("no compiled executable is left in the package root", !existsSync(stray),
    `${stray} exists; this run builds only in its stage, so remove the leftover with rm ${JSON.stringify(stray)} ` +
    "and check that no step here ran `bun build --compile bin/vmem.js` without --outfile");
  // The commit lookup runs before this mode is dispatched, so its failure has no throwing handler to land in: it is one
  // more failing row, and the receipt names it instead of keeping a previous run's success at the same path.
  verdict("the checkout names the commit it was checked at", commit !== undefined,
    commitProblem ?? "git rev-parse HEAD printed nothing; set AOT_MEASURE_COMMIT on a tree without .git");
  const failures = checks.filter(check => !check.same);
  writeReceipt(OUT, { schema: 1, issue: 455, checkedAt: new Date().toISOString(), platform: platform(), arch: arch(),
    ...(commit === undefined ? {} : { commit }), ...(commitProblem === undefined ? {} : { commitProblem }),
    version: pkg.version, bun: bunVersion,
    build: { entries: CHECK_ENTRIES, flags: ["--aot", "--asset", "skills"], ...(built ? { bytes: built.bytes } : {}) },
    checkAot, checks });
  // AC7 asks the receipt and this table to show the stderr rows classified, not only counted, so each finding is a row
  // of its own beneath the comparisons with the class it was given.
  console.log([`AOT --check on ${platform()} ${arch()}: ${checks.length - failures.length} of ${checks.length} comparisons same`,
    ...checks.map(check => `${check.same ? "same   " : "DIFFERS"} ${check.operation}${check.same ? "" : `: ${check.detail}`}`),
    ...(checkAot?.findings ?? []).map(row => `check    ${row.code} ${row.class} x${String(row.count)} ${row.files.join(", ") || "no file"}`)].join("\n"));
  if (failures.length) {
    // REVIEW.md asks a refusal to name a next step. The stage is what holds the two outputs a difference is read
    // between -- each arm's fixture tree and the compiled entry's run directory -- so the rerun keeps it, and the
    // receipt of the failing run is named too when one was asked for.
    throw new Error(`--check found ${failures.length} difference(s) between the AOT build and the JIT entry:\n` +
      failures.map(check => `- ${check.operation}: ${check.detail}`).join("\n") +
      "\n\nrerun `bun scripts/aot-measure.ts --check --keep-stage" + (OUT === undefined ? "" : ` --out ${OUT}`) +
      "` to keep the stage it prints on exit: `fx-jit/` and `fx-aot/` hold each arm's fixture, `run-check/vmem` the " +
      "compiled entry, and each row above compares the two arms' masked stdout and stderr for that operation" +
      (OUT === undefined ? "" : `; the receipt of this run is at ${OUT}`) + ".");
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
