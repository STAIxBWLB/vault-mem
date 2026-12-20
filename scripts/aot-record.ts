// The record core of the AOT measurement (#453), hardened for #455 AC7 and AC8: the floors and operations a record must
// meet, the reading of `bun check --aot`, the source-assumption outcomes, and the merge that publishes one receipt per
// platform.
//
// scripts/aot-measure.ts imports this for its own run and for --merge, and test/aot-measure.test.ts imports the same
// functions, so the evidence rules a test pins are the ones the run and the merge actually apply. Nothing here builds,
// spawns or times anything, so it can be imported by `bun test` without starting a measurement.
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

// #453's Design sets the floor: at least 15 timed runs per operation, so a receipt carries a distribution and not one
// call. --merge holds a record to the same floor, so a short run cannot be published beside a compliant one.
export const MIN_RUNS = 15;
// The operations #453 names. --merge checks a record carries every one of them, so a partial or hand-edited record
// cannot become an authoritative receipt; the script's OPS table asserts that it times exactly this list.
export const TIMED_OPS = ["--version", "search --json", "show", "stats --json", "patch --json"];
export const GATE_OPS = [...TIMED_OPS, "mcp start to tools/list"];
// The gate is 25% lower p50 wall on the CLI read path and on MCP start to tools/list; nothing else is gated.
export const GATE_THRESHOLD_PCT = -25;
export const GATED_OPS = ["search --json", "show"];
// The verdict is read from these three only: --version, stats and patch carry `met: null`, so counting them would
// report the gate unmet however well the gated operations do.
export const GATE_VERDICT_OPS = [...GATED_OPS, "mcp start to tools/list"];
// AC4 compares both arms on every call #453 names. The loop and --merge share this one list, so a record cannot drop
// a row and still merge.
export const EQUIVALENCE_CALLS = [
  ["--version"], ["--help"], ["manifest", "--json"], ["status", "--json"], ["vaults", "list", "--json"],
  ["search", "bench", "marker0007", "--limit", "10", "--json"], ["show", "bench", "finding-0001"],
  ["stats", "bench", "--json"], ["specs", "list", "--json"],
  ["patch", "bench", "finding-4998", "--old", "Revision 0.", "--new", "Revision 1.", "--json"],
];
export const EQUIVALENCE_NAMES = EQUIVALENCE_CALLS.map(args => args.join(" "));
// #453 asks for these two platforms; a record of any other pair answers a different question.
export const EXPECTED_PLATFORMS = ["darwin arm64", "linux x64"];
export const MAX_RECORD_BYTES = 8 * 1024 * 1024;
export const OUTCOMES = ["works unchanged", "works with a named flag", "needs a code change"];
// AC2 asks for an outcome on every source assumption, so --merge holds a record to exactly the rows a run produces.
export const ASSUMPTION_IDS = ["amem-version", "own-root-entry", "own-root-console", "package-root-skills", "inbox-worker", "spec-gitlink-worker"];
// AC1's classes, plus the informational AOT line; "unclassified" is not a class a record may carry.
export const FINDING_CLASSES = ["fixable in source", "needs a build flag", "informational"];
export const ARMS = ["jit", "plain", "asset"] as const;
// The MCP table prints how many calls it excluded as warm-up, so the count is one constant the record, the printed
// table and the merge all read (#455 AC8).
export const MCP_WARMUP = 5, MCP_CALLS = 10;
// Every timed session asks the server for this many hits per call, so a recorded hit count is read against the number
// the run asked for: the reader below and the run's own request take the limit from here.
export const MCP_SEARCH_LIMIT = 10;
// One script produces every section of a record, so a record whose evidence is missing, malformed or contradicts itself
// can only be replaced by measuring that platform again. Every refusal names that step (REVIEW.md).
const revisit = "rerun `bun scripts/aot-measure.ts` on this platform with the current script, then merge again";

export interface GateEntry { jitP50: number; aotP50: number; changePct: number; thresholdPct: number; met: boolean | null }
export interface SessionMetric { startMs: number; idleRssMb: number; peakRssMb: number; searchMs: number[] }
export interface Sample { wallMs: number; cpuMs: number; rssMb: number }
export interface CheckFinding {
  code: string; severity: string; count: number; files: string[]; example: string; class: string; because: string;
}
export interface PlatformRecord {
  [field: string]: unknown;
  schema: unknown; issue: unknown; platform: string; arch: string; commit: string; bun: string; runs: number; warmup: number;
  fixture: unknown; samples: Record<string, { jit: Record<string, unknown>[]; aot: Record<string, unknown>[] }>;
  mcpSessions: { jit: unknown[]; aot: unknown[] }; gate: Record<string, GateEntry>; summary: unknown;
  equivalenceHolds: boolean;
}
export interface Probes {
  statusCall: { status: number | null; agentMem: unknown };
  setup: { status: number | null; entryCommand: unknown; entryArgs: unknown; consoleModule: unknown; consoleChange: unknown;
    hostChange?: unknown; skills: { install: number; refused: number; first: string | undefined } };
  skills: { status: number | null; install: number; refused: number; first: string | undefined };
  spec: { status: number | null; ok: unknown; codes: string[] };
  inbox: { status: number | null; started: boolean; rows: number | null; more: number | null; control: string; error: string };
}
export type Outcome = "works unchanged" | "works with a named flag" | "needs a code change";

const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value);
// A duration and an RSS are quantities a real call cannot report as zero or negative; a CPU time can round to 0 ms on a
// trivial call, so it is held to nonnegative only.
const positive = (value: unknown) => finite(value) && (value as number) > 0;
const nonnegative = (value: unknown) => finite(value) && (value as number) >= 0;
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
// A session's tool list and transcript are recorded as the first 16 hex digits of their SHA-256, so an empty string or a
// word is not a hash a run wrote and proves nothing about what the session printed.
const digest16 = (value: unknown): boolean => typeof value === "string" && /^[0-9a-f]{16}$/.test(value);
// One call asks for at most MCP_SEARCH_LIMIT hits, so the count it reported is a whole number inside that request; a
// fraction or a count above the limit answers a call the session did not make.
const hitCount = (value: unknown): boolean =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MCP_SEARCH_LIMIT;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === "string");
// A list of names compared by joining hides a row boundary inside a value: rows "a\nb" and "c" join to the same text as
// rows a, b and c. Every list a record must match is compared by length and by position instead.
const misplaced = (listed: readonly string[], expected: readonly string[]): boolean =>
  listed.length !== expected.length || listed.some((entry, index) => entry !== expected[index]);
// src/setup.ts types ConsoleAction.change as a string: a clean fixture records "add" and the compiled entry "refused",
// so a probe is an action only when it names one of the writes a dry run may plan.
export const CONSOLE_ACTIONS = ["add", "replace", "unchanged"];
const consoleAction = (value: unknown) => typeof value === "string" && CONSOLE_ACTIONS.includes(value);
// The whole table src/setup.ts types a planned write with, `refused` and `none` included: the host action a dry run plans
// may be any of them, and the ones CONSOLE_ACTIONS does not hold are exactly the writes that registered nothing.
const SETUP_ACTIONS = [...CONSOLE_ACTIONS, "restore", "remove", "refused", "none"];
// A path a running install can read: masked paths stay, a path inside the embedded `$bunfs` does not.
const onDisk = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && !value.includes("$bunfs") && !/\s/.test(value);
// The acon plugin module src/setup.ts registers: it builds `join(root, "src", "ui", "plugin.ts")`, and the record masks
// that root, so the module is the same suffix under an absolute path or under one of the markers the mask writes. A bare
// word, a relative path or a module with another suffix is one the loader in src/plugins.ts would refuse, so a probe
// reporting it installed nothing and a record naming it proves nothing about the console entry.
const CONSOLE_MODULE = "/src/ui/plugin.ts";
const consoleModule = (value: unknown): boolean => {
  if (!onDisk(value)) return false;
  if (/^<(?:ROOT|FX|STAGE)>\/src\/ui\/plugin\.ts$/.test(value)) return true;
  return value.startsWith("/") && value.endsWith(CONSOLE_MODULE) && value.length > CONSOLE_MODULE.length;
};
const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
// The launcher an entry names, per arm: the on-disk package's entry runs Bun (masked to `<BUN>` where a measurement reads
// it, src/setup.ts defaultEntry), and a compiled arm's entry runs the executable the build step moved.
const bunLauncher = (value: unknown): boolean =>
  value === "<BUN>" || (onDisk(value) && /^bun(?:\.exe)?$/.test(basename(value)));
const vmemExecutable = (value: unknown): boolean => onDisk(value) && basename(value) === "vmem";
// `<root>/bin/vmem.js`: the module Bun runs for the on-disk package.
const packageModule = (value: string): boolean =>
  basename(value) === "vmem.js" && basename(value.slice(0, value.lastIndexOf("/"))) === "bin";
