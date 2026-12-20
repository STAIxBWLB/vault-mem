import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASSUMPTION_IDS, EQUIVALENCE_NAMES, MCP_CALLS, MCP_SEARCH_LIMIT, MCP_WARMUP, MIN_RUNS, TIMED_OPS, assumptionOutcome,
  calendarDay, callEnd, changes, classifyCheck, commitLookup, decodeText, derive, fixtureEnv, frameProblem,
  howEnded, initializeProblem, maskText, mergeRecords, mcpDriftOf, readPlatformRecord, rolloverCause, rolloverWait,
  fixtureSnapshot, fixtureWrites, searchBasis, snapshotTree, streamBudget, writtenDifference, writtenName,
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

// One probe set per arm. The JIT reference is the on-disk package: it installs an entry whose command runs the module
// and asks for `mcp`, and it adds the console plugin. The compiled arms name themselves, refuse the console plugin and
// name the module inside their own `$bunfs`, which no host can read; the plain build ships no skill assets and refuses
// all 14, while the `--asset skills` build installs them. So the clean measurement reports three rows needing a code
// change and one that works with a named flag.
const jitProbes = (): Probes => ({
  statusCall: { status: 0, agentMem: "0.19.0" },
  setup: { status: 0, entryCommand: "/opt/homebrew/bin/bun", entryArgs: ["--smol", "<ROOT>/bin/vmem.js", "mcp"],
    consoleModule: "<ROOT>/src/ui/plugin.ts", consoleChange: "add", hostChange: "add",
    skills: { install: 14, refused: 0, first: "vault-use" } },
  skills: { status: 0, install: 14, refused: 0, first: "vault-use" },
  spec: { status: 0, ok: true, codes: [] },
  inbox: { status: 0, started: true, rows: 0, more: 0, control: "invalid JSON is refused", error: "" },
});
const refused = { install: 0, refused: 14, first: "packaged skill vault-connect is unavailable or invalid; reinstall a complete vmem package" };
const compiledProbes = (variant: "plain" | "asset"): Probes => {
  const module = variant === "plain" ? "/$bunfs/_.._/_.._/bin/vmem.js" : "/$bunfs/root/bin/vmem.js";
  return { ...jitProbes(),
    setup: { status: 0, entryCommand: `<STAGE>/run-${variant}/vmem`, entryArgs: ["--smol", module, "mcp"], hostChange: "add",
      consoleModule: module.replace(/bin\/vmem\.js$/, "src/ui/plugin.ts"), consoleChange: "refused",
      skills: variant === "plain" ? { ...refused } : { install: 14, refused: 0, first: "vault-use" } },
    skills: variant === "plain" ? { status: 1, ...refused } : { status: 0, install: 14, refused: 0, first: "vault-use" },
    spec: { status: 1, ok: false, codes: ["IO"] } };
};
// The entry a build would write once it stopped naming its embedded module: the executable runs itself, so a host loads
// a server and the entry row is the one the JIT reference has.
const selfLaunched = (): Probes => {
  const probes = compiledProbes("asset");
  return { ...probes, setup: { ...probes.setup, entryArgs: ["mcp"] } };
};

const samples = (base: number): Sample[] =>
  Array.from({ length: MIN_RUNS }, (_, index) => ({ wallMs: base + index, cpuMs: base / 2 + index, rssMb: 80 + index }));
const sessions = (base: number, idle: number): SessionMetric[] => Array.from({ length: MIN_RUNS }, (_, index) => ({
  startMs: base + index, idleRssMb: idle + index, peakRssMb: idle * 2 + index,
  searchMs: Array.from({ length: MCP_CALLS }, (_, call) => 40 + call + index) }));
const mcpRow = (session: SessionMetric) => ({ ...session, status: 0, toolsHash: "dce018b06952a1ed",
  transcriptHash: "86d3e84ccb8c992a", stderr: "", hits: Array.from({ length: MCP_CALLS }, () => 2), written: [] as string[] });

// A record every check accepts: its gate and summary are the ones derive() computes from its own samples and sessions,
// its findings are a reading of its own raw output, and its outcomes are the ones its own probes decide.
function build(platform = "darwin", arch = "arm64",
  arms: { plain: Probes; asset: Probes } = { plain: compiledProbes("plain"), asset: compiledProbes("asset") }): Record<string, unknown> {
  const sampleRows = Object.fromEntries(TIMED_OPS.map(op => [op, { jit: samples(100), aot: samples(70) }]));
  const sessionRows = { jit: sessions(500, 60), aot: sessions(350, 45) };
  const { gate, summary } = derive(sampleRows, sessionRows);
  const jit = jitProbes(), { plain, asset } = arms;
  const reading = classifyCheck(CHECK_OUTPUT);
  const rows = ASSUMPTION_IDS.map(id => ({ id, plain, asset, outcome: assumptionOutcome(id, jit, plain, asset) }));
  return {
    schema: 1, issue: 453, platform, arch, commit: "4828c42cb2f3350c12e3ee4cb7bafce832e3903f", bun: "1.5.0",
    runs: MIN_RUNS, warmup: 3,
    checkAot: { status: 0, exit: 0, blank: false, unclassified: [], output: CHECK_OUTPUT, totalLines: reading.totalLines,
      findings: reading.findings },
    build: { plain: { status: 0, bytes: 1 }, asset: { status: 0, bytes: 2 } },
    fixture: { kind: "synthetic", notes: 5000, generator: "scripts/aot-measure.ts", bodiesPrivate: true },
    probes: { jit, plain, asset }, assumptions: rows,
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
    .toThrow(/carries no successful bun check --aot result with its raw output; rerun the measurement on this platform/);
});

