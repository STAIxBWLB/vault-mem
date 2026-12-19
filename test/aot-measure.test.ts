import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASSUMPTION_IDS, EQUIVALENCE_NAMES, MCP_CALLS, MCP_WARMUP, MIN_RUNS, TIMED_OPS, assumptionOutcome,
  classifyCheck, derive, mergeRecords, readPlatformRecord, searchBasis,
  type CheckFinding, type Probes, type Sample, type SessionMetric,
} from "../scripts/aot-record.ts";

// The checker writes its located TS lines to stdout and its bare `AOT:` operand lines to stderr; the record keeps the two
// streams as the one text the classification reads.
const CHECK_OUTPUT = ["src/commands/search.ts(41,12): warning TS100058: RegExp literals cannot be created by AOT.",
  "src/commands/search.ts(52,9): warning TS100058: RegExp literals cannot be created by AOT.",
  "src/setup.ts(88,3): warning TS100098: cannot read a file at run time.",
  "src/amem/seam.ts(120,7): warning TS100175: cannot read a folder at run time.",
  "AOT: GetTypedArrayElement, operand 1: OperandTypeMismatch: it is undefined|i32, and number is taken",
  "AOT: GetTypedArrayElement, operand 1: OperandTypeMismatch: it is undefined|i32, and number is taken", ""].join("\n");

// One probe set per arm; identical arms keep every assumption row at "works unchanged", so a tamper is the only thing
// that moves an outcome.
const probes = (): Probes => ({
  statusCall: { status: 0, agentMem: "0.19.0" },
  setup: { status: 0, entryCommand: "/opt/vmem/bin/vmem mcp", entryArgs: ["/opt/vmem/bin/vmem"],
    consoleModule: "/opt/vmem/bin/vmem", consoleChange: true, skills: { install: 14, refused: 0, first: "vault-use" } },
  skills: { status: 0, install: 14, refused: 0, first: "vault-use" },
  spec: { status: 0, ok: true, codes: [] },
  inbox: { status: 0, started: true, rows: 3, more: 0, control: "invalid JSON is refused", error: "" },
});

const samples = (base: number): Sample[] =>
  Array.from({ length: MIN_RUNS }, (_, index) => ({ wallMs: base + index, cpuMs: base / 2 + index, rssMb: 80 + index }));
const sessions = (base: number, idle: number): SessionMetric[] => Array.from({ length: MIN_RUNS }, (_, index) => ({
  startMs: base + index, idleRssMb: idle + index, peakRssMb: idle * 2 + index,
  searchMs: Array.from({ length: MCP_CALLS }, (_, call) => 40 + call + index) }));
const mcpRow = (session: SessionMetric) => ({ ...session, status: 0, toolsHash: "tools",
  transcriptHash: "transcript", stderr: "", written: ["notes/finding-0000.md"] });

// A record every check accepts: its gate and summary are the ones derive() computes from its own samples and sessions,
// its findings are a reading of its own raw output, and its outcomes are the ones its own probes decide.
function build(platform = "darwin", arch = "arm64"): Record<string, unknown> {
  const sampleRows = Object.fromEntries(TIMED_OPS.map(op => [op, { jit: samples(100), aot: samples(70) }]));
  const sessionRows = { jit: sessions(500, 60), aot: sessions(350, 45) };
  const { gate, summary } = derive(sampleRows, sessionRows);
  const arm = probes();
  const reading = classifyCheck(CHECK_OUTPUT);
  const rows = ASSUMPTION_IDS.map(id => ({ id, plain: arm, asset: arm, outcome: assumptionOutcome(id, arm, arm, arm) }));
  return {
    schema: 1, issue: 453, platform, arch, commit: "4828c42cb2f3350c12e3ee4cb7bafce832e3903f", bun: "1.5.0",
    runs: MIN_RUNS, warmup: 3,
    checkAot: { status: 0, output: CHECK_OUTPUT, totalLines: reading.totalLines, findings: reading.findings },
    build: { plain: { status: 0, bytes: 1 }, asset: { status: 0, bytes: 2 } },
    fixture: { kind: "synthetic", notes: 5000, generator: "scripts/aot-measure.ts", bodiesPrivate: true },
    probes: { jit: arm, plain: arm, asset: arm }, assumptions: rows,
    equivalence: EQUIVALENCE_NAMES.map(call => ({ call, same: true })),
    drift: [], mcpDrift: [], samples: sampleRows,
    mcpSessions: { jit: sessionRows.jit.map(mcpRow), aot: sessionRows.aot.map(mcpRow) },
    gate, summary, equivalenceHolds: true,
  };
}

