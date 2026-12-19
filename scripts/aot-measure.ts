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

const USAGE = ["usage:", "  bun scripts/aot-measure.ts [--runs N] [--warmup N] [--out FILE.json] [--keep-stage]",
  "  bun scripts/aot-measure.ts --probes --out FILE.json",
  "  bun scripts/aot-measure.ts --merge MACOS.json LINUX.json --out RECEIPT.json"].join("\n");
// Every option refusal prints the usage, so a rejected command says what it may do and not only what it may not.
function refuse(message: string): never { throw new Error(`${message}\n${USAGE}`); }
const VALUED = new Map([["--runs", 1], ["--warmup", 1], ["--out", 1], ["--merge", 2]]);
const BARE = new Set(["--keep-stage", "--probes"]);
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
// #453's Design sets the floor: at least 15 timed runs per operation, so a receipt carries a distribution and not one
// call. --merge holds a record to the same floor, so a short run cannot be published beside a compliant one.
const MIN_RUNS = 15;
const RUNS = integer(value("--runs", String(MIN_RUNS))), WARMUP = integer(value("--warmup", "2"));
if (!Number.isSafeInteger(RUNS) || RUNS < MIN_RUNS || !Number.isSafeInteger(WARMUP) || WARMUP < 0) {
  refuse(`--runs takes an integer of at least ${MIN_RUNS}, the floor #453 sets, and --warmup a non-negative integer`);
}
const OUT = values.has("--out") ? resolve(value("--out", "")) : undefined;
const KEEP = values.has("--keep-stage");
const PROBES = values.has("--probes");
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