test("a record whose reading and raw output count different lines is refused with the regeneration step", () => {
  const copy = tamper(build(), record => { (record.checkAot as { totalLines: number }).totalLines = 42; });
  expect(() => readPlatformRecord(save("line-count.json", copy)))
    .toThrow(/totalLines is 42 but its raw output has 6 lines; regenerate the record's classification from its raw output before merging/);
});

test("a record that folds one finding's file list into a joined string is refused", () => {
  const copy = tamper(build(), record => {
    const checkAot = record.checkAot as { findings: CheckFinding[] };
    checkAot.findings.find(row => row.code === "TS100175")!.files = ["src/amem/seam.ts,src/other.ts"];
  });
  expect(() => readPlatformRecord(save("joined-files.json", copy)))
    .toThrow(/checkAot finding TS100175 records files \["src\/amem\/seam\.ts,src\/other\.ts"\] where its raw output holds \["src\/amem\/seam\.ts"\]/);
});

test("a record whose JIT reference reported a boolean console change instead of an action is refused", () => {
  const copy = tamper(build(), record => {
    (record.probes as { jit: Probes }).jit.setup.consoleChange = true;
  });
  expect(() => readPlatformRecord(save("dead-reference.json", copy)))
    .toThrow(/assumption own-root-console has no outcome to compare against: a JIT setup write that registers the console entry \(`add`, `replace` or `unchanged`\)/);
});

test("a record whose JIT entry installs no `mcp` subcommand is refused as a dead reference", () => {
  const copy = tamper(build(), record => {
    (record.probes as { jit: Probes }).jit.setup.entryArgs = ["--smol", "/opt/vmem/bin/vmem.js"];
  });
  expect(() => readPlatformRecord(save("no-mcp-entry.json", copy)))
    .toThrow(/assumption own-root-entry has no outcome to compare against: a JIT setup write that exits 0, registers its host action and installs the `mcp` entry as/);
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

test("an inbox probe that exited nonzero becomes a fallback row instead of a pass", () => {
  const copy = tamper(build(), record => {
    const probes = record.probes as { jit: Probes; plain: Probes; asset: Probes };
    probes.plain.inbox.status = 1;
    const rows = record.assumptions as { id: string; plain: Probes; outcome: string }[];
    for (const row of rows) row.plain = probes.plain;
  });
  expect(() => readPlatformRecord(save("inbox-exit-stale.json", copy)))
    .toThrow(/assumption inbox-worker says works unchanged but its probes give works with a named flag/);
  (copy.assumptions as { id: string; outcome: string }[]).find(row => row.id === "inbox-worker")!.outcome = "works with a named flag";
  const saved = readPlatformRecord(save("inbox-exit.json", copy));
  expect((saved.assumptions as { id: string; outcome: string }[]).find(row => row.id === "inbox-worker")!.outcome)
    .toBe("works with a named flag");
});

test("a record whose MCP sessions wrote a file while reporting no drift is refused", () => {
  const copy = tamper(build(), record => {
    const sessions = record.mcpSessions as { jit: { written: string[] }[]; aot: { written: string[] }[] };
    for (const row of [...sessions.jit, ...sessions.aot]) row.written = ["notes/finding-0000.md"];
  });
  expect(() => readPlatformRecord(save("silent-write.json", copy)))
    .toThrow(/records mcp jit run 3 wrote notes\/finding-0000\.md but its mcpDrift is empty/);
});

test("a record whose MCP sessions change together from run to run is refused", () => {
  const copy = tamper(build(), record => {
    const sessions = record.mcpSessions as { jit: { toolsHash: string }[]; aot: { toolsHash: string }[] };
    sessions.jit[1]!.toolsHash = "0123456789abcdef";
    sessions.aot[1]!.toolsHash = "0123456789abcdef";
  });
  expect(() => readPlatformRecord(save("round-drift.json", copy)))
    .toThrow(/MCP jit run 4 has toolsHash "0123456789abcdef" where run 3 has "dce018b06952a1ed", and its mcpDrift does not name that run/);
});

test("a record whose MCP session exited nonzero is refused, because it never ran the calls it timed", () => {
  const copy = tamper(build(), record => {
    const sessions = record.mcpSessions as { jit: { status: number }[]; aot: { status: number }[] };
    sessions.jit[0]!.status = 1;
    sessions.aot[0]!.status = 1;
  });
  expect(() => readPlatformRecord(save("mcp-exit.json", copy)))
    .toThrow(/has an MCP jit session that did not exit 0/);
});

test("a record whose timed MCP search returned no hit is refused, because the table's call measured nothing", () => {
  const copy = tamper(build(), record => {
    const sessions = record.mcpSessions as { jit: { hits: number[] }[]; aot: { hits: number[] }[] };
    sessions.jit.forEach(row => { row.hits[3] = 0; });
    sessions.aot.forEach(row => { row.hits[3] = 0; });
  });
  expect(() => readPlatformRecord(save("mcp-no-hit.json", copy)))
    .toThrow(/10 vmem_search calls/);
});

test("a record whose MCP arms search a different fixture on one run is refused", () => {
  const copy = tamper(build(), record => {
    const sessions = record.mcpSessions as { aot: { hits: number[] }[] };
    sessions.aot[2]!.hits[5] = 3;
  });
  expect(() => readPlatformRecord(save("mcp-arm-hits.json", copy)))
    .toThrow(/MCP run 5 has hits \[2,2,2,2,2,2,2,2,2,2\] on jit and \[2,2,2,2,2,3,2,2,2,2\] on aot, and its mcpDrift does not name that run; rerun `/);
});

test("a hit count that is a fraction or above the limit answers a call the session did not make", () => {
  for (const hits of [1.5, MCP_SEARCH_LIMIT + 1]) {
    const copy = tamper(build(), record => {
      const sessions = record.mcpSessions as { jit: { hits: number[] }[]; aot: { hits: number[] }[] };
      for (const row of [...sessions.jit, ...sessions.aot]) row.hits[3] = hits;
    });
    expect(() => readPlatformRecord(save(`hit-shape-${String(hits)}.json`, copy)))
      .toThrow(new RegExp(`a whole count of 1 to ${String(MCP_SEARCH_LIMIT)}, the limit it asked for`));
  }
});

test("a record whose session hash is a word instead of 16 hex digits is refused", () => {
  const copy = tamper(build(), record => {
    const sessions = record.mcpSessions as { jit: { transcriptHash: string }[]; aot: { transcriptHash: string }[] };
    sessions.jit[0]!.transcriptHash = "transcript";
    sessions.aot[0]!.transcriptHash = "transcript";
  });
  expect(() => readPlatformRecord(save("word-hash.json", copy)))
    .toThrow(/its two 16-hex hashes/);
});

test("a drift the record names in mcpDrift is a failed verdict, not a record contradicting itself", () => {
  const copy = tamper(build(), record => {
    const sessions = record.mcpSessions as { jit: { transcriptHash: string; written: string[] }[]; aot: { transcriptHash: string; written: string[] }[] };
    for (const row of [sessions.jit[1]!, sessions.aot[1]!]) {
      row.transcriptHash = "0011223344556677";
      row.written = ["notes/finding-0000.md"];
    }
    // The lines the producer writes for stored session 1 under build()'s three warm-ups (mcpDriftOf numbering).
    record.mcpDrift = ["mcp jit run 4 drifted", "mcp jit run 4 wrote notes/finding-0000.md", "mcp aot run 4 drifted",
      "mcp aot run 4 wrote notes/finding-0000.md"];
    record.equivalenceHolds = false;
  });
  const saved = readPlatformRecord(save("recorded-drift.json", copy));
  expect(saved.equivalenceHolds).toBe(false);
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
  // The console row is decided from action strings: the compiled arms refuse the plugin the JIT fixture adds, so the
  // record states a code change rather than an unexplained boolean.
  const platforms = merged.platforms as { assumptions: { id: string; outcome: string }[] }[];
  expect(platforms.map(part => part.assumptions.find(row => row.id === "own-root-console")!.outcome))
    .toEqual(["needs a code change", "needs a code change"]);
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

test("classifyCheck reads an entry point the checker cannot find, which names no file or position", () => {
  // Bun prints this shape rather than a located line: `error TS100160: Entry point "nope.ts" was not found`. Reading
  // only the located shape dropped it, so the transcript classified as a clean check.
  const reading = classifyCheck('error TS100160: Entry point "nope.ts" was not found\n');
  expect(reading.findings.map(row => `${row.code} ${row.severity} ${String(row.count)} ${row.class} ${String(row.files.length)} ${row.example}`))
    .toEqual(['TS100160 error 1 unclassified 0 Entry point "nope.ts" was not found']);
});

test("classifyCheck reads output a host wrote with CRLF line endings", () => {
  // A Windows host ends each line with CRLF, and the carriage return landed at the end of every line the patterns read:
  // the located shape matched nothing and a clean-looking transcript hid real findings.
  const located = classifyCheck("src/x.ts(3,9): warning TS100058: RegExp literals cannot be created by AOT.\r\n");
  expect(located.totalLines).toBe(1);
  expect(located.findings.map(row => `${row.code} ${row.class}`)).toEqual(["TS100058 fixable in source"]);
  const bare = classifyCheck('error TS100160: Entry point "nope.ts" was not found\r\n');
  expect(bare.findings.map(row => `${row.code} ${row.severity} ${row.class} ${row.example}`))
    .toEqual(['TS100160 error unclassified Entry point "nope.ts" was not found']);
  expect(classifyCheck(CHECK_OUTPUT.replace(/\n/g, "\r\n")).findings).toEqual(classifyCheck(CHECK_OUTPUT).findings);
});

test("a record whose raw check output holds an error beside a successful status is refused", () => {
  const output = `${CHECK_OUTPUT}\nerror TS100160: Entry point "nope.ts" was not found`;
  const copy = tamper(build(), record => {
    const reading = classifyCheck(output), checkAot = record.checkAot as Record<string, unknown>;
    checkAot.output = output;
    checkAot.findings = reading.findings;
    checkAot.totalLines = reading.totalLines;
    // The summary the producer writes for this output, so the contradiction rule is not what answers here.
    checkAot.unclassified = reading.findings.filter(row => row.class === "unclassified").map(row => row.code);
  });
  expect(() => readPlatformRecord(save("check-error.json", copy)))
    .toThrow(/records TS100160 as an error in its bun check --aot output beside a successful status; run `bun check --aot bin\/vmem\.js` by hand/);
});

test("a record whose build carries a zero-byte executable is refused", () => {
  const copy = tamper(build(), record => { (record.build as { plain: { bytes: number } }).plain.bytes = 0; });
  expect(() => readPlatformRecord(save("empty-build.json", copy)))
    .toThrow(/carries no successful plain build with a positive executable size/);
});

test("an asset arm that installs the skills but refuses one needs a code change, not the named flag", () => {
  const copy = tamper(build(), record => {
    const probes = record.probes as { asset: Probes };
    probes.asset.skills = { status: 0, install: 14, refused: 1, first: "vault-use" };
    for (const row of record.assumptions as { asset: Probes }[]) row.asset = probes.asset;
  });
  expect(() => readPlatformRecord(save("asset-refused.json", copy)))
    .toThrow(/assumption package-root-skills says works with a named flag but its probes give needs a code change/);
});

test("a JIT skills export that refused one skill is not the reference the row is decided against", () => {
  const copy = tamper(build(), record => {
    (record.probes as { jit: Probes }).jit.skills = { status: 0, install: 14, refused: 1, first: "vault-use" };
  });
  expect(() => readPlatformRecord(save("refused-reference.json", copy)))
    .toThrow(/assumption package-root-skills has no outcome to compare against: a JIT skills export that installs a skill and refuses none/);
});

test("the entry the measured builds write names a module no host can load, and one that runs itself is the JIT entry", () => {
  // Both compiled arms name the module inside their own `$bunfs`: the command and the subcommand look right, but a host
  // that spawns the executable cannot read that path, so the row states the code change rather than an accepted entry.
  expect(assumptionOutcome("own-root-entry", jitProbes(), compiledProbes("plain"), compiledProbes("asset")))
    .toBe("needs a code change");
  // An executable that runs itself starts the server, so with that entry in both arms the row is the JIT outcome, and
  // the record those probes produce is one the merge reads.
  expect(assumptionOutcome("own-root-entry", jitProbes(), selfLaunched(), selfLaunched())).toBe("works unchanged");
  const saved = readPlatformRecord(save("self-launched.json", build("darwin", "arm64", { plain: selfLaunched(), asset: selfLaunched() })));
  const rows = saved.assumptions as { id: string; outcome: string }[];
  expect(rows.find(row => row.id === "own-root-entry")!.outcome).toBe("works unchanged");
  expect(rows.find(row => row.id === "package-root-skills")!.outcome).toBe("works unchanged");
});

test("a host action the setup dry run could not have planned is refused", () => {
  // src/setup.ts types a planned write with seven actions, and the probe records the one the dry run planned for the host
  // target. A value outside that table names no write, so it is refused instead of read as a registration.
  const copy = tamper(build(), record => { (record.probes as { plain: Probes }).plain.setup.hostChange = "wrote"; });
  expect(() => readPlatformRecord(save("host-action.json", copy)))
    .toThrow(/records a plain host action of "wrote"; record the action the setup dry run plans, one of add, replace, unchanged, restore, remove, refused, none/);
});

test("a host registration the dry run plans to refuse is not evidence of an entry", () => {
  // `setup codex --json` is a dry run, so `actions[0].change` is the write it planned and the entry was built before that
  // plan could refuse it: `refused` means the host would have registered nothing, whatever the entry beside it says.
  const selfArms = { plain: selfLaunched(), asset: selfLaunched() };
  const refusing = (probes: Probes): Probes => ({ ...probes, setup: { ...probes.setup, hostChange: "refused" } });
  expect(assumptionOutcome("own-root-entry", jitProbes(), refusing(selfArms.plain), refusing(selfArms.asset)))
    .toBe("needs a code change");
  const copy = tamper(build("darwin", "arm64", selfArms), record => {
    const probes = record.probes as { plain: Probes; asset: Probes };
    probes.plain = refusing(probes.plain); probes.asset = refusing(probes.asset);
    for (const row of record.assumptions as { plain: Probes; asset: Probes }[]) { row.plain = probes.plain; row.asset = probes.asset; }
  });
  expect(() => readPlatformRecord(save("refused-host.json", copy)))
    .toThrow(/assumption own-root-entry says works unchanged but its probes give needs a code change/);
  // The JIT arm is the reference the row is decided against, so a JIT plan that refused the write leaves no outcome to
  // compare an arm against.
  const jitRefused = tamper(build("darwin", "arm64", selfArms), record => {
    (record.probes as { jit: Probes }).jit.setup.hostChange = "refused";
  });
  expect(() => readPlatformRecord(save("refused-jit-host.json", jitRefused)))
    .toThrow(/assumption own-root-entry has no outcome to compare against: a JIT setup write that exits 0, registers its host action/);
});

test("a console module that is not the plugin src/setup.ts builds is not the console entry", () => {
  // src/setup.ts builds `join(root, "src", "ui", "plugin.ts")`, and the acon loader takes an absolute path with that
  // suffix. A bare word is not that module, so an arm claiming it installed the console entry reads as the code change
  // it needs, and a JIT reference carrying one leaves no outcome to decide an arm against.
  const bare = (probes: Probes): Probes => ({ ...probes, setup: { ...probes.setup, consoleModule: "plugin", consoleChange: "add" } });
  expect(assumptionOutcome("own-root-console", jitProbes(), bare(selfLaunched()), bare(selfLaunched())))
    .toBe("needs a code change");
  const copy = tamper(build("darwin", "arm64", { plain: selfLaunched(), asset: selfLaunched() }), record => {
    (record.probes as { jit: Probes }).jit.setup.consoleModule = "plugin";
  });
  expect(() => readPlatformRecord(save("console-word.json", copy)))
    .toThrow(/assumption own-root-console has no outcome to compare against: a JIT setup write that registers the console entry .* `<root>\/src\/ui\/plugin\.ts`/);
});

test("a record whose checker summary contradicts its own status and output is refused", () => {
  // The findings are re-derived from the raw output, and `exit`, `blank` and `unclassified` summarise the same text, so a
  // record whose summary says the check ran differently from the one it recorded is refused rather than merged.
  const cases: [string, (checkAot: Record<string, unknown>) => void, RegExp][] = [
    ["exit", checkAot => { checkAot.exit = 1; }, /checkAot records exit 1 where its status and raw output give 0/],
    ["blank", checkAot => { checkAot.blank = true; }, /checkAot records blank true where its status and raw output give false/],
    ["unclassified", checkAot => { checkAot.unclassified = ["TS100058"]; },
      /checkAot records unclassified \["TS100058"\] where its status and raw output give \[\]/],
    // `ended` is how the call ended, and a status of 0 beside a call that never exited is the same contradiction read
    // from the one field that summarises the call rather than its text.
    ["ended", checkAot => { checkAot.ended = "did not exit (signal SIGKILL, 180 s deadline)"; },
      /checkAot records ended "did not exit \(signal SIGKILL, 180 s deadline\)" where its status and raw output give "exited 0"/],
  ];
  for (const [name, change, refusal] of cases) {
    const copy = tamper(build(), record => change(record.checkAot as Record<string, unknown>));
    expect(() => readPlatformRecord(save(`contradiction-${name}.json`, copy))).toThrow(refusal);
  }
});

test("the mask covers the log's minute stamp as well as a receipt's seconds", () => {
  // `vault/log` stamps to the minute and a receipt time carries seconds, so two arms whose patch calls straddled a
  // minute boundary would differ in the log digest unless both shapes are masked. The date by itself is not a time.
  expect(maskText("2026-12-19 09:41 appended", [])).toBe("<TIME> appended");
  expect(maskText("2026-12-19 09:41:07.538Z appended", [])).toBe("<TIME> appended");
  expect(maskText("2026-12-19T09:41:07Z appended", [])).toBe("<TIME> appended");
  expect(maskText("2026-12-19 appended", [])).toBe("2026-12-19 appended");
  expect(maskText("<ROOT>/src/x.ts 12 ms", [["<ROOT>", "<FX>"]])).toBe("<FX>/src/x.ts <DUR>");
});

test("a frame is a response with an id or a notification naming a method, and a result without an id is neither", () => {
  // The same rule is read while a call is pending and after stdin closes: a result that answers no id is a frame the
  // session never asked for, and skipping it while waiting let a server print one beside its answers and still pass.
  expect(frameProblem('{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}')).toBeUndefined();
  expect(frameProblem('{"jsonrpc":"2.0","method":"notifications/progress","params":{}}')).toBeUndefined();
  expect(frameProblem('{"jsonrpc":"2.0","result":{"tools":[]}}')).toBe("answers no id and names no method");
  expect(frameProblem('{"jsonrpc":"2.0","method":"notifications/x","result":{}}'))
    .toBe('names "notifications/x" and carries a result without an id');
  expect(frameProblem('{"jsonrpc":"1.0","id":1,"result":{}}')).toBe("is not JSON-RPC 2.0");
  expect(frameProblem('{"jsonrpc":"2.0","id":"one","result":{}}')).toBe("carries an id that is not a number");
  expect(frameProblem("[vmem] warmed the cache")).toBe("is not JSON");
});

test("a notification's params is an object, and anything else is not an envelope", () => {
  // `params` is `{}` or absent in the notifications a server sends; a string there was read as a well-formed frame, so a
  // malformed envelope passed as one this session simply had not asked for. An array is refused by #461.
  expect(frameProblem('{"jsonrpc":"2.0","method":"notifications/x","params":{}}')).toBeUndefined();
  expect(frameProblem('{"jsonrpc":"2.0","method":"notifications/x"}')).toBeUndefined();
  expect(frameProblem('{"jsonrpc":"2.0","method":"notifications/x","params":"progress"}'))
    .toBe('names "notifications/x" and carries params that are not an object');
  expect(frameProblem('{"jsonrpc":"2.0","method":"notifications/x","params":5}'))
    .toBe('names "notifications/x" and carries params that are not an object');
});

test("a strict decode keeps a byte-order mark, and a file whose bytes are not UTF-8 has no text reading", () => {
  // TextDecoder drops the mark unless `ignoreBOM` is set, and dropping it made a rewrite that only added the marker hash
  // exactly as the file it replaced. A replacement-character decode would report two byte sequences as one text.
  const mark = Buffer.from([0xef, 0xbb, 0xbf]);
  const plain = Buffer.from("id: note\n", "utf8");
  expect(decodeText(plain)).toBe("id: note\n");
  expect(decodeText(Buffer.concat([mark, plain]))).toBe("\ufeffid: note\n");
  expect(decodeText(Buffer.from([0x69, 0x64, 0xff, 0x0a]))).toBeUndefined();
});

test("initializeProblem reads the capability fields a client requires before it asks for tools", () => {
  // The measurement asks initialize before tools/list and reads that answer under this rule, so the rule is pinned here
  // without spawning a server: a tools announcement that is an array, a string flag and a missing serverInfo each fail.
  const ready = (result: Record<string, unknown>) => ({ jsonrpc: "2.0", id: 1, result });
  const base = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "vmem", version: "0.25.0" } };
  expect(initializeProblem(ready(base), "2025-06-18")).toBeUndefined();
  expect(initializeProblem(ready({ ...base, capabilities: { tools: [] } }), "2025-06-18"))
    .toBe("names capabilities.tools as something other than an object");
  expect(initializeProblem(ready({ ...base, capabilities: { tools: { listChanged: "yes" } } }), "2025-06-18"))
    .toBe("names capabilities.tools.listChanged as string instead of a boolean");
  expect(initializeProblem(ready({ ...base, serverInfo: undefined }), "2025-06-18")).toBe("names no serverInfo object");
  expect(initializeProblem(ready({ ...base, capabilities: {} }), "2025-06-18")).toBe("announces no capabilities.tools");
  expect(initializeProblem(ready({ ...base, protocolVersion: "2024-11-05" }), "2025-06-18"))
    .toBe('names protocolVersion "2024-11-05" instead of "2025-06-18"');
  expect(initializeProblem({ jsonrpc: "2.0", id: 1, error: { code: -1, message: "no" } }, "2025-06-18")).toBe("carries an error");
});

test("a call that ran past its deadline did not exit, even when Bun answers 0 beside the flag", () => {
  // Bun sets this flag and still answers 0 when the direct process exited and a descendant held an output pipe, and the
  // output read stops at the deadline: read as a plain exit, a truncated transcript was compared as the whole answer.
  expect(callEnd({ exitCode: 0, signalCode: null, exitedDueToTimeout: true })).toEqual({ status: null, signal: "timeout" });
  expect(callEnd({ exitCode: 1, signalCode: "SIGKILL", exitedDueToTimeout: true })).toEqual({ status: null, signal: "SIGKILL" });
  expect(callEnd({ exitCode: 0, signalCode: null })).toEqual({ status: 0, signal: null });
  expect(callEnd({ exitCode: 2, signalCode: null })).toEqual({ status: 2, signal: null });
  expect(howEnded({ ...callEnd({ exitCode: 0, exitedDueToTimeout: true }), deadline: 180_000 }))
    .toBe("did not exit (signal timeout, 180 s deadline)");
});

test("a snapshot difference is named per path, a rewrite and a removal told apart", () => {
  // The patch and rebuild rows read this comparison, and the row prints the digest: an unchanged path, a rewritten one
  // and one a call removed each have to read differently, or a write that changed bytes can pass as no write at all.
  const before = new Map([["a.md", "1"], ["b.md", "2"], ["c.md", "3"]]);
  const after = new Map([["a.md", "1"], ["b.md", "9"], ["d.md", "4"]]);
  expect(changes(before, after)).toEqual(["b.md=9", "c.md=removed", "d.md=4"]);
  expect(changes(before, before)).toEqual([]);
  // The first `=` ends the name: a name holding one is encoded, so it cannot read as a shorter name with another value.
  const linked = changes(new Map(), new Map([["p", "link:q=dir"]])), dir = changes(new Map(), new Map([["p=link:q", "dir"]]));
  expect(linked).toEqual(["p=link:q=dir"]);
  expect(dir).toEqual(["p%3Dlink:q=dir"]);
  expect(changes(new Map(), new Map([["100%", "1"]]))).toEqual(["100%25=1"]);
});

test("a fixture name masks only the leading fixture root", () => {
  const name = writtenName("/fx", text => text);
  expect(name("/fx/vault/copy/fx/note.md", true)).toBe("<FX>/vault/copy/fx/note.md");
  expect(name("/fx", true)).toBe("<FX>");
  expect(name("/fxother/a.md", true)).toBe("/fxother/a.md");
  expect(name("/fx/a.md", false)).toBe("new:<FX>/a.md");
  expect(name("/fx/<TIME>%.md", false)).toBe("new:<FX>/<<TIME>%.md");
  // An arm root embedded deeper in the path stays as it was, so it is not folded into the other arm's own name.
  expect(writtenName("/s/fx-jit", text => text)("/s/fx-jit/vault/s/fx-jit/a.md", true)).toBe("<FX>/vault/s/fx-jit/a.md");
});

test("the six rows the measured builds produce are the ones the receipt cites", () => {
  const saved = readPlatformRecord(save("measured-rows.json", build()));
  const outcomes = Object.fromEntries((saved.assumptions as { id: string; outcome: string }[]).map(row => [row.id, row.outcome]));
  expect(outcomes).toEqual({
    "amem-version": "works unchanged", "own-root-entry": "needs a code change",
    "own-root-console": "needs a code change", "package-root-skills": "works with a named flag",
    "inbox-worker": "works unchanged", "spec-gitlink-worker": "needs a code change",
  });
});

// #461: each case below is a record the merge accepted before that issue, and each is refused or read as the code change
// it needs after it.
test("an MCP entry is the ordered argv defaultEntry writes, so a reordered or extra flag launches nothing", () => {
  // src/setup.ts defaultEntry writes `<bun> --smol <root>/bin/vmem.js mcp` for the package and `<vmem> mcp` for the
  // executable. Bun reads `<module> --smol` as an argument to the module, and an extra flag is one the entry never had.
  const jitEntry = (entryArgs: string[]) => tamper(build(), record => {
    (record.probes as { jit: Probes }).jit.setup.entryArgs = entryArgs;
  });
  for (const [name, entryArgs] of [["reordered", ["<ROOT>/bin/vmem.js", "--smol", "mcp"]],
    ["extra-flag", ["--smol", "--hot", "<ROOT>/bin/vmem.js", "mcp"]]] as const) {
    expect(() => readPlatformRecord(save(`jit-entry-${name}.json`, jitEntry([...entryArgs]))))
      .toThrow(/assumption own-root-entry has no outcome to compare against: .*entryArgs/);
  }
  // A moved executable is not a Bun launcher: handed `--smol <module> mcp` it parses `--smol` as its own flag.
  const moduleBeside = (probes: Probes): Probes =>
    ({ ...probes, setup: { ...probes.setup, entryArgs: ["--smol", "/opt/vmem/bin/vmem.js", "mcp"] } });
  expect(assumptionOutcome("own-root-entry", jitProbes(), moduleBeside(selfLaunched()), moduleBeside(selfLaunched())))
    .toBe("needs a code change");
});

test("an error line keeps its severity when a warning with the same code came first", () => {
  const output = ["src/a.ts(1,1): warning TS100058: RegExp literals cannot be created by AOT.",
    "src/b.ts(2,2): error TS100058: RegExp literals cannot be created by AOT.", ""].join("\n");
  expect(classifyCheck(output).findings.map(row => `${row.code} ${row.severity} ${String(row.count)}`))
    .toEqual(["TS100058 error 2"]);
  const copy = tamper(build(), record => {
    const checkAot = record.checkAot as { output: string; totalLines: number; findings: CheckFinding[] };
    checkAot.output = CHECK_OUTPUT + output;
    const reading = classifyCheck(checkAot.output);
    checkAot.totalLines = reading.totalLines;
    checkAot.findings = reading.findings;
  });
  expect(() => readPlatformRecord(save("mixed-severity.json", copy))).toThrow(/error/);
});

test("a failed-gate receipt the producer wrote with two warm-ups merges, and an unnamed difference is still refused", () => {
  // The producer numbers every session it ran, warm-ups included, and compares each with its arm's first session, a
  // warm-up the record does not keep. Stored session 0 drifting is therefore named as run 2, not run 0.
  const warmup = 2;
  const baseline = build();
  const stored = baseline.mcpSessions as { jit: Record<string, unknown>[]; aot: Record<string, unknown>[] };
  const key = (row: Record<string, unknown>) => JSON.stringify([row.status, row.transcriptHash, row.stderr, row.written, row.toolsHash]);
  const copy = tamper(baseline, record => {
    record.warmup = warmup;
    const sessions = record.mcpSessions as typeof stored;
    for (const arm of ["jit", "aot"] as const) sessions[arm][0]!.transcriptHash = "0011223344556677";
    // Run 1 of the AOT arm alone differs, so the producer also names the two arms of that run as differing.
    sessions.aot[1]!.stderr = "warn";
    const runs = [...Array.from({ length: warmup }, () => ({ jit: stored.jit[1]!, aot: stored.aot[1]! })),
      ...sessions.jit.map((row, index) => ({ jit: row, aot: sessions.aot[index]! }))];
    record.mcpDrift = mcpDriftOf(runs.map(run => ({
      jit: { key: key(run.jit), written: run.jit.written as string[] },
      aot: { key: key(run.aot), written: run.aot.written as string[] } })));
    record.equivalenceHolds = false;
  });
  expect(copy.mcpDrift).toEqual(["mcp jit run 2 drifted", "mcp aot run 2 drifted", "mcp aot run 3 drifted",
    "mcp run 3: jit and aot stdout differ"]);
  expect(readPlatformRecord(save("drift-warmup.json", copy)).equivalenceHolds).toBe(false);
  // A difference the producer did not name is still a record contradicting itself.
  const unnamed = tamper(copy, record => {
    for (const arm of ["jit", "aot"] as const) (record.mcpSessions as typeof stored)[arm][4]!.toolsHash = "0123456789abcdef";
  });
  expect(() => readPlatformRecord(save("drift-unnamed.json", unnamed)))
    .toThrow(/MCP jit run 6 has toolsHash "0123456789abcdef" where run 3 has "dce018b06952a1ed", and its mcpDrift does not name that run/);
});

test("skill counts and a successful inbox page are nonnegative whole numbers", () => {
  const cases: [string, (probes: Probes) => void, RegExp][] = [
    ["skills-negative", probes => { probes.skills.install = -1; }, /plain probes: skills/],
    ["skills-fraction", probes => { probes.skills.refused = 0.5; }, /plain probes: skills/],
    ["setup-skills", probes => { probes.setup.skills.install = Number.NaN; }, /plain probes: setup/],
    ["inbox-null", probes => { probes.inbox.rows = null; }, /plain probes: inbox/],
    ["inbox-negative", probes => { probes.inbox.more = -2; }, /plain probes: inbox/],
  ];
  for (const [name, change, refusal] of cases) {
    const copy = tamper(build(), record => {
      const probes = record.probes as { plain: Probes };
      change(probes.plain);
      for (const row of record.assumptions as { plain: Probes }[]) row.plain = probes.plain;
    });
    expect(() => readPlatformRecord(save(`counts-${name}.json`, copy))).toThrow(refusal);
  }
  // A worker that never started has no page, so its failure representation stays a record the merge reads.
  const unstarted = tamper(build(), record => {
    const probes = record.probes as { plain: Probes };
    Object.assign(probes.plain.inbox, { status: 1, started: false, rows: null, more: null, error: "worker missing" });
    for (const row of record.assumptions as { plain: Probes; outcome: string; id: string }[]) row.plain = probes.plain;
    const rows = record.assumptions as { id: string; outcome: string }[];
    rows.find(row => row.id === "inbox-worker")!.outcome = "works with a named flag";
  });
  expect(() => readPlatformRecord(save("counts-unstarted.json", unstarted))).not.toThrow();
});

test("an equivalence row's detail follows its verdict", () => {
  // The producer writes a detail only for a difference, so a same row with one, or a differing row without one, is a
  // record its producer did not write.
  const sameWithDetail = tamper(build(), record => {
    (record.equivalence as { same: boolean; detail?: string }[])[0]!.detail = "exit 0 vs 1";
  });
  expect(() => readPlatformRecord(save("equivalence-same-detail.json", sameWithDetail)))
    .toThrow(/equivalence row --version is same but carries a detail/);
  const differsBare = tamper(build(), record => {
    (record.equivalence as { same: boolean }[])[0]!.same = false;
    record.equivalenceHolds = false;
  });
  expect(() => readPlatformRecord(save("equivalence-bare-difference.json", differsBare)))
    .toThrow(/equivalence row --version differs but names no detail/);
});

test("a response frame carries only an id and a result or an error, and a notification's params is an object", () => {
  // The pinned MCP client rejects a response that also names a method or params, and a notification whose params is an
  // array, so --check refuses each instead of comparing the result beside it.
  expect(frameProblem('{"jsonrpc":"2.0","id":2,"result":{"tools":[]},"method":"tools/list"}'))
    .toBe("answers id 2 and names a method or params");
  expect(frameProblem('{"jsonrpc":"2.0","id":2,"result":{},"params":{}}')).toBe("answers id 2 and names a method or params");
  expect(frameProblem('{"jsonrpc":"2.0","id":2}')).toBe("answers id 2 with neither a result nor an error");
  expect(frameProblem('{"jsonrpc":"2.0","id":2,"result":{},"error":{"code":1,"message":"x"}}'))
    .toBe("answers id 2 with both a result and an error");
  expect(frameProblem('{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"no"}}')).toBeUndefined();
  expect(frameProblem('{"jsonrpc":"2.0","method":"notifications/x","params":[]}'))
    .toBe('names "notifications/x" and carries params that are not an object');
});

test("a snapshot records a FIFO by its kind without opening it, in a subprocess held to a deadline", () => {
  const root = mkdtempSync(join(dir, "fifo-"));
  // Opening a FIFO for its digest blocks until a writer appears, so the walk has to name it from the directory entry.
  // The walk is synchronous: run in this process, a regression that opened the FIFO would hang every test (#467).
  expect(Bun.spawnSync(["mkfifo", join(root, "pipe")]).exitCode).toBe(0);
  const probe = `import { snapshotTree } from ${JSON.stringify(join(import.meta.dir, "..", "scripts", "aot-record.ts"))};
console.log(snapshotTree([${JSON.stringify(root)}], [], text => text).get(${JSON.stringify(join(root, "pipe"))}));`;
  const run = Bun.spawnSync([process.execPath, "-e", probe], { timeout: 10_000, killSignal: "SIGKILL" });
  expect({ exit: run.exitCode, timedOut: run.exitedDueToTimeout === true, out: run.stdout.toString().trim() })
    .toEqual({ exit: 0, timedOut: false, out: "special:fifo" });
}, 20_000);

test("a snapshot compares paths a mask joins by their own names", () => {
  const root = mkdtempSync(join(dir, "snapshot-"));
  const named = (path: string) => maskText(path, [[root, "<ROOT>"]]), body = (text: string) => text;
  const shot = () => snapshotTree([root], [], body);
  const [a, b, c] = ["2026-01-01T00:00:00Z.md", "2026-01-02T00:00:00Z.md", "2026-01-03T00:00:00Z.md"].map(name => join(root, name));
  writeFileSync(a!, "first"); writeFileSync(b!, "second");
  const files = shot();
  // The three names mask to one, and each file is still compared with itself: a rewrite of either is a change, a swap
  // changes both, and moving the pair one name on rewrites the middle file as well as removing one and adding one.
  writeFileSync(a!, "rewritten");
  expect(changes(files, shot(), named)).toEqual([expect.stringMatching(/^<ROOT>\/<TIME>\.md=/)]);
  writeFileSync(a!, "second"); writeFileSync(b!, "first");
  expect(changes(files, shot(), named)).toHaveLength(2);
  rmSync(a!); writeFileSync(b!, "first"); writeFileSync(c!, "second");
  expect(changes(files, shot(), named)).toHaveLength(3);
  // One link whose target holds a comma is not two links.
  const links = mkdtempSync(join(dir, "links-"));
  symlinkSync("a,link:b", join(links, "2026-01-01T00:00:00Z.md"));
  const one = snapshotTree([links], [], body);
  rmSync(join(links, "2026-01-01T00:00:00Z.md"));
  symlinkSync("a", join(links, "2026-01-01T00:00:00Z.md")); symlinkSync("b", join(links, "2026-01-02T00:00:00Z.md"));
  expect(changes(one, snapshotTree([links], [], body))).toHaveLength(2);
});

test("two arms that rewrite different existing timestamp-named files do not read as the same write", () => {
  // Each arm has its own fixture holding the same two siblings with the same bytes. JIT rewrites the first and AOT the
  // second to the same new bytes: masked by time, both named one entry, and the row read `same` (#467).
  // The deltas come from fixtureWrites, the function the script's writesSince calls.
  const names = ["2026-01-01T00:00:00Z.md", "2026-01-02T00:00:00Z.md"];
  const arm = (rewrite: string) => {
    const root = mkdtempSync(join(dir, "arm-")), fx = { root, vault: join(root, "vault"), state: join(root, "state") };
    mkdirSync(fx.vault); mkdirSync(join(fx.state, "indexes"), { recursive: true });
    for (const name of names) writeFileSync(join(fx.vault, name), "same bytes");
    const mask = (text: string) => maskText(text, [[root, "<FX>"]]);
    const before = fixtureSnapshot(fx, mask);
    writeFileSync(join(fx.vault, rewrite), "new bytes");
    return { written: fixtureWrites(before, fx, mask), fx, mask, before: fixtureSnapshot(fx, mask) };
  };
  const jit = arm(names[0]!), aot = arm(names[1]!);
  expect(jit.written).toEqual([expect.stringMatching(/^<FX>\/vault\/2026-01-01T00:00:00Z\.md=/)]);
  // The detail shows each entry masked, while the counts say the arms wrote different files.
  expect(writtenDifference(jit.written, aot.written))
    .toMatch(/^files written differ: <FX>\/vault\/<TIME>\.md=\S+ \(jit 1, aot 0\), <FX>\/vault\/<TIME>\.md=\S+ \(jit 0, aot 1\)$/);
  // A file the call created is still masked in full, so the arms' differently timed names compare equal.
  writeFileSync(join(jit.fx.vault, "2026-03-01T10:00:00Z.md"), "created");
  writeFileSync(join(aot.fx.vault, "2026-03-01T10:00:07Z.md"), "created");
  const created = (one: typeof jit) => fixtureWrites(one.before, one.fx, one.mask);
  expect(created(jit)).toEqual([expect.stringMatching(/^new:<FX>\/vault\/<TIME>\.md=/)]);
  expect(writtenDifference(created(jit), created(aot))).toBe("");
  // A directory one arm created literally named like the mask is not one the other arm created with a timestamp.
  mkdirSync(join(jit.fx.vault, "<TIME>")); mkdirSync(join(aot.fx.vault, "2026-03-02T10:00:00Z"));
  expect(writtenDifference(created(jit), created(aot)))
    .toBe("files written differ: new:<FX>/vault/<<TIME>=dir (jit 1, aot 0), new:<FX>/vault/<TIME>=dir (jit 0, aot 1)");
  rmSync(join(jit.fx.vault, "<TIME>"), { recursive: true }); rmSync(join(aot.fx.vault, "2026-03-02T10:00:00Z"), { recursive: true });
  // The escape keeps the mask's boundaries: two durations in created names still compare equal.
  mkdirSync(join(jit.fx.vault, "<2s")); mkdirSync(join(aot.fx.vault, "<3s"));
  expect(created(jit)).toContain("new:<FX>/vault/<<<DUR>=dir");
  expect(writtenDifference(created(jit), created(aot))).toBe("");
  // An existing file literally named like the mask is not the same entry as a timestamped file the other arm created.
  const literal = mkdtempSync(join(dir, "arm-")), stamped = mkdtempSync(join(dir, "arm-"));
  writeFileSync(join(literal, "<TIME>.md"), "old");
  const mask = (root: string) => (text: string) => maskText(text, [[root, "<FX>"]]);
  const rewrote = snapshotTree([literal], [], mask(literal)), fresh = snapshotTree([stamped], [], mask(stamped));
  writeFileSync(join(literal, "<TIME>.md"), "new"); writeFileSync(join(stamped, "2026-03-01T10:00:00Z.md"), "new");
  expect(writtenDifference(changes(rewrote, snapshotTree([literal], [], mask(literal)), writtenName(literal, mask(literal))),
    changes(fresh, snapshotTree([stamped], [], mask(stamped)), writtenName(stamped, mask(stamped))))).not.toBe("");
});

test("a child created under different existing timestamp-named directories is not the same write", () => {
  // Both fixtures hold the same two timestamp-named directories. JIT creates a child in the first and AOT in the second:
  // masking the existing parent too named both one entry.
  const parents = ["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"];
  const arm = (parent: string) => {
    const root = mkdtempSync(join(dir, "arm-")), fx = { root, vault: join(root, "vault"), state: join(root, "state") };
    for (const name of parents) mkdirSync(join(fx.vault, name), { recursive: true });
    mkdirSync(join(fx.state, "indexes"), { recursive: true });
    const mask = (text: string) => maskText(text, [[root, "<FX>"]]);
    const before = fixtureSnapshot(fx, mask);
    writeFileSync(join(fx.vault, parent, "2026-03-01T10:00:00Z.md"), "created");
    return fixtureWrites(before, fx, mask);
  };
  const jit = arm(parents[0]!), aot = arm(parents[1]!);
  expect(jit).toEqual([expect.stringMatching(/^new:<FX>\/vault\/2026-01-01T00:00:00Z\/<TIME>\.md=/)]);
  expect(writtenDifference(jit, aot)).not.toBe("");
});

test("children grouped differently under created timestamp-named directories are not the same write", () => {
  // Each call creates two timestamp-named directories. JIT writes both children into the first, AOT one into each:
  // masked below the existing parent, both flattened to the same rows (#472).
  const arm = (split: boolean) => {
    const root = mkdtempSync(join(dir, "arm-")), fx = { root, vault: join(root, "vault"), state: join(root, "state") };
    mkdirSync(fx.vault); mkdirSync(join(fx.state, "indexes"), { recursive: true });
    const mask = (text: string) => maskText(text, [[root, "<FX>"]]);
    const before = fixtureSnapshot(fx, mask);
    const a = join(fx.vault, "2026-03-01T10:00:00Z"), b = join(fx.vault, "2026-03-01T10:00:01Z");
    mkdirSync(a); mkdirSync(b);
    writeFileSync(join(a, "one.md"), "x"); writeFileSync(join(split ? b : a, "two.md"), "y");
    return fixtureWrites(before, fx, mask);
  };
  expect(writtenDifference(arm(false), arm(true))).not.toBe("");
  // The same grouping in both arms still compares equal.
  expect(writtenDifference(arm(true), arm(true))).toBe("");
});

test("the write detail masks the unencoded name of an existing file", () => {
  // `changes` encodes `=` as `%3D`; masking after encoding lost the boundary before the duration (#472).
  const arm = (name: string) => {
    const root = mkdtempSync(join(dir, "arm-")), fx = { root, vault: join(root, "vault"), state: join(root, "state") };
    mkdirSync(fx.vault); mkdirSync(join(fx.state, "indexes"), { recursive: true });
    writeFileSync(join(fx.vault, name), "old");
    const mask = (text: string) => maskText(text, [[root, "<FX>"]]);
    const before = fixtureSnapshot(fx, mask);
    writeFileSync(join(fx.vault, name), "new");
    return fixtureWrites(before, fx, mask);
  };
  const jit = arm("run=2s.md"), aot = arm("run=3s.md");
  // The comparison key stays encoded and exact.
  expect(jit).toEqual([expect.stringMatching(/^<FX>\/vault\/run%3D2s\.md=/)]);
  const shown = writtenDifference(jit, aot);
  expect(shown).toContain('"<FX>/vault/run=<DUR>.md"=');
  // Two links with distinct keys do not display as one row.
  expect(writtenDifference(["a%3Dlink:b=link:c"], ["a=link:b=link:c"]))
    .toBe('files written differ: "a=link:b"=link:c (jit 1, aot 0), a=link:b=link:c (jit 0, aot 1)');
  expect(shown).not.toMatch(/[23]s\.md/);
});

test("a substitution that spans created segments masks the same way on both arms", () => {
  // The mask replaces an arm-specific two-segment path (#476). Masking one segment at a time missed it, and the
  // difference spread into every group tag above it.
  const arm = (token: string) => {
    const root = mkdtempSync(join(dir, "arm-")), fx = { root, vault: join(root, "vault"), state: join(root, "state") };
    mkdirSync(fx.vault); mkdirSync(join(fx.state, "indexes"), { recursive: true });
    const mask = (text: string) => maskText(text, [[root, "<FX>"], [`mirror/${token}`, "<ARM>"]]);
    const before = fixtureSnapshot(fx, mask);
    mkdirSync(join(fx.vault, "mirror", token, "deep"), { recursive: true });
    writeFileSync(join(fx.vault, "mirror", token, "deep", "note.md"), "same");
    return fixtureWrites(before, fx, mask);
  };
  const jit = arm("arm-one"), aot = arm("arm-two");
  expect(jit.some(row => row.startsWith("new:<FX>/vault/<ARM>"))).toBe(true);
  expect(jit.join("\n")).not.toContain("arm-one");
  // `mirror`'s tag cannot sit inside `<ARM>`, so it moves to the next boundary: the note still carries all three tags.
  const note = jit.find(row => row.includes("note.md")) ?? "";
  expect(note).toMatch(/^new:<FX>\/vault\/<ARM><G:[0-9a-f]{8}><G:[0-9a-f]{8}>\/deep<G:[0-9a-f]{8}>\/note\.md=/);
  expect(writtenDifference(jit, aot)).toBe("");
});

test("a snapshot sees an empty directory created or removed, and still skips the derived indexes", () => {
  const root = mkdtempSync(join(dir, "dirs-")), mask = (text: string) => text;
  mkdirSync(join(root, "indexes"));
  const before = snapshotTree([root], [join(root, "indexes")], mask);
  // The skipped directory is neither an entry nor walked, so nothing under it can read as a write.
  expect([...before.keys()]).toEqual([]);
  mkdirSync(join(root, "exports"));
  mkdirSync(join(root, "indexes", "derived"));
  expect(changes(before, snapshotTree([root], [join(root, "indexes")], mask))).toEqual([`${join(root, "exports")}=dir`]);
  const withDir = snapshotTree([root], [join(root, "indexes")], mask);
  rmSync(join(root, "exports"), { recursive: true });
  expect(changes(withDir, snapshotTree([root], [join(root, "indexes")], mask))).toEqual([`${join(root, "exports")}=removed`]);
});

test("the write difference names an entry the arms hold a different number of times", () => {
  // Two masked entries can be equal; a membership filter dropped the entry and printed `files written differ: ` alone.
  expect(writtenDifference(["<FX>/<TIME>.md=abc", "<FX>/<TIME>.md=abc"], ["<FX>/<TIME>.md=abc"]))
    .toBe("files written differ: <FX>/<TIME>.md=abc (jit 2, aot 1)");
  expect(writtenDifference(["a=1"], ["b=2"])).toBe("files written differ: a=1 (jit 1, aot 0), b=2 (jit 0, aot 1)");
  expect(writtenDifference(["a=1", "b=2"], ["a=1", "b=2"])).toBe("");
});

test("the commit a record names is never blank, and a lookup that cannot start is a problem, not a throw", () => {
  const head = { status: 0, stdout: "abc1234\n", stderr: "" };
  expect(commitLookup(undefined, () => head)).toEqual({ commit: "abc1234" });
  expect(commitLookup("def5678", () => head)).toEqual({ commit: "def5678" });
  // A lookup that exits 0 and prints nothing named no commit, and a blank one read as named.
  expect(commitLookup(undefined, () => ({ status: 0, stdout: " \n", stderr: "" })).problem)
    .toMatch(/exited 0 but printed no commit/);
  expect(commitLookup("", () => head).problem).toMatch(/AOT_MEASURE_COMMIT is set but blank/);
  expect(commitLookup("  ", () => head).commit).toBeUndefined();
  const thrown = commitLookup(undefined, () => { throw new Error("spawn git ENOENT"); });
  expect(thrown.commit).toBeUndefined();
  expect(thrown.problem).toMatch(/could not start: spawn git ENOENT/);
});

test("what an MCP session prints is counted in bytes over the session, not over what is still buffered", () => {
  const budget = streamBudget(8);
  expect(budget("stdout", 4)).toBe(false);
  // The reader consumed those lines, so the buffer is empty again; the session has still printed four bytes.
  expect(budget("stdout", 4)).toBe(false);
  expect(budget("stdout", 1)).toBe(true);
  // Each stream has its own count, and it is charged the bytes read: three characters of Hangul are nine of them.
  expect(budget("stderr", new TextEncoder().encode("가나다").byteLength)).toBe(true);
});

test("a pair near midnight waits past it, and one that crossed keeps its difference with the crossing named", () => {
  // The fixture runs in UTC, so the day the writer stamps and the day the guard reads are the same one.
  expect(fixtureEnv({ home: "h", state: "s", amem: "a", hub: "u", tmp: "t", bin: "b" }).TZ).toBe("UTC");
  expect(calendarDay(new Date("2026-03-04T23:59:59Z"))).toBe("2026-03-04");
  expect(rolloverWait(new Date("2026-03-04T12:00:00Z"), 120_000)).toBe(0);
  expect(rolloverWait(new Date("2026-03-04T23:59:00Z"), 120_000)).toBe(61_000);
  expect(rolloverWait(new Date("2026-03-04T23:58:00Z"), 120_000)).toBe(0);
  expect(rolloverCause(new Date("2026-03-04T23:59:59Z"), new Date("2026-03-04T23:59:59.500Z"))).toBe("");
  expect(rolloverCause(new Date("2026-03-04T23:59:59Z"), new Date("2026-03-05T00:00:01Z")))
    .toMatch(/ran from 2026-03-04 into 2026-03-05 \(UTC\).*run --check again away from midnight/);
});

test("a round that failed on its second arm still reports what its first arm drifted or wrote", () => {
  // The failure receipt is written from the rounds so far; a round cut short by the second arm's failure used to be left
  // out, and the first arm's drift or write went with it.
  const same = { key: "k", written: [] };
  expect(mcpDriftOf([{ jit: same, aot: same }, { jit: { key: "other", written: ["notes/a.md=1"] } }]))
    .toEqual(["mcp jit run 1 drifted", "mcp jit run 1 wrote notes/a.md=1"]);
});