const dir = mkdtempSync(join(tmpdir(), "aot-record-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const save = (name: string, record: Record<string, unknown>) => {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(record));
  return file;
};
const tamper = (record: Record<string, unknown>, change: (copy: Record<string, unknown>) => void) => {
  const copy = structuredClone(record);
  change(copy);
  return copy;
};

test("a record whose AOT findings were dropped is refused", () => {
  const copy = tamper(build(), record => {
    const checkAot = record.checkAot as { findings: CheckFinding[] };
    checkAot.findings = checkAot.findings.filter(row => row.code !== "AOT");
  });
  expect(() => readPlatformRecord(save("dropped-aot.json", copy)))
    .toThrow(/checkAot lists 3 finding\(s\) where its raw output holds 4 \(TS100058, TS100098, TS100175, AOT\)/);
});

test("a record whose raw check output was dropped is refused, because a check nobody can read is no evidence", () => {
  const copy = tamper(build(), record => { (record.checkAot as { output: string }).output = ""; });
  expect(() => readPlatformRecord(save("blank-check.json", copy)))
    .toThrow(/carries no successful bun check --aot result with its raw output/);
});

test("a record that folds one finding's file list into a joined string is refused", () => {
  const copy = tamper(build(), record => {
    const checkAot = record.checkAot as { findings: CheckFinding[] };
    checkAot.findings.find(row => row.code === "TS100175")!.files = ["src/amem/seam.ts,src/other.ts"];
  });
  expect(() => readPlatformRecord(save("joined-files.json", copy)))
    .toThrow(/checkAot finding TS100175 records files \["src\/amem\/seam\.ts,src\/other\.ts"\] where its raw output holds \["src\/amem\/seam\.ts"\]/);
});

test("a record whose JIT reference did nothing for an assumption is refused", () => {
  const copy = tamper(build(), record => {
    (record.probes as { jit: Probes }).jit.setup.consoleChange = false;
  });
  expect(() => readPlatformRecord(save("dead-reference.json", copy)))
    .toThrow(/assumption own-root-console has no outcome to compare against: a JIT setup write that registers the console entry/);
});

test("a record measured on a vault of no notes is refused", () => {
  const copy = tamper(build(), record => { (record.fixture as { notes: number }).notes = 0; });
  expect(() => readPlatformRecord(save("empty-fixture.json", copy)))
    .toThrow(/carries no fixture evidence: a synthetic vault with a positive note count/);
});

test("a record whose assumption outcome does not follow from its probes is refused", () => {
  const copy = tamper(build(), record => {
    const rows = record.assumptions as { id: string; outcome: string }[];
    rows.find(row => row.id === "inbox-worker")!.outcome = "needs a code change";
  });
  expect(() => readPlatformRecord(save("outcome.json", copy)))
    .toThrow(/assumption inbox-worker says needs a code change but its probes give works unchanged/);
});

test("a record without fixture evidence is refused, and two records of different fixtures do not merge", () => {
  const missing = tamper(build(), record => { delete record.fixture; });
  expect(() => readPlatformRecord(save("no-fixture.json", missing))).toThrow(/carries no fixture evidence/);
  const other = tamper(build("linux", "x64"), record => {
    (record.fixture as { notes: number }).notes = 4999;
  });
  expect(() => mergeRecords([readPlatformRecord(save("darwin.json", build())), readPlatformRecord(save("linux-other.json", other))],
    "2026-12-19T00:00:00.000Z")).toThrow(/the fixture differs between darwin arm64 and linux x64/);
});

test("a record whose printed MCP table names another warm-up count is refused", () => {
  const copy = tamper(build(), record => {
    const summary = record.summary as { mcp: { searchMs: { basis: string } } };
    summary.mcp.searchMs.basis = "each session's p50 over its 10 timed vmem_search calls (the first 3 warm-up calls are excluded), " +
      "then p50 and p95 across sessions";
  });
  expect(() => readPlatformRecord(save("warmup.json", copy)))
    .toThrow(new RegExp(`the check ran ${String(MCP_WARMUP)} warm-up calls`));
});

test("two well-formed platform records merge into the receipt the docs cite", () => {
  const darwin = readPlatformRecord(save("good-darwin.json", build()));
  const linux = readPlatformRecord(save("good-linux.json", build("linux", "x64")));
  const merged = mergeRecords([darwin, linux], "2026-12-19T00:00:00.000Z");
  expect(merged.equivalenceHolds).toBe(true);
  expect((merged.platforms as { platform: string; arch: string }[]).map(part => `${part.platform} ${part.arch}`))
    .toEqual(["darwin arm64", "linux x64"]);
  expect(Object.keys(merged.gateMetEverywhere as Record<string, boolean>)).toEqual(["search --json", "show", "mcp start to tools/list"]);
  expect(Object.values(merged.gateMetEverywhere as Record<string, boolean>)).toEqual([true, true, true]);
  expect(Object.keys(merged.summary as Record<string, unknown>)).toEqual(["darwin arm64", "linux x64"]);
  expect((merged.summary as Record<string, { mcp: { searchMs: { basis: string } } }>)["linux x64"]!.mcp.searchMs.basis).toBe(searchBasis());
});

test("classifyCheck reads findings from both streams and counts the lines it was given", () => {
  const reading = classifyCheck(CHECK_OUTPUT);
  expect(reading.totalLines).toBe(6);
  expect(reading.findings.map(row => `${row.code} ${row.severity} ${String(row.count)} ${row.class}`)).toEqual([
    "TS100058 warning 2 fixable in source", "TS100098 warning 1 needs a build flag",
    "TS100175 warning 1 needs a build flag", "AOT note 2 informational"]);
  expect(reading.findings[0]!.files).toEqual(["src/commands/search.ts"]);
  expect(classifyCheck("src/x.ts(1,1): error TS199999: no rule for this one").findings[0]!.class).toBe("unclassified");
});