// An MCP entry a host can load is the ordered argv src/setup.ts defaultEntry writes for its arm, word for word: the
// on-disk package runs its module under the `--smol` its shebang names (`<bun> --smol <root>/bin/vmem.js mcp`), and a
// moved executable runs itself (`<root>/vmem mcp`). Order is part of the entry: Bun reads `<module> --smol` as an argument
// to the module, an extra flag is one the entry never had, and an executable handed `--smol <module> mcp` parses
// `--smol` as its own flag. The launcher is part of it too, so `/bin/false` with the right words after it launches
// nothing. A module inside the build's own `$bunfs` resolves for the code embedded in the executable and for nothing a
// host spawns, so an entry naming it starts no server.
const launchesMcp = (setup: Probes["setup"], shape: "module" | "compiled"): boolean => {
  const args = setup.entryArgs;
  if (!strings(args)) return false;
  if (shape === "compiled") return vmemExecutable(setup.entryCommand) && args.length === 1 && args[0] === "mcp";
  const module = args[1];
  return bunLauncher(setup.entryCommand) && args.length === 3 && args[0] === "--smol" && args[2] === "mcp" &&
    module !== undefined && packageModule(module) && onDisk(module);
};
// The host registration behind that entry: `setup codex --json` builds the entry before it plans the write, and it exits
// 0 while skill installation can still make progress, so a well-shaped entry can sit beside an action that installed
// nothing. An action that wrote nothing (refused, removed, none) is therefore not this evidence; a record measured
// before the probe recorded the action has no value here and is held to the entry alone.
const hostRegistered = (setup: Probes["setup"]): boolean =>
  setup.hostChange === undefined || consoleAction(setup.hostChange);

// AC1: what `bun check --aot` says about the entry point. The classes are the three the issue asks for.
export const CHECK_CLASS: Record<string, { kind: string; because: string }> = {
  TS100058: { kind: "fixable in source", because: "build the pattern from a constant, or precompile it; the run-time RegExp constructor works and does not block the build" },
  TS100098: { kind: "needs a build flag", because: "`--asset skills` embeds the read paths; measured: `skills export` installs 14 skills from that build and 0 from the plain one" },
  TS100173: { kind: "fixable in source", because: "in @staix/agent-mem, not here: its hooks worker must ship beside the executable and be found through process.execPath; it is not on the measured paths" },
  TS100175: { kind: "needs a build flag", because: "`--asset node_modules/.bun/@staix+agent-mem@<version>/node_modules/@staix/agent-mem` embeds the folder agent-mem lists at run time; a dependency finding, reached only on the amem paths" },
  AOT: { kind: "informational", because: "the compiler reports an operand type with no file or line and no build effect" },
};

// AC7: the checker writes its TS lines to stdout and its `AOT:` operand lines to stderr, so a record keeps both streams
// as one text and the findings are a reading of it. Every count is per line in that text, which is what lets --merge
// re-derive the findings from the output a record stores and refuse one whose findings do not follow from it.
//
// A text of nothing is not that evidence: a checker that printed nothing and a record whose output was dropped read
// the same, so both are refused. A transcript that carried the checker's own lines and no diagnostics is the clean case.
//
// Bun prints two shapes. A located diagnostic names its file and position -- `src/x.ts(41,12): warning TS100058: ...` --
// and an entry point it cannot find has no file to name: `error TS100160: Entry point "nope.ts" was not found`. Reading
// only the located shape dropped that error, so a transcript holding it classified as clean and merged under status 0.
export const blankCheckOutput = (output: string): boolean => output.trim() === "";
export function classifyCheck(output: string): { findings: CheckFinding[]; totalLines: number } {
  // Either terminator is a line ending: a text read on Windows ends its lines in CRLF, and splitting on LF alone left the
  // carriage return on every line, so neither diagnostic pattern matched and a transcript holding an error classified as
  // clean while its own count of nonblank lines still included it.
  const lines = output.split("\n").map(line => line.replace(/\r+$/, ""));
  const groups = new Map<string, { code: string; severity: string; count: number; files: string[]; example: string }>();
  const add = (code: string, severity: string, file: string, example: string) => {
    const group = groups.get(code) ?? { code, severity, count: 0, files: [], example };
    // A code is grouped once, and its severity is the worst any of its lines carries: an error printed after a warning
    // with the same code still fails the check, where keeping the first line's severity read the group as a warning.
    if (severity === "error" && group.severity !== "error") { group.severity = "error"; group.example = example; }
    group.count++;
    if (file && !group.files.includes(file)) group.files.push(file);
    groups.set(code, group);
  };
  for (const line of lines) {
    const located = /^(.+?)\(\d+,\d+\): (warning|error) (TS\d+): (.*)$/.exec(line);
    if (located) { add(located[3]!, located[2]!, located[1]!, located[4]!); continue; }
    const bare = /^(warning|error) (TS\d+): (.*)$/.exec(line);
    if (bare) { add(bare[2]!, bare[1]!, "", bare[3]!); continue; }
    if (line.startsWith("AOT: ")) add("AOT", "note", "", line);
  }
  const findings = [...groups.values()].map(group => ({ ...group,
    class: CHECK_CLASS[group.code]?.kind ?? "unclassified", because: CHECK_CLASS[group.code]?.because ?? "" }));
  return { findings, totalLines: lines.filter(line => line.trim() !== "").length };
}

// A state or vault file is read as text only when its bytes decode strictly. A replacement-character decode would report
// two different byte sequences as the same text, so a file this refuses is hashed by its bytes instead of by a reading of
// it. The byte-order mark is preserved: TextDecoder drops it unless `ignoreBOM` is set, and dropping it made a rewrite
// that only added the marker hash exactly as the file it replaced.
export const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export function decodeText(bytes: Uint8Array): string | undefined {
  try { return STRICT_UTF8.decode(bytes); } catch { return undefined; }
}

// Masking covers paths and times only, and the table lives here so a test imports the shapes the run applies. `$bunfs`
// is never masked: whether one appears is the finding.
//
// The log stamps to the minute (`YYYY-MM-DD HH:mm`) and a receipt time carries seconds, so the date pattern takes both:
// a seconds-only shape left a log line unmasked, and two arms whose patch calls straddled a minute boundary differed in
// the log digest by design.
const TIME_SHAPES: [RegExp, string][] = [
  [/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/g, "<TIME>"],
  [/\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?/g, "<TIME>"],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<UUID>"],
  [/\b\d+(?:\.\d+)? ?(?:ms|s)\b/g, "<DUR>"],
];
export function maskText(text: string, substitutions: [string, string][]): string {
  let masked = text;
  for (const [from, to] of substitutions) masked = masked.split(from).join(to);
  return TIME_SHAPES.reduce((value, [shape, to]) => value.replace(shape, to), masked);
}

// A file below the bound is read as text and masked before hashing; past it, or when its bytes are not UTF-8, its bytes
// are hashed in bounded chunks so neither a large file nor an invalid sequence has to be held whole.
export const SNAPSHOT_TEXT_LIMIT = 4 * 1024 * 1024;
const HASH_CHUNK = 1024 * 1024;
export function digestBytes(path: string): string {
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
// The files under `roots`, keyed by their own path and valued by a digest of their masked text, with each directory in
// `skip` left out. scripts/aot-measure.ts reads a fixture's vault and state through this before and after a call, and
// `changes` masks the names only once the two snapshots have been compared.
//
// A key used to be the masked path, so two paths the mask joins (two receipts named by their time, say) shared one:
// keeping the last digest let a rewrite of the other read as unchanged, sorting the digests let two files swap their
// contents unseen, and keeping them in path order still let a pair that moved one name on read as unchanged.
// A directory is recorded by its kind, empty ones included, and a skipped one is neither recorded nor walked. An entry
// that is neither a directory, a file nor a link is named by its kind from the directory entry and never opened, because opening a FIFO blocks until
// a writer appears and a socket cannot be read at all, and skipping them hid a call that left one behind.
export function snapshotTree(roots: readonly string[], skip: readonly string[], mask: (text: string) => string): Map<string, string> {
  const seen = new Map<string, string>();
  const add = (path: string, value: string) => { seen.set(path, value); };
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skip.includes(path)) continue;
        // A directory is an entry of its own, so a call that creates or removes an empty one is still seen (#467).
        add(path, "dir");
        walk(path);
      } else if (entry.isSymbolicLink()) add(path, "link:" + mask(readlinkSync(path)));
      else if (!entry.isFile()) {
        add(path, `special:${entry.isFIFO() ? "fifo" : entry.isSocket() ? "socket" : entry.isCharacterDevice() ? "char"
          : entry.isBlockDevice() ? "block" : "other"}`);
      } else {
        // Past 4 MiB a file is hashed by its bytes instead of being masked, because masking megabytes of text is what
        // the bound keeps out of every snapshot. It used to record the size alone, and a rewrite that kept the length read
        // as unchanged; an unmasked hash can report a difference the mask would have absorbed, but it cannot hide one.
        // The hash is read in bounded chunks, and a file below the bound that the strict decoder refuses is hashed by its
        // bytes too: a replacement-character decode would report two different byte sequences as the same text.
        let body: string | undefined;
        if (statSync(path).size <= SNAPSHOT_TEXT_LIMIT) {
          const text = decodeText(readFileSync(path));
          if (text !== undefined) body = mask(text);
        }
        const digest = body === undefined ? digestBytes(path) : createHash("sha256").update(body).digest("hex").slice(0, 16);
        add(path, body === undefined ? `unmasked:${digest}` : digest);
      }
    }
  };
  for (const root of roots) walk(root);
  return seen;
}