// --merge joins one record per platform into the single receipt the docs cite. Both files are read through a bound and
// checked before anything is combined: merging two records of one platform, or of two commits, would produce an
// authoritative-looking receipt that measured one platform or mixed heads.
// The operations #453 names. --merge checks a record carries every one of them, so a partial or hand-edited record
// cannot become an authoritative receipt; the OPS table below asserts that it times exactly this list.
const TIMED_OPS = ["--version", "search --json", "show", "stats --json", "patch --json"];
const GATE_OPS = [...TIMED_OPS, "mcp start to tools/list"];
// The gate is 25% lower p50 wall on the CLI read path and on MCP start to tools/list; nothing else is gated.
const GATE_THRESHOLD_PCT = -25;
const GATED_OPS = ["search --json", "show"];
// The verdict is read from these three only: --version, stats and patch carry `met: null`, so counting them would
// report the gate unmet however well the gated operations do.
const GATE_VERDICT_OPS = [...GATED_OPS, "mcp start to tools/list"];
// AC4 compares both arms on every call #453 names. The loop and --merge share this one list, so a record cannot drop
// a row and still merge.
const EQUIVALENCE_CALLS = [
  ["--version"], ["--help"], ["manifest", "--json"], ["status", "--json"], ["vaults", "list", "--json"],
  ["search", "bench", "marker0007", "--limit", "10", "--json"], ["show", "bench", "finding-0001"],
  ["stats", "bench", "--json"], ["specs", "list", "--json"],
  ["patch", "bench", "finding-4998", "--old", "Revision 0.", "--new", "Revision 1.", "--json"],
];
const EQUIVALENCE_NAMES = EQUIVALENCE_CALLS.map(args => args.join(" "));
// #453 asks for these two platforms; a record of any other pair answers a different question.
const EXPECTED_PLATFORMS = ["darwin arm64", "linux x64"];
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
interface GateEntry { jitP50: number; aotP50: number; changePct: number; thresholdPct: number; met: boolean | null }
interface SessionMetric { startMs: number; idleRssMb: number; peakRssMb: number; searchMs: number[] }
interface PlatformRecord {
  [field: string]: unknown;
  schema: unknown; issue: unknown; platform: string; arch: string; commit: string; bun: string; runs: number; warmup: number;
  fixture: unknown; samples: Record<string, { jit: Record<string, unknown>[]; aot: Record<string, unknown>[] }>;
  mcpSessions: { jit: unknown[]; aot: unknown[] }; gate: Record<string, GateEntry>; summary: unknown;
  equivalenceHolds: boolean;
}
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value);
// A duration and an RSS are quantities a real call cannot report as zero or negative; a CPU time can round to 0 ms on a
// trivial call, so it is held to nonnegative only.
const positive = (value: unknown) => finite(value) && (value as number) > 0;
const nonnegative = (value: unknown) => finite(value) && (value as number) >= 0;
const OUTCOMES = ["works unchanged", "works with a named flag", "needs a code change"];
// AC2 asks for an outcome on every source assumption, so --merge holds a record to exactly the rows a run produces.
const ASSUMPTION_IDS = ["amem-version", "own-root-entry", "own-root-console", "package-root-skills", "inbox-worker", "spec-gitlink-worker"];
// AC1's classes, plus the informational AOT line; "unclassified" is not a class a record may carry.
const FINDING_CLASSES = ["fixable in source", "needs a build flag", "informational"];
const ARMS = ["jit", "plain", "asset"] as const;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === "string");
// AC1, AC2 and AC4 each leave something in a record beyond timings; a merge that took only samples would publish a
// receipt whose evidence sections are missing. The equivalence verdict is recomputed here, so a record cannot claim
// that both arms agreed while its own rows say otherwise.
function evidenceOf(name: string, record: Record<string, unknown>): boolean {
  const checkAot = record.checkAot as Record<string, unknown> | undefined;
  // AC1 asks what `bun check --aot` reported, so a record whose checker failed, or whose raw output was dropped, is not
  // evidence of anything: merging it would publish a receipt with a passing gate behind a broken check.
  if (!checkAot || !object(checkAot) || !Array.isArray(checkAot.findings) || checkAot.status !== 0 ||
    typeof checkAot.output !== "string") {
    throw new Error(`${name} carries no successful bun check --aot result with its raw output`);
  }
  for (const row of checkAot.findings) {
    if (!object(row) || typeof row.code !== "string" || !FINDING_CLASSES.includes(String(row.class))) {
      throw new Error(`${name} has a bun check --aot finding without a code and one of the classes ${FINDING_CLASSES.join(", ")}`);
    }
  }
  const build = record.build as Record<string, unknown> | undefined;
  for (const arm of ["plain", "asset"] as const) {
    const entry = build?.[arm] as Record<string, unknown> | undefined;
    if (!object(entry) || entry.status !== 0 || !finite(entry.bytes)) throw new Error(`${name} carries no successful ${arm} build`);
  }
  const assumptions = record.assumptions;
  if (!Array.isArray(assumptions) || assumptions.length === 0) throw new Error(`${name} carries no assumption rows`);
  for (const row of assumptions) {
    if (!object(row) || typeof (row as Record<string, unknown>).id !== "string" ||
      !OUTCOMES.includes(String((row as Record<string, unknown>).outcome))) {
      throw new Error(`${name} has an assumption row without an id and one of the three outcomes ${OUTCOMES.join(", ")}`);
    }
  }
  const assumptionIds = (assumptions as { id: string }[]).map(row => row.id);
  if (assumptionIds.join("\n") !== ASSUMPTION_IDS.join("\n")) {
    throw new Error(`${name} carries assumption rows ${assumptionIds.join(", ")} instead of the six #453 names: ${ASSUMPTION_IDS.join(", ")}`);
  }
  const probes = record.probes as Record<string, unknown> | undefined;
  for (const arm of ARMS) if (!object(probes?.[arm])) throw new Error(`${name} carries no ${arm} probes`);
  const equivalence = record.equivalence;
  if (!Array.isArray(equivalence) || equivalence.length === 0 || !equivalence.every(row => {
    const entry = row as Record<string, unknown>;
    return object(row) && typeof entry.call === "string" && typeof entry.same === "boolean";
  })) throw new Error(`${name} carries no equivalence rows with a call and a verdict`);
  const calls = (equivalence as { call: string }[]).map(row => row.call);
  if (calls.join("\n") !== EQUIVALENCE_NAMES.join("\n")) {
    throw new Error(`${name} compares ${calls.join(", ")} instead of the calls #453 names: ${EQUIVALENCE_NAMES.join(", ")}`);
  }
  if (!strings(record.drift) || !strings(record.mcpDrift)) throw new Error(`${name} carries no drift and mcpDrift lists`);
  return (equivalence as { same: boolean }[]).every(row => row.same) &&
    (record.drift as string[]).length === 0 && (record.mcpDrift as string[]).length === 0;
}
function readPlatformRecord(name: string): PlatformRecord {
  const file = resolve(name);
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`${name} is not a file`);
  const size = statSync(file).size;
  if (size > MAX_RECORD_BYTES) throw new Error(`${name} is ${size} bytes, above the ${MAX_RECORD_BYTES}-byte bound for one record`);
  const text = readFileSync(file, "utf8");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) {
    throw new Error(`${name} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${name} is not a JSON object`);
  const record = parsed as Record<string, unknown>;
  if (record.schema !== 1 || record.issue !== 453) throw new Error(`${name} is not a schema 1 record for issue 453`);
  for (const field of ["platform", "arch", "commit", "bun"]) {
    if (typeof record[field] !== "string" || record[field] === "") throw new Error(`${name} has no ${field}`);
  }
  for (const field of ["runs", "warmup"]) {
    if (!Number.isSafeInteger(record[field]) || (record[field] as number) < 0) throw new Error(`${name} has no ${field}`);
  }
  if ((record.runs as number) < MIN_RUNS) {
    throw new Error(`${name} holds ${String(record.runs)} runs; #453's Design needs at least ${MIN_RUNS} timed runs per operation`);
  }
  const runs = record.runs as number, samples = record.samples;
  if (!samples || typeof samples !== "object" || Array.isArray(samples)) throw new Error(`${name} has no samples`);
  const timed = Object.keys(samples as Record<string, unknown>);
  if (timed.join("\n") !== TIMED_OPS.join("\n")) {
    throw new Error(`${name} samples hold ${timed.join(", ")} instead of the timed operations ${TIMED_OPS.join(", ")}`);
  }
  for (const [op, arms] of Object.entries(samples as Record<string, unknown>)) {
    for (const arm of ["jit", "aot"] as const) {
      const rows = (arms as Record<string, unknown> | undefined)?.[arm];
      if (!Array.isArray(rows) || rows.length !== runs) {
        throw new Error(`${name} ${op} ${arm} holds ${Array.isArray(rows) ? rows.length : "no"} samples, not ${String(runs)}`);
      }
      for (const row of rows) {
        const sample = row as Record<string, unknown>;
        if (!positive(sample.wallMs) || !nonnegative(sample.cpuMs) || !positive(sample.rssMb)) {
          throw new Error(`${name} ${op} ${arm} has a sample without a positive wallMs and rssMb and a nonnegative cpuMs`);
        }
      }
    }
  }
  const sessions = record.mcpSessions as { jit?: unknown[]; aot?: unknown[] } | undefined;
  if (!Array.isArray(sessions?.jit) || !Array.isArray(sessions.aot) || sessions.jit.length !== runs || sessions.aot.length !== runs) {
    throw new Error(`${name} has no MCP sessions for ${String(runs)} runs`);
  }
  for (const arm of ["jit", "aot"] as const) {
    for (const row of sessions[arm]!) {
      const session = row as Record<string, unknown> | null;
      if (!session || typeof session !== "object" || !positive(session.startMs) || !positive(session.idleRssMb) ||
        !positive(session.peakRssMb) || !finite(session.status) || typeof session.toolsHash !== "string" ||
        typeof session.transcriptHash !== "string" || typeof session.stderr !== "string" || !strings(session.written) ||
        !Array.isArray(session.searchMs) || session.searchMs.length !== MCP_CALLS || !session.searchMs.every(positive)) {
        throw new Error(`${name} has an MCP ${arm} session without a positive startMs, idleRssMb, peakRssMb and ${String(MCP_CALLS)} vmem_search timings, and its two hashes`);
      }
    }
  }
  // AC4 compares the arms, so a record must agree with itself: the jit and aot session of one run carry the same
  // return code, transcript, tool list, stderr and written files, or its equivalence rows mean nothing.
  for (const index of sessions.jit.keys()) {
    for (const field of ["status", "transcriptHash", "toolsHash", "stderr", "written"] as const) {
      const jit = (sessions.jit[index] as Record<string, unknown>)[field], aot = (sessions.aot[index] as Record<string, unknown>)[field];
      if (JSON.stringify(jit) !== JSON.stringify(aot)) {
        throw new Error(`${name} MCP run ${index} has ${field} ${JSON.stringify(jit)} on jit and ${JSON.stringify(aot)} on aot`);
      }
    }
  }
  if (!record.gate || typeof record.gate !== "object" || Array.isArray(record.gate)) throw new Error(`${name} has no gate`);
  const gate = record.gate as Record<string, unknown>;
  const gated = Object.keys(gate);
  if (gated.join("\n") !== GATE_OPS.join("\n")) {
    throw new Error(`${name} gate holds ${gated.join(", ")} instead of the gated operations ${GATE_OPS.join(", ")}`);
  }
  for (const op of GATE_OPS) {
    const entry = gate[op] as Record<string, unknown> | undefined;
    if (!entry || typeof entry !== "object" || !finite(entry.jitP50) || !finite(entry.aotP50) || !finite(entry.changePct) ||
      !finite(entry.thresholdPct) || !(entry.met === null || typeof entry.met === "boolean")) {
      throw new Error(`${name} gate has no p50 pair, change, threshold and boolean-or-null met for ${op}`);
    }
  }
  if (!record.summary || typeof record.summary !== "object" || Array.isArray(record.summary)) throw new Error(`${name} has no summary`);
  const summary = record.summary as { cli?: Record<string, unknown>; mcp?: Record<string, unknown> };
  for (const op of TIMED_OPS) {
    if (!summary.cli?.[op] || typeof summary.cli[op] !== "object") throw new Error(`${name} summary has no statistics for ${op}`);
  }
  for (const field of ["sessions", "startMs", "idleRssMb", "peakRssMb", "searchMs"]) {
    if (!summary.mcp?.[field] || typeof summary.mcp[field] !== "object") throw new Error(`${name} summary.mcp has no ${field}`);
  }
  const holds = evidenceOf(name, record);
  if (record.equivalenceHolds !== holds) {
    throw new Error(`${name} claims equivalenceHolds ${String(record.equivalenceHolds)} but its own rows and drift give ${String(holds)}`);
  }
  return record as unknown as PlatformRecord;
}
if (values.has("--merge")) {
  const inputs = values.get("--merge")! as [string, string];
  if (!OUT) refuse("--merge needs --out");
  const [first, second] = inputs.map(readPlatformRecord) as [PlatformRecord, PlatformRecord];
  const id = (part: PlatformRecord) => `${part.platform} ${part.arch}`;
  if (id(first) === id(second)) throw new Error(`both records are ${id(first)}; --merge needs one record per platform`);
  const pair = [id(first), id(second)];
  for (const expected of EXPECTED_PLATFORMS) {
    if (!pair.includes(expected)) throw new Error(`--merge needs a ${expected} record; it was given ${pair.join(" and ")}`);
  }
  for (const field of ["commit", "bun", "runs", "warmup"] as const) {
    if (first[field] !== second[field]) {
      throw new Error(`${field} differs between ${id(first)} (${String(first[field])}) and ${id(second)} (${String(second[field])})`);
    }
  }
  if (JSON.stringify(first.fixture) !== JSON.stringify(second.fixture)) throw new Error(`the fixture differs between ${id(first)} and ${id(second)}`);
  // Every number the receipt reports is recomputed from the raw samples with the function a run itself uses, and must
  // reproduce what the record claims: a record whose samples and totals disagree is refused, not published.
  const derived = [first, second].map(part => {
    const { gate, summary } = derive(
      part.samples as unknown as Record<string, { jit: Sample[]; aot: Sample[] }>,
      part.mcpSessions as unknown as { jit: SessionMetric[]; aot: SessionMetric[] });
    for (const op of GATE_OPS) {
      const claimed = part.gate[op]!, computed = gate[op]!;
      for (const field of ["jitP50", "aotP50", "changePct", "thresholdPct", "met"] as const) {
        if (claimed[field] !== computed[field]) {
          throw new Error(`${id(part)} gate ${op} claims ${field} ${String(claimed[field])} but its samples give ${String(computed[field])}`);
        }
      }
    }
    agree(part.summary, summary, "summary", id(part));
    return { ...part, gate, summary };
  });
  const parts = derived as [PlatformRecord, PlatformRecord];
  // #453's Decisions define the gate as performance plus equivalence, so each platform's entry is its timing verdict
  // held to that platform's own equivalence rows; an operation the gate does not cover keeps null.
  const mergedGate = Object.fromEntries(GATE_OPS.map(op => [op, parts.map(part => {
    const timed = part.gate[op]!.met;
    return { platform: id(part), met: timed === null ? null : timed && part.equivalenceHolds };
  })]));
  const holds = parts.every(part => part.equivalenceHolds);
  writeReceipt(OUT, { schema: 1, issue: 453, measuredAt: new Date().toISOString(), commit: first.commit,
    bun: first.bun, runs: first.runs, warmup: first.warmup, fixture: first.fixture,
    gateBasis: "p50 wall on the gated operations and MCP start to tools/list, plus equivalence on both platforms",
    gate: mergedGate,
    gateMetEverywhere: Object.fromEntries(GATE_VERDICT_OPS.map(op => [op, mergedGate[op]!.every(entry => entry.met === true)])),
    equivalenceHolds: holds, summary: Object.fromEntries(parts.map(part => [id(part), part.summary])), platforms: parts });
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
  // AC1 classes every finding, so a diagnostic this table does not know stops the run instead of shipping as
  // "unclassified": a receipt that named neither class would answer a different question.
  const unclassified = findings.filter(finding => finding.class === "unclassified");
  if (unclassified.length) {
    fail("check-aot", { findings }, `bun check --aot reported ${unclassified.map(finding => finding.code).join(", ")}, which has no class; ` +
      "class it as fixable in source, needing a build flag or blocking before the run can record evidence");
  }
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
  if (result.status !== 0) {
    fail("build", { name, assets, command: `${BUN} compile bin/vmem.js ${assets.join(" ")}`, status: result.status, output, checkAot: check },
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

// The gate and the summary come from this one function, used by a run writing its own record and by --merge
// recomputing a record it is given, so a receipt's totals are reproducible from its samples.
function derive(samples: Record<string, { jit: Sample[]; aot: Sample[] }>, sessions: { jit: SessionMetric[]; aot: SessionMetric[] }) {
  const pair = (values: number[]) => ({ p50: pct(values, 50), p95: pct(values, 95) });
  const gate: Record<string, GateEntry> = {}, cli: Record<string, unknown> = {};
  for (const name of TIMED_OPS) {
    const rows = samples[name]!;
    const jitP50 = pct(rows.jit.map(sample => sample.wallMs), 50), aotP50 = pct(rows.aot.map(sample => sample.wallMs), 50);
    const changePct = (aotP50 - jitP50) / jitP50 * 100, gated = GATED_OPS.includes(name);
    gate[name] = { jitP50, aotP50, changePct, thresholdPct: GATE_THRESHOLD_PCT, met: gated ? changePct <= GATE_THRESHOLD_PCT : null };
    // Peak RSS is reported as a distribution and as the maximum reached, because the issue asks for p50 and p95 while
    // the docs quote the worst call.
    const arm = (list: Sample[]) => ({ runs: list.length, wallMs: pair(list.map(sample => sample.wallMs)),
      cpuMs: pair(list.map(sample => sample.cpuMs)),
      rssMb: { ...pair(list.map(sample => sample.rssMb)), peak: Math.max(...list.map(sample => sample.rssMb)) } });
    cli[name] = { gated, met: gate[name]!.met, changePct, jit: arm(rows.jit), aot: arm(rows.aot) };
  }
  const startJit = sessions.jit.map(session => session.startMs), startAot = sessions.aot.map(session => session.startMs);
  const startChange = (pct(startAot, 50) - pct(startJit, 50)) / pct(startJit, 50) * 100;
  gate["mcp start to tools/list"] = { jitP50: pct(startJit, 50), aotP50: pct(startAot, 50), changePct: startChange,
    thresholdPct: GATE_THRESHOLD_PCT, met: startChange <= GATE_THRESHOLD_PCT };
  const summary = { cli, mcp: {
    sessions: { jit: sessions.jit.length, aot: sessions.aot.length },
    startMs: { jit: pair(startJit), aot: pair(startAot), changePct: startChange, met: gate["mcp start to tools/list"]!.met },
    idleRssMb: { jit: pair(sessions.jit.map(session => session.idleRssMb)), aot: pair(sessions.aot.map(session => session.idleRssMb)) },
    peakRssMb: { jit: pair(sessions.jit.map(session => session.peakRssMb)), aot: pair(sessions.aot.map(session => session.peakRssMb)) },
    searchMs: { basis: "each session's p50 over its 10 vmem_search calls, then p50 and p95 across sessions",
      jit: pair(sessions.jit.map(session => pct(session.searchMs, 50))), aot: pair(sessions.aot.map(session => pct(session.searchMs, 50))) },
  } };
  return { gate, summary };
}

// A record may predate a leaf a later derivation adds, so the check walks the leaves the record claims and requires
// each claimed number to be the one its samples produce.
function agree(claimed: unknown, computed: unknown, path: string, who: string): void {
  if (claimed === null || typeof claimed !== "object") {
    if (claimed !== computed) {
      throw new Error(`${who} ${path} claims ${JSON.stringify(claimed)} but its samples give ${JSON.stringify(computed)}`);
    }
    return;
  }
  if (Array.isArray(claimed) || computed === null || typeof computed !== "object") throw new Error(`${who} ${path} is not an object`);
  for (const [key, value] of Object.entries(claimed)) agree(value, (computed as Record<string, unknown>)[key], `${path}.${key}`, who);
}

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
  inbox: { status: number | null; started: boolean; rows: number | null; more: number | null; control: string; error: string };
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

type Outcome = "works unchanged" | "works with a named flag" | "needs a code change";
function classify(pass: (probes: Probes) => boolean, plain: Probes, asset: Probes): Outcome {
  if (pass(plain)) return "works unchanged";
  if (pass(asset)) return "works with a named flag";
  return "needs a code change";
}
const resolvedOnDisk = (value: unknown) => Array.isArray(value) && !JSON.stringify(value).includes("$bunfs");

function assumptionRows(jit: Probes, plain: Probes, asset: Probes) {
  const onDisk = (value: unknown) => typeof value === "string" && value.length > 0 && !value.includes("$bunfs");
  const rows = [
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
      plain, asset, signal: "compiled entry calling runInboxSource, plus a bad-config control answered inside the worker",
      outcome: classify(p => p.inbox.started && p.inbox.control.includes("invalid JSON") && p.inbox.rows === jit.inbox.rows
        && p.inbox.more === jit.inbox.more, plain, asset) },
    { id: "spec-gitlink-worker", item: "self re-spawn with process.execPath and its own .ts path: src/spec-gitlinks.ts:63, reached by vmem spec create",
      plain, asset, signal: "spec create --json ok",
      outcome: classify(p => p.spec.status === jit.spec.status && p.spec.ok === jit.spec.ok, plain, asset) },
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

const check = readCheck();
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
  mcpRow("`vmem_search` ms (first call excluded, 10 per session)", session => pct(session.searchMs, 50)),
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