// The commit a record names: the one the caller gave in AOT_MEASURE_COMMIT, or HEAD looked up by `lookup`. A failed
// lookup is a problem the caller records rather than a throw, so --check still writes its receipt. A blank override is
// a problem too: it read as a commit and passed the check that a record names one, and a lookup that could not start
// (no git on PATH) threw past the handler that writes the receipt.
export function commitLookup(given: string | undefined,
  lookup: () => { status: number | null; signal?: string | number | null; deadline?: number; stdout: string; stderr: string }):
  { commit?: string; problem?: string } {
  if (given !== undefined) {
    return given.trim() === ""
      ? { problem: "AOT_MEASURE_COMMIT is set but blank; unset it to read HEAD, or set it to the commit the run measures" }
      : { commit: given.trim() };
  }
  let result: ReturnType<typeof lookup>;
  try { result = lookup(); } catch (error) {
    return { problem: `git rev-parse HEAD could not start: ${error instanceof Error ? error.message : String(error)}; ` +
      "put git on PATH, or set AOT_MEASURE_COMMIT to the commit the run measures" };
  }
  if (result.status !== 0) return { problem: `git rev-parse HEAD ${howEnded(result)}: ${result.stderr.trim() || "no stderr"}` };
  // A wrapper can keep git's exit status and drop its output, and an empty commit read as a named one.
  return result.stdout.trim() === ""
    ? { problem: "git rev-parse HEAD exited 0 but printed no commit; set AOT_MEASURE_COMMIT to the commit the run measures" }
    : { commit: result.stdout.trim() };
}

// What an MCP session may print on each stream, counted over the whole session: a server that printed without end grew
// the buffers until the run ran out of memory. The count is of every byte read, not of the text still buffered, because
// the reader consumes a line at a time and a buffer measure let complete frames stream past the bound; and it is taken
// before decoding, because a count of decoded characters let multibyte output run to three times the bound. The answer
// says the stream went past it, and the caller names that as the session's problem.
export function streamBudget(limit: number): (stream: string, bytes: number) => boolean {
  const read = new Map<string, number>();
  return (stream, bytes) => {
    const total = (read.get(stream) ?? 0) + bytes;
    read.set(stream, total);
    return total > limit;
  };
}

// The UTC calendar day of an instant. The fixture runs with TZ=UTC, so this is the day src/writer.ts stamps a write with
// (`localDate`); reading the runner's own zone instead compared one day against another wherever the two zones differ.
export function calendarDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}
// A write is stamped with the calendar date and a summary such as `stats` can print it, so a pair of calls that straddles
// UTC midnight can differ in that date alone. The date cannot be taken back out of a write's digest, so such a pair is
// not observed again and judged on what the second look shows: the pair waits instead when midnight is nearer than
// `margin` (the most the two calls can take), by the milliseconds this returns.
export function rolloverWait(now: Date, margin: number): number {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const left = midnight - now.getTime();
  return left < margin ? left + 1_000 : 0;
}
// A pair that still crossed midnight keeps its observations, and a difference it shows names the crossing as a possible
// cause with the step that settles it. A failure or difference is never replaced by a second observation.
export function rolloverCause(before: Date, after: Date): string {
  const from = calendarDay(before), to = calendarDay(after);
  return from === to ? "" : `the pair ran from ${from} into ${to} (UTC), so a dated write or summary can differ by that ` +
    "date alone; run --check again away from midnight";
}

// The environment every fixture call runs under: its own homes, a fixed path and locale, fixed Git identity and dates,
// and the agent hosts' homes emptied, so the two arms differ only in which executable runs.
export const FIXED_DATE = "2026-01-01T00:00:00Z";
const SYSTEM_PATH = "/usr/bin:/bin";
export function fixtureEnv(dirs: { home: string; state: string; amem: string; hub: string; tmp: string; bin: string }): Record<string, string> {
  return {
    HOME: dirs.home, VMEM_HOME: dirs.state, AMEM_HOME: dirs.amem, AGENTHUB_HOME: dirs.hub, TMPDIR: dirs.tmp,
    PATH: `${dirs.bin}:${SYSTEM_PATH}`, LANG: "C", NO_COLOR: "1", CODEX_THREAD_ID: "aot-measure",
    GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", TZ: "UTC",
    CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", KIMI_CODE_HOME: "", PI_CODING_AGENT_DIR: "",
  };
}

// One rule for every MCP frame, whether it arrives while a call is pending or after stdin closes: a line is either a
// response carrying a numeric id, or a notification naming a method with no result. A result that answers no id is a
// frame this session never asked for, so a server printing one beside its answers is named instead of skipped.
//
// A notification's envelope is checked too: `params` is an object when it is there at all, because the pinned MCP client
// rejects an array or a string there, so a server that sends one is named instead of read as a well-formed notification.
export function frameProblem(line: string): string | undefined {
  let message: unknown;
  try { message = JSON.parse(line); } catch { return "is not JSON"; }
  if (message === null || typeof message !== "object" || Array.isArray(message)) return "is not a JSON-RPC 2.0 object";
  const frame = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
  if (frame.jsonrpc !== "2.0") return "is not JSON-RPC 2.0";
  if (frame.id !== undefined) {
    if (typeof frame.id !== "number") return "carries an id that is not a number";
    // A response is an id with exactly one of result and error. The pinned MCP client rejects one that also names a
    // method or params, and the comparison reads only the result, so the rest of the envelope is checked here.
    const id = `answers id ${String(frame.id)}`;
    if (frame.method !== undefined || frame.params !== undefined) return `${id} and names a method or params`;
    if (frame.result === undefined && frame.error === undefined) return `${id} with neither a result nor an error`;
    if (frame.result !== undefined && frame.error !== undefined) return `${id} with both a result and an error`;
    return undefined;
  }
  if (typeof frame.method !== "string") return "answers no id and names no method";
  if (frame.result !== undefined || frame.error !== undefined) {
    return `names ${JSON.stringify(frame.method)} and carries a result without an id`;
  }
  if (frame.params !== undefined && !object(frame.params)) {
    return `names ${JSON.stringify(frame.method)} and carries params that are not an object`;
  }
  return undefined;
}

// A client reads a server's capabilities before it asks for a tool list, so the initialize answer is evidence in its own
// right: the result must carry the revision this session asked for, announce `capabilities.tools` as an object (not an
// array, which JSON Schema's `type: object` refuses), name `listChanged` as a boolean when it is there, and name a
// `serverInfo` with a string name and version. tools/list is asked only after this passes, so a server whose answer a
// client would reject is never judged on a table it should not have been asked for.
export function initializeProblem(message: unknown, revision: string): string | undefined {
  if (!object(message)) return "is not a JSON-RPC 2.0 object";
  const frame = message as { jsonrpc?: unknown; error?: unknown; result?: unknown };
  if (frame.jsonrpc !== "2.0") return "is not JSON-RPC 2.0";
  if (frame.error !== undefined) return "carries an error";
  if (!object(frame.result)) return "carries no result object";
  const result = frame.result as { protocolVersion?: unknown; capabilities?: unknown; serverInfo?: unknown };
  if (result.protocolVersion !== revision) {
    return `names protocolVersion ${JSON.stringify(result.protocolVersion)} instead of ${JSON.stringify(revision)}`;
  }
  if (!object(result.capabilities)) return "names no capabilities object";
  const tools = (result.capabilities as { tools?: unknown }).tools;
  if (tools === undefined) return "announces no capabilities.tools";
  if (!object(tools)) return "names capabilities.tools as something other than an object";
  const listChanged = (tools as { listChanged?: unknown }).listChanged;
  if (listChanged !== undefined && typeof listChanged !== "boolean") {
    return `names capabilities.tools.listChanged as ${typeof listChanged} instead of a boolean`;
  }
  if (!object(result.serverInfo)) return "names no serverInfo object";
  const info = result.serverInfo as { name?: unknown; version?: unknown };
  if (typeof info.name !== "string" || typeof info.version !== "string") {
    return "names a serverInfo without a string name and version";
  }
  return undefined;
}

/** How a call ended, so a row names the deadline it ran past instead of a bare null status. */
export function howEnded(result: { status: number | null; signal?: string | number | null; deadline?: number }): string {
  return result.status !== null ? `exited ${String(result.status)}`
    : `did not exit (signal ${String(result.signal ?? "none")}${result.deadline === undefined ? "" : `, ${String(result.deadline / 1000)} s deadline`})`;
}

// Bun reports the deadline separately from the exit code, and sets it while still answering 0 when the direct process
// exited and a descendant held an output pipe: the output read stops at the deadline, so a truncated transcript would
// otherwise be compared as the call's whole answer. A call past its deadline did not exit, whatever its code says.
export function callEnd(result: { exitCode: number | null; signalCode?: string | number | null;
  exitedDueToTimeout?: boolean }): { status: number | null; signal: string | number | null } {
  const timedOut = result.exitedDueToTimeout === true;
  return { status: timedOut ? null : result.exitCode, signal: result.signalCode ?? (timedOut ? "timeout" : null) };
}

/**
 * What a later snapshot holds that an earlier one did not, or holds under a different digest, path by path. `name` is
 * told whether the path was in the earlier snapshot, so a caller can name an entry the call created differently from
 * one it rewrote or removed. A `%` or `=` in a name is percent-encoded, so the first `=` always ends the name: a name
 * holding one could otherwise read as another name whose value, a link target say, held the rest.
 */
export function changes(before: Map<string, string>, after: Map<string, string>,
  name: (path: string, existed: boolean) => string = path => path): string[] {
  const out: string[] = [];
  const named = (path: string, existed: boolean) => name(path, existed).replace(/%/g, "%25").replace(/=/g, "%3D");
  for (const [path, hash] of after) if (before.get(path) !== hash) out.push(`${named(path, before.has(path))}=${hash}`);
  for (const path of before.keys()) if (!after.has(path)) out.push(`${named(path, true)}=removed`);
  return out.sort();
}

/**
 * How --check names a path one arm wrote, so the two arms' lists can be compared. A path that existed before the call
 * keeps its own name with only the fixture root masked: masking its time-derived name too let JIT rewrite one of two
 * identical timestamp-named siblings and AOT the other, and both read as the same write (#467). A path the call created
 * carries a `new:` prefix, so an existing file literally named `<TIME>.md` that one arm rewrote does not match a
 * timestamped file the other arm created, and only the part below its deepest ancestor in `before` is masked: its
 * time-derived name differs between the arms by design, while an existing parent is one arm's choice of where to write,
 * and masking it let JIT create a child under one timestamp-named directory and AOT under its sibling as one write.
 * Every `<` in a created name is doubled before masking, so a placeholder can only come from the mask (a directory
 * literally named `<TIME>` is not a timestamped one), and the escaped `<` still bounds the shapes the mask matches.
 * Given the `after` snapshot, each created directory that holds entries carries a `<G:...>` tag, a digest of its
 * entries' names and digests below it: masking flattened two created timestamp-named directories into one, so JIT
 * writing two children into one of them and AOT one into each read as the same write (#472). The tag cannot come from
 * a name, since every `<` in a created name is doubled. The created part is masked as one string, so a substitution
 * spanning created segments still applies, and the tags are placed at segment boundaries afterwards (#476).
 */
export function writtenName(root: string, mask: (text: string) => string,
  before: ReadonlyMap<string, string> = new Map(), after?: ReadonlyMap<string, string>): (path: string, existed: boolean) => string {
  const escape = (text: string) => text.replace(/</g, "<<");
  // One index of `after`, children by parent, built once: a group tag walks only its own subtree (#476).
  const children = new Map<string, string[]>();
  for (const path of after?.keys() ?? []) {
    const parent = path.slice(0, path.lastIndexOf("/"));
    const list = children.get(parent);
    if (list === undefined) children.set(parent, [path]); else list.push(path);
  }
  const subtree = (dir: string): string[] => {
    const out: string[] = [], stack = [...(children.get(dir) ?? [])];
    for (let path = stack.pop(); path !== undefined; path = stack.pop()) {
      out.push(path);
      stack.push(...(children.get(path) ?? []));
    }
    return out;
  };
  // The created part of `path` below `base`, masked as one string, with the tag of each created directory deeper than
  // `top` inserted where that directory's own masked name ends at a `/` (or at the end) of the masked whole. A
  // substitution that spans a directory's boundary leaves no such place, so its tag moves to the next boundary that has
  // one, or to the end: the tag still counts, and the substitution is still applied across the segments.
  const named = (base: string, top: string, path: string): string => {
    const whole = mask(escape(path.slice(base.length)));
    let out = "", at = 0, pending = "";
    for (let cut = path.indexOf("/", top.length + 1); ; cut = path.indexOf("/", cut + 1)) {
      const dir = cut < 0 ? path : path.slice(0, cut);
      pending += group(base, dir);
      const end = cut < 0 ? whole.length : mask(escape(dir.slice(base.length))).length;
      const fits = cut < 0 || (end >= at && whole[end] === "/" &&
        whole.startsWith(mask(escape(dir.slice(base.length)))));
      if (fits && pending !== "") { out += whole.slice(at, end) + pending; at = end; pending = ""; }
      if (cut < 0) break;
    }
    return out + whole.slice(at);
  };
  const groups = new Map<string, string>();
  const group = (base: string, dir: string): string => {
    if (after === undefined || after.get(dir) !== "dir") return "";
    const cached = groups.get(dir);
    if (cached !== undefined) return cached;
    const rows = subtree(dir).map(path => [named(base, dir, path), after.get(path) ?? ""]);
    // Serialized as JSON tuples, so a newline or `=` in a name or link target cannot make one entry read as two.
    // Sorted by the whole serialized tuple, so two entries whose masked names tie still have one order.
    const serialized = rows.map(row => JSON.stringify(row)).sort();
    const tag = rows.length === 0 ? ""
      : `<G:${createHash("sha256").update(`[${serialized.join(",")}]`).digest("hex").slice(0, 8)}>`;
    groups.set(dir, tag);
    return tag;
  };
  // Only the leading root is replaced: a later copy of the root inside the path is part of the fixture-relative name.
  return (path, existed) => {
    if (path !== root && !path.startsWith(`${root}/`)) return existed ? path : `new:${mask(escape(path))}`;
    if (existed) return `<FX>${path.slice(root.length)}`;
    let kept = path.lastIndexOf("/");
    while (kept > root.length && !before.has(path.slice(0, kept))) kept = path.lastIndexOf("/", kept - 1);
    kept = Math.max(kept, root.length);
    if (after === undefined) return `new:<FX>${escape(path.slice(root.length, kept))}${mask(escape(path.slice(kept)))}`;
    return `new:<FX>${escape(path.slice(root.length, kept))}${named(path.slice(0, kept), path.slice(0, kept), path)}`;
  };
}

/** The part of a fixture --check reads for writes: its vault and its vmem state outside the derived indexes. */
export interface WriteFixture { root: string; vault: string; state: string }
export function fixtureSnapshot(fx: WriteFixture, mask: (text: string) => string): Map<string, string> {
  return snapshotTree([fx.vault, fx.state], [join(fx.state, "indexes")], mask);
}
/** What a call wrote in the fixture since `before`, each path named the way `writtenName` says. */
export function fixtureWrites(before: Map<string, string>, fx: WriteFixture, mask: (text: string) => string): string[] {
  const after = fixtureSnapshot(fx, mask);
  return changes(before, after, writtenName(fx.root, mask, before, after));
}

/**
 * The entries one arm wrote and the other did not, counted, so a call that wrote only on one side names them. Two
 * masked entries can be equal, and a filter on membership alone dropped an entry both arms held a different number of
 * times, leaving the detail empty (#467). Entries are compared as written, and each is masked by time only for display.
 */
export function writtenDifference(jit: readonly string[], aot: readonly string[]): string {
  // `changes` encodes `%` and `=` in the name; the mask runs on the decoded name, so `run%3D2s` cannot hide a duration.
  const shown = (entry: string) => {
    const cut = entry.indexOf("=");
    const name = (cut < 0 ? entry : entry.slice(0, cut)).replace(/%3D/g, "=").replace(/%25/g, "%");
    // A decoded name holding `=` (or starting with a quote) is quoted, so it cannot read as a shorter name and a value.
    const masked = maskText(name, []);
    const quoted = masked.includes("=") || masked.startsWith('"') ? JSON.stringify(masked) : masked;
    return quoted + (cut < 0 ? "" : maskText(entry.slice(cut), []));
  };
  const count = (list: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const entry of list) counts.set(entry, (counts.get(entry) ?? 0) + 1);
    return counts;
  };
  const fromJit = count(jit), fromAot = count(aot);
  const odd = [...new Set([...jit, ...aot])].sort()
    .filter(entry => fromJit.get(entry) !== fromAot.get(entry))
    .map(entry => `${shown(entry)} (jit ${fromJit.get(entry) ?? 0}, aot ${fromAot.get(entry) ?? 0})`);
  return odd.length === 0 ? "" : `files written differ: ${odd.slice(0, 3).join(", ")}`;
}

// AC2: the outcome of one source assumption, decided by the plain build first and the `--asset skills` build second.
// A run writes each row with this function, and --merge recomputes every row with it from the record's own probes.
export function assumptionOutcome(id: string, jit: Probes, plain: Probes, asset: Probes): Outcome {
  const decide = (pass: (probes: Probes) => boolean): Outcome =>
    pass(plain) ? "works unchanged" : pass(asset) ? "works with a named flag" : "needs a code change";
  switch (id) {
    case "amem-version":
      return decide(p => p.statusCall.status === 0 && p.statusCall.agentMem === jit.statusCall.agentMem);
    // A compiled arm's entry is its own command, and a setup write that exited nonzero registered nothing: the same
    // accepted command line with no successful write behind it would otherwise read as the entry the JIT reference has.
    case "own-root-entry":
      return decide(p => p.setup.status === 0 && p.setup.status === jit.setup.status && hostRegistered(p.setup) &&
        launchesMcp(p.setup, "compiled"));
    case "own-root-console":
      return decide(p => p.setup.status === 0 && consoleModule(p.setup.consoleModule) && consoleAction(p.setup.consoleChange) &&
        p.setup.consoleChange === jit.setup.consoleChange);
    // `skills export` exits 0 when one skill installed and another was refused, so the count of refusals is part of what
    // an arm tells: an arm that installed as many skills as the JIT arm and refused the rest is not working the same way.
    case "package-root-skills":
      return decide(p => p.skills.status === jit.skills.status && p.skills.install === jit.skills.install && p.skills.refused === 0);
    case "inbox-worker":
      return decide(p => p.inbox.status === 0 && p.inbox.started && p.inbox.control.includes("invalid JSON") &&
        p.inbox.rows === jit.inbox.rows && p.inbox.more === jit.inbox.more);
    case "spec-gitlink-worker":
      return decide(p => p.spec.status === jit.spec.status && p.spec.ok === jit.spec.ok);
  }
  throw new Error(`assumption ${id} has no outcome rule`);
}

// AC8's first premise: an outcome is relative to the JIT reference, so a reference that did nothing would make a broken
// arm look equal to it -- both probes failing gives "works unchanged". Each assumption therefore names the affirmative
// result its own reference must show, and --merge refuses a record whose JIT probes do not show it.
export const REFERENCE_PROBES: Record<string, { pass: (jit: Probes) => boolean; needs: string }> = {
  "amem-version": { pass: jit => jit.statusCall.status === 0 && typeof jit.statusCall.agentMem === "string" && jit.statusCall.agentMem !== "",
    needs: "a JIT status call that exits 0 and names an agent-mem version" },
  "own-root-entry": { pass: jit => jit.setup.status === 0 && hostRegistered(jit.setup) && launchesMcp(jit.setup, "module"),
    needs: "a JIT setup write that exits 0, registers its host action and installs the `mcp` entry as a Bun launcher with entryArgs exactly `--smol <root>/bin/vmem.js mcp`" },
  "own-root-console": { pass: jit => jit.setup.status === 0 && consoleModule(jit.setup.consoleModule) && consoleAction(jit.setup.consoleChange),
    needs: "a JIT setup write that registers the console entry (`add`, `replace` or `unchanged`) with the module src/setup.ts builds, `<root>/src/ui/plugin.ts`" },
  "package-root-skills": { pass: jit => jit.skills.status === 0 && jit.skills.install > 0 && jit.skills.refused === 0,
    needs: "a JIT skills export that installs a skill and refuses none" },
  "inbox-worker": { pass: jit => jit.inbox.status === 0 && jit.inbox.started && jit.inbox.control.includes("invalid JSON"),
    needs: "a JIT inbox worker that starts and refuses a malformed config" },
  "spec-gitlink-worker": { pass: jit => jit.spec.status === 0 && jit.spec.ok === true,
    needs: "a JIT gitlink scan that exits 0 with ok" },
};

// The MCP table's own sentence about what it measured; the merge holds a record to it, so a record cannot print a
// warm-up count the check did not run (#455 AC8).
export const searchBasis = (): string =>
  `each session's p50 over its ${MCP_CALLS} timed vmem_search calls (the first ${MCP_WARMUP} warm-up calls are excluded), ` +
  "then p50 and p95 across sessions";

// A record may predate a leaf a later derivation adds, so the check walks the leaves the record claims and requires
// each claimed number to be the one its samples produce.
export function agree(claimed: unknown, computed: unknown, path: string, who: string): void {
  if (claimed === null || typeof claimed !== "object") {
    if (claimed !== computed) {
      throw new Error(`${who} ${path} claims ${JSON.stringify(claimed)} but its samples give ` +
        `${JSON.stringify(computed)}; ${revisit}`);
    }
    return;
  }
  if (Array.isArray(claimed) || computed === null || typeof computed !== "object") {
    throw new Error(`${who} ${path} is not an object; ${revisit}`);
  }
  for (const [key, value] of Object.entries(claimed)) agree(value, (computed as Record<string, unknown>)[key], `${path}.${key}`, who);
}

export function pct(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

// The gate and the summary come from this one function, used by a run writing its own record and by --merge
// recomputing a record it is given, so a receipt's totals are reproducible from its samples.
export function derive(samples: Record<string, { jit: Sample[]; aot: Sample[] }>,
  sessions: { jit: SessionMetric[]; aot: SessionMetric[] }) {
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
    searchMs: { basis: searchBasis(),
      jit: pair(sessions.jit.map(session => pct(session.searchMs, 50))), aot: pair(sessions.aot.map(session => pct(session.searchMs, 50))) },
  } };
  return { gate, summary };
}

// The probes AC2's outcomes are decided from: a record whose assumption rows cannot even be read would otherwise crash
// the recomputation instead of being refused with a reason.
function probeEvidence(name: string, arm: string, value: unknown): void {
  const missing = (field: string) => new Error(`${name} carries no readable ${arm} probes: ${field} is missing; ${revisit}`);
  if (!object(value)) throw new Error(`${name} carries no ${arm} probes; ${revisit}`);
  const { statusCall, setup, skills, spec, inbox } = value;
  if (!object(statusCall) || !("status" in statusCall) || !("agentMem" in statusCall)) throw missing("statusCall");
  if (!object(setup) || !["status", "entryArgs", "entryCommand", "consoleModule", "consoleChange"].every(key => key in setup)) {
    throw missing("setup");
  }
  // The planned host action is optional -- a record measured before the probe recorded it reads on the entry alone -- but a
  // value the action table does not name reports nothing about whether the write would have registered.
  if (setup.hostChange !== undefined &&
    !(typeof setup.hostChange === "string" && SETUP_ACTIONS.includes(setup.hostChange))) {
    throw new Error(`${name} records a ${arm} host action of ${JSON.stringify(setup.hostChange)}; record the action the ` +
      `setup dry run plans, one of ${SETUP_ACTIONS.join(", ")}, then measure again`);
  }
  // Skill counts are actions a run counted, so each is a whole number of zero or more; a fraction or a negative count
  // reports nothing an export or a setup dry run did.
  const counts = (value: unknown): boolean => object(value) && count(value.install) && count(value.refused);
  if (!counts(setup.skills)) throw missing("setup.skills install and refused as whole counts");
  if (!object(skills) || !("status" in skills) || !counts(skills)) throw missing("skills install and refused as whole counts");
  if (!object(spec) || !("status" in spec) || !("ok" in spec)) throw missing("spec");
  if (!object(inbox) || !("status" in inbox) || !("rows" in inbox) || !("more" in inbox) ||
    typeof inbox.started !== "boolean" || typeof inbox.control !== "string") throw missing("inbox");
  // A worker that started and exited 0 answered a page, so its rows and more are whole counts; one that did not start
  // has no page, and its failure representation (null, or a count it printed before failing) stays readable.
  const page = (value: unknown) => inbox.status === 0 && inbox.started ? count(value) : value === null || count(value);
  if (!page(inbox.rows) || !page(inbox.more)) throw missing("inbox rows and more as whole counts on a started worker's page");
}

// AC1, AC2 and AC4 each leave something in a record beyond timings; a merge that took only samples would publish a
// receipt whose evidence sections are missing. The equivalence verdict is recomputed here, so a record cannot claim
// that both arms agreed while its own rows say otherwise.
export function evidenceOf(name: string, record: Record<string, unknown>): boolean {
  const checkAot = record.checkAot as Record<string, unknown> | undefined;
  // Each refusal names what the reader can do next (REVIEW.md): a reading the record carries can be rebuilt from its own
  // raw output, while a raw output that was never written can only be produced by measuring that platform again.
  const regenerate = "regenerate the record's classification from its raw output before merging";
  const rerun = "rerun the measurement on this platform so its raw output is recorded";
  // AC1 asks what `bun check --aot` reported, so a record whose checker failed, or whose raw output was dropped, is not
  // evidence of anything: merging it would publish a receipt with a passing gate behind a broken check.
  if (!checkAot || !object(checkAot) || !Array.isArray(checkAot.findings) || checkAot.status !== 0 ||
    typeof checkAot.output !== "string" || blankCheckOutput(checkAot.output)) {
    throw new Error(`${name} carries no successful bun check --aot result with its raw output; ${rerun}`);
  }
  // `bun check --aot` exits nonzero on an error, so a successful status beside an error line is a transcript whose exit
  // and text disagree: the checker found the entry unusable and reported success around it. The severity is read from the
  // raw output rather than the findings, so editing the findings cannot hide it, and it is read before the classes below:
  // an entry point the checker cannot find has no file and no class, so the class rule would otherwise report it as an
  // unclassified finding and never name the entry to fix.
  const reading = classifyCheck(checkAot.output);
  // The findings are re-derived below, and the three summary fields beside them are a reading of the same text: a record
  // whose `exit`, `blank` or `unclassified` contradicts its status and raw output claims a check that ran differently
  // from the one it recorded. Each field is optional, because a record written before that field existed carries none of
  // them, and each one present is held to what the status and the output say.
  const derivedExit = checkAot.status === 0 ? 0 : 1, derivedBlank = blankCheckOutput(checkAot.output);
  const derivedUnclassified = reading.findings.filter(row => row.class === "unclassified").map(row => row.code);
  const contradiction = (field: string, claimed: unknown, actual: unknown) =>
    new Error(`${name} checkAot records ${field} ${JSON.stringify(claimed)} where its status and raw output give ` +
      `${JSON.stringify(actual)}; ${regenerate}`);
  if (checkAot.exit !== undefined && checkAot.exit !== derivedExit) throw contradiction("exit", checkAot.exit, derivedExit);
  if (checkAot.blank !== undefined && checkAot.blank !== derivedBlank) throw contradiction("blank", checkAot.blank, derivedBlank);
  // `ended` is how the checker call ended, and a status of 0 beside a call that never exited is the one shape a row can
  // contradict without touching the output. Only a status of 0 reaches this point, so the ended text has to say so too.
  if (checkAot.ended !== undefined && checkAot.ended !== "exited 0") {
    throw contradiction("ended", checkAot.ended, "exited 0");
  }
  if (checkAot.unclassified !== undefined &&
    (!strings(checkAot.unclassified) || misplaced(checkAot.unclassified as string[], derivedUnclassified))) {
    throw contradiction("unclassified", checkAot.unclassified, derivedUnclassified);
  }
  const failed = reading.findings.filter(row => row.severity === "error");
  if (failed.length > 0) {
    throw new Error(`${name} records ${failed.map(row => row.code).join(", ")} as an error in its bun check ` +
      "--aot output beside a successful status; run `bun check --aot bin/vmem.js` by hand, fix the entry it names, then measure again");
  }
  for (const row of checkAot.findings) {
    if (!object(row) || typeof row.code !== "string" || typeof row.severity !== "string" ||
      !Number.isSafeInteger(row.count) || !strings(row.files) || typeof row.example !== "string" ||
      !FINDING_CLASSES.includes(String(row.class))) {
      throw new Error(`${name} has a bun check --aot finding without a code and one of the classes ` +
        `${FINDING_CLASSES.join(", ")}; ${regenerate}`);
    }
  }
  // AC8: the raw output is the evidence and the findings are a reading of it, so a dropped AOT row, or a reading that
  // contradicts the text it claims to summarise, is refused here and cannot travel to a published receipt. The rows are
  // compared as typed rows, field by field, with the file list element by element: a joined string would let a dropped
  // row survive folded into another row's example, or a comma inside a file name answer for two files.
  const recordedRows = checkAot.findings as CheckFinding[];
  if (recordedRows.length !== reading.findings.length) {
    throw new Error(`${name} checkAot lists ${String(recordedRows.length)} finding(s) where its raw output holds ` +
      `${String(reading.findings.length)} (${reading.findings.map(row => row.code).join(", ") || "no findings"}); ${regenerate}`);
  }
  recordedRows.forEach((row, index) => {
    const derived = reading.findings[index]!;
    if (row.code !== derived.code) {
      throw new Error(`${name} checkAot row ${String(index + 1)} is ${row.code} where its raw output holds ` +
        `${derived.code}; ${regenerate}`);
    }
    for (const field of ["severity", "count", "class", "example", "files"] as const) {
      const claimed = JSON.stringify(row[field]), actual = JSON.stringify(derived[field]);
      if (claimed !== actual) {
        throw new Error(`${name} checkAot finding ${row.code} records ${field} ${claimed} where its raw output holds ` +
          `${actual}; ${regenerate}`);
      }
    }
  });
  if (checkAot.totalLines !== reading.totalLines) {
    throw new Error(`${name} checkAot totalLines is ${String(checkAot.totalLines)} but its raw output has ` +
      `${reading.totalLines} lines; ${regenerate}`);
  }
  const build = record.build as Record<string, unknown> | undefined;
  // A zero-byte executable is a build that failed at its last step, so the size is held to a positive integer beside
  // the status: a receipt quoting either alone would say the arm was built.
  for (const arm of ["plain", "asset"] as const) {
    const entry = build?.[arm] as Record<string, unknown> | undefined;
    if (!object(entry) || entry.status !== 0 || !Number.isSafeInteger(entry.bytes) || (entry.bytes as number) <= 0) {
      throw new Error(`${name} carries no successful ${arm} build with a positive executable size; ${revisit}`);
    }
  }
  // AC8: a receipt names the vault it measured, so a note count without the fixture that produced it is not evidence,
  // and neither is a vault of no notes: timings taken on an empty fixture would publish a gate nothing was measured on.
  // The kind and the generator are part of that claim -- a blank kind or an unnamed generator describes no fixture.
  const fixture = record.fixture;
  if (!object(fixture) || fixture.kind !== "synthetic" || !Number.isSafeInteger(fixture.notes) ||
    (fixture.notes as number) <= 0 || typeof fixture.generator !== "string" || fixture.generator.trim() === "" ||
    typeof fixture.bodiesPrivate !== "boolean") {
    throw new Error(`${name} carries no fixture evidence: a synthetic vault with a positive note count and the generator that made it; ${revisit}`);
  }
  const probes = record.probes as Record<string, unknown> | undefined;
  for (const arm of ARMS) probeEvidence(name, arm, probes?.[arm]);
  const assumptions = record.assumptions;
  if (!Array.isArray(assumptions) || assumptions.length === 0) throw new Error(`${name} carries no assumption rows; ${revisit}`);
  for (const row of assumptions) {
    if (!object(row) || typeof (row as Record<string, unknown>).id !== "string" ||
      !OUTCOMES.includes(String((row as Record<string, unknown>).outcome))) {
      throw new Error(`${name} has an assumption row without an id and one of the three outcomes ${OUTCOMES.join(", ")}; ${revisit}`);
    }
  }
  const assumptionIds = (assumptions as { id: string }[]).map(row => row.id);
  if (misplaced(assumptionIds, ASSUMPTION_IDS)) {
    throw new Error(`${name} carries assumption rows ${assumptionIds.join(", ")} instead of the six #453 names: ` +
      `${ASSUMPTION_IDS.join(", ")}; ${revisit}`);
  }
  // AC8: each outcome is re-decided from the record's own probes with the function the run used, so a row that claims
  // an outcome its probes do not give, or carries probes that are not the record's, is refused. The decision is only
  // as good as its reference: a JIT probe that did nothing would let a broken arm match it, so it is required first.
  const { jit, plain, asset } = probes as Record<typeof ARMS[number], Probes>;
  for (const row of assumptions as Record<string, unknown>[]) {
    const id = row.id as string;
    if (JSON.stringify(row.plain) !== JSON.stringify(plain) || JSON.stringify(row.asset) !== JSON.stringify(asset)) {
      throw new Error(`${name} assumption ${id} carries probes that are not the record's own plain and asset probes; ${revisit}`);
    }
    const reference = REFERENCE_PROBES[id];
    if (!reference) throw new Error(`${name} assumption ${id} has no reference probe rule; ${revisit}`);
    if (!reference.pass(jit)) {
      throw new Error(`${name} assumption ${id} has no outcome to compare against: ${reference.needs}; ${revisit}`);
    }
    const follows = assumptionOutcome(id, jit, plain, asset);
    if (row.outcome !== follows) {
      throw new Error(`${name} assumption ${id} says ${String(row.outcome)} but its probes give ${follows}; ${revisit}`);
    }
  }
  const equivalence = record.equivalence;
  if (!Array.isArray(equivalence) || equivalence.length === 0 || !equivalence.every(row => {
    const entry = row as Record<string, unknown>;
    return object(row) && typeof entry.call === "string" && typeof entry.same === "boolean";
  })) throw new Error(`${name} carries no equivalence rows with a call and a verdict; ${revisit}`);
  // The producer writes a detail only for a difference, so a same row carrying one or a differing row without one is a
  // row it did not write: the verdict and its explanation would disagree in the receipt.
  for (const row of equivalence as { call: string; same: boolean; detail?: unknown }[]) {
    if (row.same && "detail" in row) {
      throw new Error(`${name} equivalence row ${row.call} is same but carries a detail; ${revisit}`);
    }
    if (!row.same && (typeof row.detail !== "string" || row.detail.trim() === "")) {
      throw new Error(`${name} equivalence row ${row.call} differs but names no detail; ${revisit}`);
    }
  }
  const calls = (equivalence as { call: string }[]).map(row => row.call);
  if (misplaced(calls, EQUIVALENCE_NAMES)) {
    throw new Error(`${name} compares ${calls.join(", ")} instead of the calls #453 names: ` +
      `${EQUIVALENCE_NAMES.join(", ")}; ${revisit}`);
  }
  if (!strings(record.drift) || !strings(record.mcpDrift)) {
    throw new Error(`${name} carries no drift and mcpDrift lists; ${revisit}`);
  }
  return (equivalence as { same: boolean }[]).every(row => row.same) &&
    (record.drift as string[]).length === 0 && (record.mcpDrift as string[]).length === 0;
}

export function readPlatformRecord(name: string): PlatformRecord {
  const file = resolve(name);
  // A path this process cannot read is a wrong argument, not a wrong record, so the first three refusals name the path
  // and the bound instead of a recovery the reader could not take.
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`${name} is not a file; pass the JSON file a run wrote`);
  const size = statSync(file).size;
  if (size > MAX_RECORD_BYTES) {
    throw new Error(`${name} is ${size} bytes, above the ${MAX_RECORD_BYTES}-byte bound for one record; ` +
      "pass the record file rather than a merged receipt or a log");
  }
  const text = readFileSync(file, "utf8");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) {
    throw new Error(`${name} is not JSON: ${error instanceof Error ? error.message : String(error)}; ` +
      "pass the JSON file a run wrote whole, without editing it by hand");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${name} is not a JSON object; pass the JSON file a run wrote`);
  }
  const record = parsed as Record<string, unknown>;
  if (record.schema !== 1 || record.issue !== 453) {
    throw new Error(`${name} is not a schema 1 record for issue 453; ${revisit}`);
  }
  for (const field of ["platform", "arch", "commit", "bun"]) {
    if (typeof record[field] !== "string" || record[field] === "") throw new Error(`${name} has no ${field}; ${revisit}`);
  }
  for (const field of ["runs", "warmup"]) {
    if (!Number.isSafeInteger(record[field]) || (record[field] as number) < 0) throw new Error(`${name} has no ${field}; ${revisit}`);
  }
  if ((record.runs as number) < MIN_RUNS) {
    throw new Error(`${name} holds ${String(record.runs)} runs; #453's Design needs at least ${MIN_RUNS} timed runs per ` +
      `operation; ${revisit}`);
  }
  const runs = record.runs as number, samples = record.samples;
  if (!samples || typeof samples !== "object" || Array.isArray(samples)) {
    throw new Error(`${name} has no samples; ${revisit}`);
  }
  const timed = Object.keys(samples as Record<string, unknown>);
  if (misplaced(timed, TIMED_OPS)) {
    throw new Error(`${name} samples hold ${timed.join(", ")} instead of the timed operations ${TIMED_OPS.join(", ")}; ${revisit}`);
  }
  for (const [op, arms] of Object.entries(samples as Record<string, unknown>)) {
    for (const arm of ["jit", "aot"] as const) {
      const rows = (arms as Record<string, unknown> | undefined)?.[arm];
      if (!Array.isArray(rows) || rows.length !== runs) {
        throw new Error(`${name} ${op} ${arm} holds ${Array.isArray(rows) ? rows.length : "no"} samples, not ` +
          `${String(runs)}; ${revisit}`);
      }
      for (const row of rows) {
        const sample = row as Record<string, unknown>;
        if (!positive(sample.wallMs) || !nonnegative(sample.cpuMs) || !positive(sample.rssMb)) {
          throw new Error(`${name} ${op} ${arm} has a sample without a positive wallMs and rssMb and a nonnegative ` +
            `cpuMs; ${revisit}`);
        }
      }
    }
  }
  const sessions = record.mcpSessions as { jit?: unknown[]; aot?: unknown[] } | undefined;
  if (!Array.isArray(sessions?.jit) || !Array.isArray(sessions.aot) || sessions.jit.length !== runs || sessions.aot.length !== runs) {
    throw new Error(`${name} has no MCP sessions for ${String(runs)} runs; ${revisit}`);
  }
  for (const arm of ["jit", "aot"] as const) {
    for (const row of sessions[arm]!) {
      const session = row as Record<string, unknown> | null;
      // A session that exited nonzero never ran the calls it reports timings for, and a timed search that returned no
      // hit is not the search the table measures: both are held to the successful shape the run writes.
      if (!session || typeof session !== "object" || !positive(session.startMs) || !positive(session.idleRssMb) ||
        !positive(session.peakRssMb) || session.status !== 0 || !digest16(session.toolsHash) ||
        !digest16(session.transcriptHash) || typeof session.stderr !== "string" || !strings(session.written) ||
        !Array.isArray(session.searchMs) || session.searchMs.length !== MCP_CALLS || !session.searchMs.every(positive) ||
        !Array.isArray(session.hits) || session.hits.length !== MCP_CALLS || !session.hits.every(hitCount)) {
        throw new Error(`${name} has an MCP ${arm} session that did not exit 0, or without a positive startMs, ` +
          `idleRssMb, peakRssMb, the fixture's notes found in each of its ${String(MCP_CALLS)} vmem_search calls (a ` +
          `whole count of 1 to ${String(MCP_SEARCH_LIMIT)}, the limit it asked for), and its two 16-hex hashes; ${revisit}`);
      }
    }
  }
  // The drift lines are the producer's (mcpDriftOf): it numbers every session it ran, warm-ups included, so stored
  // session i is producer run i + warmup, and every message here uses that numbering. A difference the record names in
  // mcpDrift is accounted for: the run saw the session change, wrote it down and published equivalenceHolds false, which
  // is a receipt documenting a failed gate rather than a record contradicting itself.
  const drift = strings(record.mcpDrift) ? record.mcpDrift as string[] : [];
  const warmup = record.warmup as number, run = (index: number) => String(index + warmup);
  const named = (line: string) => drift.includes(line);
  const accounted = (arm: string, index: number): boolean =>
    drift.some(line => line.startsWith(`mcp ${arm} run ${run(index)} `));
  const FIELDS = ["status", "transcriptHash", "toolsHash", "stderr", "hits", "written"] as const;
  // AC4 compares the arms, so the jit and aot session of one run carry the same return code, transcript, tool list,
  // stderr, hits and written files unless the producer named that run's arms as differing.
  for (const index of sessions.jit.keys()) {
    if (named(`mcp run ${run(index)}: jit and aot stdout differ`)) continue;
    for (const field of FIELDS) {
      const jit = (sessions.jit[index] as Record<string, unknown>)[field], aot = (sessions.aot[index] as Record<string, unknown>)[field];
      if (JSON.stringify(jit) !== JSON.stringify(aot)) {
        throw new Error(`${name} MCP run ${run(index)} has ${field} ${JSON.stringify(jit)} on jit and ${JSON.stringify(aot)} on aot, ` +
          `and its mcpDrift does not name that run; ${revisit}`);
      }
    }
  }
  // A session that wrote a file is drift the producer names (`mcp <arm> run <n> wrote ...`), and the runs of one arm are
  // one measurement repeated: the producer's reference is a warm-up the record does not keep, so the stored sessions the
  // drift list does not name must agree with each other, and a named one may differ.
  for (const arm of ["jit", "aot"] as const) {
    const rows = sessions[arm]!.map(row => row as Record<string, unknown>);
    let reference: number | undefined;
    rows.forEach((row, index) => {
      const written = row.written as string[];
      if (written.length > 0 && !named(`mcp ${arm} run ${run(index)} wrote ${written.join(",")}`)) {
        throw new Error(`${name} records mcp ${arm} run ${run(index)} wrote ${written.join(", ")} but its mcpDrift ` +
          `${drift.length === 0 ? "is empty" : "does not name that write"}; ` +
          "rerun the measurement so the session list and mcpDrift describe the same run");
      }
      if (accounted(arm, index)) return;
      if (reference === undefined) { reference = index; return; }
      const first = rows[reference]!;
      for (const field of FIELDS) {
        if (JSON.stringify(row[field]) !== JSON.stringify(first[field])) {
          throw new Error(`${name} MCP ${arm} run ${run(index)} has ${field} ${JSON.stringify(row[field])} where run ` +
            `${run(reference)} has ${JSON.stringify(first[field])}, and its mcpDrift does not name that run; ` +
            "rerun the measurement so every run reports the same observation, or keep the run that recorded the drift");
        }
      }
    });
  }
  if (!record.gate || typeof record.gate !== "object" || Array.isArray(record.gate)) {
    throw new Error(`${name} has no gate; ${revisit}`);
  }
  const gate = record.gate as Record<string, unknown>;
  const gated = Object.keys(gate);
  if (misplaced(gated, GATE_OPS)) {
    throw new Error(`${name} gate holds ${gated.join(", ")} instead of the gated operations ${GATE_OPS.join(", ")}; ${revisit}`);
  }
  for (const op of GATE_OPS) {
    const entry = gate[op] as Record<string, unknown> | undefined;
    if (!entry || typeof entry !== "object" || !finite(entry.jitP50) || !finite(entry.aotP50) || !finite(entry.changePct) ||
      !finite(entry.thresholdPct) || !(entry.met === null || typeof entry.met === "boolean")) {
      throw new Error(`${name} gate has no p50 pair, change, threshold and boolean-or-null met for ${op}; ${revisit}`);
    }
  }
  if (!record.summary || typeof record.summary !== "object" || Array.isArray(record.summary)) {
    throw new Error(`${name} has no summary; ${revisit}`);
  }
  const summary = record.summary as { cli?: Record<string, unknown>; mcp?: Record<string, unknown> };
  for (const op of TIMED_OPS) {
    if (!summary.cli?.[op] || typeof summary.cli[op] !== "object") {
      throw new Error(`${name} summary has no statistics for ${op}; ${revisit}`);
    }
  }
  for (const field of ["sessions", "startMs", "idleRssMb", "peakRssMb", "searchMs"]) {
    if (!summary.mcp?.[field] || typeof summary.mcp[field] !== "object") {
      throw new Error(`${name} summary.mcp has no ${field}; ${revisit}`);
    }
  }
  // AC8: the MCP table prints the warm-up count it excluded, and the merge reads that count from the same constant the
  // check ran with, so a record stating another count cannot become a receipt.
  const basis = (summary.mcp!.searchMs as Record<string, unknown>).basis;
  if (basis !== searchBasis()) {
    throw new Error(`${name} prints its MCP search table with ${JSON.stringify(basis)}; the check ran ${MCP_WARMUP} ` +
      `warm-up calls: ${JSON.stringify(searchBasis())}; ${revisit}`);
  }
  const holds = evidenceOf(name, record);
  if (record.equivalenceHolds !== holds) {
    throw new Error(`${name} claims equivalenceHolds ${String(record.equivalenceHolds)} but its own rows and drift ` +
      `give ${String(holds)}; ${revisit}`);
  }
  return record as unknown as PlatformRecord;
}

// The drift lines a measurement writes for its MCP sessions, from every session it ran in order, warm-ups included: run N
// is the producer's own count, and each arm's reference is its first session, which is a warm-up whenever the run has
// one and so is not among the sessions a record keeps. The reader in readPlatformRecord numbers stored sessions the same
// way (stored index plus `warmup`), so the two read one numbering.
export interface DriftSession { key: string; written: string[] }
// A round may hold one arm only: the failure receipt is written from the rounds so far, and the round the second arm
// failed in still carries what its first arm drifted or wrote. Two arms are compared only when both were observed.
export function mcpDriftOf(runs: Partial<Record<"jit" | "aot", DriftSession>>[]): string[] {
  const lines: string[] = [], reference: Partial<Record<"jit" | "aot", string>> = {};
  runs.forEach((run, index) => {
    for (const variant of ["jit", "aot"] as const) {
      const session = run[variant];
      if (session === undefined) continue;
      const { key, written } = session;
      reference[variant] ??= key;
      if (reference[variant] !== key) lines.push(`mcp ${variant} run ${String(index)} drifted`);
      if (written.length) lines.push(`mcp ${variant} run ${String(index)} wrote ${written.join(",")}`);
    }
    if (run.jit !== undefined && run.aot !== undefined && run.jit.key !== run.aot.key) {
      lines.push(`mcp run ${String(index)}: jit and aot stdout differ`);
    }
  });
  return lines;
}

// --merge joins one record per platform into the single receipt the docs cite. Both files are read through a bound and
// checked before anything is combined: merging two records of one platform, or of two commits, would produce an
// authoritative-looking receipt that measured one platform or mixed heads.
export function mergeRecords(parts: [PlatformRecord, PlatformRecord], measuredAt: string): Record<string, unknown> {
  const [first, second] = parts;
  const id = (part: PlatformRecord) => `${part.platform} ${part.arch}`;
  if (id(first) === id(second)) {
    throw new Error(`both records are ${id(first)}; --merge needs one record per platform, so pass the darwin arm64 ` +
      "and linux x64 records");
  }
  const pair = [id(first), id(second)];
  for (const expected of EXPECTED_PLATFORMS) {
    if (!pair.includes(expected)) {
      throw new Error(`--merge needs a ${expected} record; it was given ${pair.join(" and ")}; ` +
        `measure ${expected} with the current script`);
    }
  }
  for (const field of ["commit", "bun", "runs", "warmup"] as const) {
    if (first[field] !== second[field]) {
      throw new Error(`${field} differs between ${id(first)} (${String(first[field])}) and ${id(second)} ` +
        `(${String(second[field])}); measure both platforms at one commit with one Bun version and the current script`);
    }
  }
  // AC8: a receipt states the vault it measured, so two records of different fixtures are not two platforms of one run.
  if (JSON.stringify(first.fixture) !== JSON.stringify(second.fixture)) {
    throw new Error(`the fixture differs between ${id(first)} and ${id(second)}; ` +
      "measure both platforms with the current script so both describe the same synthetic vault");
  }
  // Every number the receipt reports is recomputed from the raw samples with the function a run itself uses, and must
  // reproduce what the record claims: a record whose samples and totals disagree is refused, not published.
  const derived = parts.map(part => {
    const { gate, summary } = derive(
      part.samples as unknown as Record<string, { jit: Sample[]; aot: Sample[] }>,
      part.mcpSessions as unknown as { jit: SessionMetric[]; aot: SessionMetric[] });
    for (const op of GATE_OPS) {
      const claimed = part.gate[op]!, computed = gate[op]!;
      for (const field of ["jitP50", "aotP50", "changePct", "thresholdPct", "met"] as const) {
        if (claimed[field] !== computed[field]) {
          throw new Error(`${id(part)} gate ${op} claims ${field} ${String(claimed[field])} but its samples give ` +
            `${String(computed[field])}; ${revisit}`);
        }
      }
    }
    agree(part.summary, summary, "summary", id(part));
    return { ...part, gate, summary };
  });
  const merged = derived as [PlatformRecord, PlatformRecord];
  // #453's Decisions define the gate as performance plus equivalence, so each platform's entry is its timing verdict
  // held to that platform's own equivalence rows; an operation the gate does not cover keeps null.
  const gate = Object.fromEntries(GATE_OPS.map(op => [op, merged.map(part => {
    const timed = part.gate[op]!.met;
    return { platform: id(part), met: timed === null ? null : timed && part.equivalenceHolds };
  })]));
  return { schema: 1, issue: 453, measuredAt, commit: first.commit,
    bun: first.bun, runs: first.runs, warmup: first.warmup, fixture: first.fixture,
    gateBasis: "p50 wall on the gated operations and MCP start to tools/list, plus equivalence on both platforms",
    gate,
    gateMetEverywhere: Object.fromEntries(GATE_VERDICT_OPS.map(op => [op, gate[op]!.every(entry => entry.met === true)])),
    equivalenceHolds: merged.every(part => part.equivalenceHolds),
    summary: Object.fromEntries(merged.map(part => [id(part), part.summary])), platforms: merged };
}
