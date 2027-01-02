import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Test-only: the fixture authors amem rows through agent-mem's own stores; src/ reaches the root only via the seam.
import { appendAlias, CaptureStore, MemoryStore, migrate } from "@staix/agent-mem";
import { terminalText } from "@staix/cli-output";
import { readAmemForMining } from "../src/amem/seam.ts";
import { maskText, oneLine, sampleText } from "../src/sample-text.ts";
import { addVault } from "../src/registry.ts";
import { runAsync } from "../src/cli.ts";
import { createVaultMcp, VMEM_TOOL_NAMES } from "../src/mcp-vault.ts";
import {
  allPeople, buildSurfaceIndex, isSyntheticPrompt, communityToCandidate, findMatches, jaccard, mineRecords, mineSkills, vaultRecords, nodeId, skillFrontmatter, slugify, tokenize,
  type MineRecord, type RegistryProject, type ScoreGraph, type SurfaceKind,
} from "../src/skills-mine.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "skills-mine");
const oracle = JSON.parse(readFileSync(join(FIXTURES, "python-oracle.json"), "utf8"));
const actions = [{ canon: "summarize", surface: ["요약", "요약해줘", "summarize", "summary"] }, { canon: "organize", surface: ["정리", "정리해줘", "organize", "tidy"] }, { canon: "create", surface: ["작성", "create", "write", "draft"] }];
const objects = [{ canon: "meeting-notes", surface: ["회의록", "meeting", "meeting-notes"] }, { canon: "email", surface: ["메일", "email", "Gmail"] }, { canon: "inbox", surface: ["inbox", "수신함"] }];
const projects: RegistryProject[] = [{ id: "alpha", name: "Alpha", keywords: { ko: ["알파"], en: ["Alpha Lab"] }, acronyms: ["AL"], people: ["Kim Minsu", "홍길동"], orgs: ["Acme Corp"], sub_projects: [{ id: "alpha-web", keywords_extra: ["web portal"] }] }];

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("dictionary matching, slugs and masking match the Python materialize.py functions", () => {
  const index = buildSurfaceIndex(actions, objects, projects);
  // Same surfaces in the same longest-first order; person canons are digests here instead of name slugs.
  expect(index.map(s => [s.surface, s.kind])).toEqual(oracle.index.map(([surface, kind]: string[]) => [surface, kind]));
  for (const [i, s] of index.entries()) if (s.kind !== "person") expect(s.canon).toBe(oracle.index[i][2]);
  const persons = index.filter(s => s.kind === "person");
  expect(persons.every(s => /^p[0-9a-f]{10}$/.test(s.canon))).toBe(true);
  const texts = ["Please summarize the Meeting notes for Alpha Lab", "회의록 요약해줘 그리고 메일 작성", "TIDY the inbox; write a DRAFT", "홍길동 asked Kim Minsu about AL web portal", "summarizes GMAIL"];
  const personOf = new Map(persons.map(s => [slugify(s.surface), nodeId("person", s.canon)]));
  texts.forEach((text, i) => {
    const expected = (oracle.matches[i] as [string, string][]).map(([kind, canon]) => kind === "person" ? personOf.get(canon)! : nodeId(kind as SurfaceKind, canon)).sort();
    expect([...findMatches(text, index)].sort()).toEqual(expected);
  });
  expect(["Acme Corp", "  Hello  World ", "a/b:c", "", "회의 록!!", "x__y..z"].map(slugify)).toEqual(oracle.slug);
  const people = allPeople(projects);
  expect(people).toEqual(oracle.people);
  expect(["mail me at kim@example.org", "see /Users/x/notes/a.md and ~/w/b", "C:\\Users\\x\\f.txt done", "홍길동 met Kim Minsu"].map(t => maskText(t, people))).toEqual(oracle.mask);
  expect(nodeId("action", "Summarize")).toBe("action--summarize");
  expect(nodeId("org", "Acme Corp")).toBe("entity--org--acme-corp");
  expect(nodeId("project", "alpha-web")).toBe("entity--project--alpha-web");
  // Masking follows matching: ASCII names case-insensitively (as literals), Hangul exactly.
  expect(maskText("kim minsu and KIM MINSU met 홍길동", people)).toBe("[PERSON] and [PERSON] met [PERSON]");
  expect(maskText("a.b c", ["a.b"])).toBe("[PERSON] c");
  expect(maskText("axb c", ["a.b"])).toBe("axb c");
});

test("emails and drive paths are masked in every width, and other text stays as written (#503 AC1, AC2)", () => {
  const cases: [string, string][] = [
    ["mail kim＠example.org now", "mail [EMAIL] now"], ["mail ｋｉｍ＠ｅｘａｍｐｌｅ．ｏｒｇ now", "mail [EMAIL] now"], ["mail kim\u200b@exam\u00adple.org now", "mail [EMAIL] now"],
    ["open c:\\users\\kim\\a.md now", "open [PATH] now"], ["open Ｃ：＼users＼kim now", "open [PATH] now"], ["c:/a and ABC:\\b", "[PATH]"], ["see ABC:\\b now", "see AB[PATH] now"],
    ["가격 １０００원 ＠ 오늘, １：１ ⅓ ℅ 담당", "가격 １０００원 ＠ 오늘, １：１ ⅓ ℅ 담당"], ["abc:\\n stays", "abc:\\n stays"], ["👍🏽 a＠b 👨‍👩‍👧 kim@example.org 끝", "👍🏽 a＠b 👨‍👩‍👧 [EMAIL] 끝"],
    // A character that stands for several, and marks that join the letter before them.
    ["mail kim＠ﬁrm.example now", "mail [EMAIL] now"], ["open C:\\ｶﾞｲﾄﾞ\\메모.md now", "open [PATH] now"], ["open /home/cafe\u0301/a.md now", "open [PATH] now"],
    ["open c:\\users/kim\\a.md now", "open [PATH] now"], ["open c:\\\\users\\\\kim now", "open [PATH] now"], ["see https://example.org/a now", "see https:[PATH] now"],
    ["open C:\\reports\\⑴매출.md now", "open [PATH] now"], ["open ｃ：＼reports＼⑴매출.md now", "open [PATH] now"], ["`foo`/bar and `baz`", "`foo`[PATH] and `baz`"],
    ["copy 'C:\\docs\\a.docx' to .\\backup\\a.docx now", "copy '[PATH]' to .\\backup\\a.docx now"],
    ["cc -Ic:\\sdk\\include now", "cc -I[PATH] now"], ["cc -IC:\\sdk\\lib now", "cc -I[PATH] now"], ["cl /Ic:\\sdk\\include now", "cl [PATH] now"],
    // A lowercase drive letter after a script without spaces, and after a longer flag with either separator (#507 AC1).
    ["请打开c:\\docs\\report.docx。然后", "请打开[PATH]。然后"], ["파일c:/docs/report.docx, 다음", "파일[PATH], 다음"], ["ファイルｃ：＼docs＼a.md", "ファイル[PATH]"],
    ["cc -isystemc:/sdk\\include demo.c", "cc -isystem[PATH] demo.c"], ["cc -isystemC:/sdk/lib demo.c", "cc -isystem[PATH] demo.c"], ["cc -isystemc:\\sdk\\x demo.c", "cc -isystem[PATH] demo.c"],
    ["go 파일c:/a-Ic:\\sdk\\x now", "go 파일[PATH] now"], ["go c:/a-Ic:\\sdk\\y now", "go [PATH] now"],
    ["alpha_c:\\n alpha1c:\\n -https://example.org", "alpha_c:\\n alpha1c:\\n -https:[PATH]"],
  ];
  expect(cases.map(([text]) => maskText(text, []))).toEqual(cases.map(([, masked]) => masked));
});

test("where the end of a path is not certain more is hidden, and the rest of the text stays (#506 AC2)", () => {
  const cases: [string, string][] = [
    // In quotes: to the closing one on the same line.
    ['see "c:/Case Study/my notes.md" now', 'see "[PATH]" now'], ["see “c:/Case Study/my notes.md” now", "see “[PATH]” now"], ["see 「c:/Case Study/my notes.md」を確認", "see 「[PATH]」を確認"],
    ['cc -I"c:/Case Study/Project Name/include" -c main.c', 'cc -I"[PATH]" -c main.c'], ['open(r"C:\\reports\\my notes.md") and \\d', 'open(r"[PATH]") and \\d'],
    ["run `/opt/My Tools/run me` now", "run `[PATH]` now"], ["run ``/opt/My Tools/run me`` now", "run ``[PATH]`` now"], ["`foo`/bar and `baz qux`", "`foo`[PATH] and `baz qux`"],
    ["don't open 'c:\\Kim's Files\\a b.md' now", "don't open '[PATH]' now"], ["'C:\\docs\\a.md'를 확인하고 'b c'", "'[PATH]'를 확인하고 'b c'"],
    ['"c:/Case Study/a b.md', '"[PATH] Study[PATH] b.md'], ['"/home/a\nsays "hello there" again', '"[PATH]\nsays "hello there" again'],
    // A drive path without quotes: to the last name on the line that a backslash comes before.
    ["open c:\\Case Study\\notes.md now", "open [PATH] now"], ["C:\\My Files\\plan.md 를 열고", "[PATH] 를 열고"], ["c:\\Node.js Projects\\demo\\main.js", "[PATH]"], ["c:\\docs\\Plan.v2 Drafts\\minutes.md", "[PATH]"],
    ["open C:\\work 폴더에서 src\\main.ts 확인", "open [PATH] 확인"], ["c:\\a b\\c and d:\\e f\\g then", "[PATH] then"], ["c:\\a b\\ then", "[PATH] then"], ["cl /Ic:\\My Sdk\\include now", "cl [PATH] now"],
    ["c:\\reports\\my plan.md stays", "[PATH] plan.md stays"], ["open c:\\a\nsee .\\b c", "open [PATH]\nsee .\\b c"], ["open c:\\a\r\nsee .\\b c", "open [PATH]\r\nsee .\\b c"],
    ["see c:/Case Study/notes.md", "see [PATH] Study[PATH]"], ["see /home/Case Study/notes.md", "see [PATH] Study[PATH]"], ["ls /home/Case\\ Study/a.md now", "ls [PATH] now"],
    // Signs belong to a name, and the punctuation after it does not.
    ["c:\\reports\\budget+plan.xlsx now", "[PATH] now"], ["c:\\test\\folder+info/자료.txt now", "[PATH] now"], ["c:\\work\\C++20-tutorial.pdf now", "[PATH] now"], ["C:/C++Projects/Hello/main.cpp now", "[PATH] now"],
    ["c:\\reports\\[draft]sales.xlsx now", "[PATH] now"], ["/srv/app/(group)/[id]/page.tsx now", "[PATH] now"], ["/data/a&b#1@2=3,4.csv, then", "[PATH], then"], ["see /srv/a+b; or /srv/c! Then", "see [PATH]; or [PATH]! Then"],
    ["(see /srv/a(1).md) and [c:/b[2].md], x", "(see [PATH]) and [[PATH]], x"], ["**/srv/a** |/srv/b| </div>", "**[PATH]** |[PATH]| <[PATH]>"], ["go to /srv/a：다음, /srv/b，然后", "go to [PATH], [PATH]，然后"],
    // A quote after a flag or a prefix, and names that start with a sign.
    ["cc -I'c:/My SDK/include' demo.c", "cc -I'[PATH]' demo.c"], ["open(r'C:\\My Files\\a b.md')", "open(r'[PATH]')"], ['read "~/!Archive/Client Report.md" now', 'read "[PATH]" now'], ['read "/,a b/c" now', 'read "[PATH]" now'],
    ["see ~/!Archive/a.md now", "see [PATH] now"], ["either / or 'a'/'b' and \"/\" stay", "either / or 'a'/'b' and \"/\" stay"], ["请使用-isystemc:\\sdk\\include 选项", "请使用-isystem[PATH] 选项"], ["파일-Ic:/sdk 확인", "파일-I[PATH] 확인"],
    [`cc -DNAME="" -I"c:/My SDK/include" demo.c`, `cc -DNAME="" -I"[PATH]" demo.c`], [`cc -DNAME='' -I'c:/My SDK/include' demo.c`, `cc -DNAME='' -I'[PATH]' demo.c`], [`cc -DNAME="" -I"/My SDK/include" demo.c`, `cc -DNAME="" -I"[PATH]" demo.c`],
    ['read "~/「자료」/Client Report.md" now', 'read "[PATH]" now'], ["read ~/★자료/notes.md now", "read [PATH] now"], ['split("/", "a b") and \'/\' stay', 'split("/", "a b") and \'/\' stay'],
    // A quote right before a path opens, whatever stands before it, in every pair of quotes.
    ["cc -I'Headers' -I'c:/My SDK/include' main.c", "cc -I'Headers' -I'[PATH]' main.c"], ["cc -I'Headers' -I'/My SDK/include' main.c", "cc -I'Headers' -I'[PATH]' main.c"], ['say "foo"/bar and "baz"', 'say "foo"[PATH]"baz"'],
    ['read "~/ Client Files/Annual Report.md" now', 'read "[PATH]" now'], ['read "~/|자료/Client Report.md" now', 'read "[PATH]" now'], ['<a href="x"/> <b c="y z"> "/ " stay', '<a href="x"/> <b c="y z"> "/ " stay'],
    ["see ‹c:/Case Study/Client Report.md› now", "see ‹[PATH]› now"], ["see „c:/Case Study/Client Report.md“ now", "see „[PATH]“ now"], ["see »/Case Study/a b.md« now", "see »[PATH]« now"], ["r'c:/My Docs/x'if y", "r'[PATH]'if y"],
    ["copy ＂C:\\My Docs\\Budget.xlsx＂ to .\\backup\\a.xlsx now", "copy ＂[PATH]＂ to .\\backup\\a.xlsx now"], ["copy ＇C:\\My Docs\\a.md＇ to .\\b now", "copy ＇[PATH]＇ to .\\b now"],
    ['read "~/> Client Files/Annual Report.md" now', 'read "[PATH]" now'], ['read "/> Client Files/a b.md" now', 'read "[PATH]" now'], ['copy "/opt"/tools to "Backup Folder" now', 'copy "[PATH]"[PATH]"Backup Folder" now'],
    ['read `cat "/etc/hosts"` (`~/My Files/Annual Report.md`) today', 'read `cat "[PATH]"` (`[PATH]`) today'], ['{"cwd":"C:\\\\"}', '{"cwd":"[PATH]"}'], ['{"cwd":"C:\\"}', '{"cwd":"C:\\"}'],
    ['{"cwd":"C:\\/"} x', '{"cwd":"[PATH]"} x'], ['{"cwd":"C:\\\\","out":"D:\\\\Team\\\\file.md"}', '{"cwd":"[PATH]","out":"[PATH]"}'], ['{"cwd":"C:\\","out":"D:\\Team\\file.md"}', '{"cwd":"C:\\","out":"[PATH]"}'],
    ['Compare ` $HOME `/docs with `~/Client Files/Annual Report.md` today', 'Compare ` $HOME `[PATH] with `[PATH]` today'], ['don`t use `c:/Case Study/a b.md` now', 'don`t use `[PATH]` now'],
    ['open /\\[draft\\]sales.xlsx now', 'open [PATH] now'], ['ls /\\[Archive\\]/minutes.md', 'ls [PATH]'], ['open ~/:draft.md', 'open [PATH]'], ['cd ~/📂 now', 'cd [PATH] now'], ['in ~/, or ~/: or (~/) or ~/*', 'in ~/, or ~/: or (~/) or ~/*'],
    ['open ~/\\[draft\\]sales.xlsx now', 'open [PATH] now'], ['open ~/\\(draft\\)\\ sales.xlsx now', 'open [PATH] now'],
    // A name of signs, or one that starts with a blank.
    ["open C:\\! Important\\Budget.xlsx now", "open [PATH] now"], ["open C:\\ Important\\Budget.xlsx now", "open [PATH] now"], ["open C:/! Important", "open [PATH] Important"],
    // Lists.
    ["PATH=/usr/bin:/opt/my+bin next", "PATH=[PATH] next"], ["a) /srv/a, /srv/b and /srv/c.", "a) [PATH], [PATH] and [PATH]"], ["Kim's /srv/a and Lee's notes", "Kim's [PATH] and Lee's notes"],
    // No path.
    ["say \"hi there\" and 'a b' or 5 / 2 = 2.5", "say \"hi there\" and 'a b' or 5 / 2 = 2.5"], ["match \\d+ or abc:\\n here, https: and a: b", "match \\d+ or abc:\\n here, https: and a: b"], ["c:\\ and d: \\ stay", "c:\\ and d: \\ stay"],
  ];
  expect(cases.map(([text]) => maskText(text, []))).toEqual(cases.map(([, masked]) => masked));
  // A sample hides exactly the same, also where the text has a terminal sequence.
  for (const start of ["", "\x1b[1m\x1b[0m"]) expect(cases.map(([text]) => sampleText(`${start}${text}`, [], [], 1000))).toEqual(cases.map(([, masked]) => oneLine(masked)));
  // A sample is one line, but a path does not reach over a line break of the record.
  expect(sampleText("open c:\\a b\\c first\nthen .\\d \"e\nf\"", [], [], 160)).toBe('open [PATH] first then .\\d "e f"');
  for (const end of ["\n", "\r\n"]) expect(sampleText(`Read /docs/brief.md\\${end}Next steps`, [], [], 160)).toBe("Read [PATH] Next steps");
  // A page break ends a path too. It is not shown, as a terminal drops it.
  for (const page of ["\f", "\v", "\x85", "\f가 "]) expect(sampleText(`open C:\\docs\\report.txt first ${page}then copy .\\notes.md now`, [], [], 160)).toBe(`open [PATH] first ${page.slice(1)}then copy .\\notes.md now`);
  for (const page of ["\f", "\v", "\x85"]) expect(sampleText(`open C:\\Case Study\\notes.md${page}Next steps Page1${page}c:\\Case Study\\report.docx now`, [], [], 160)).toBe("open [PATH]Next steps Page1[PATH] now");
  // So a name, an address or a pattern can match across it, also with a line break next to it. A path does not.
  for (const page of ["\f", "\v", "\x85"]) expect(sampleText(`Harbor${page}Plan by Mr${page}Son, kim@exam${page}ple.org, c:\\a${page}b`, ["MrSon"], ["HarborPlan"], 160)).toBe("[PII] by [PERSON], [EMAIL], [PATH]b");
  for (const page of ["\f", "\v", "\x85"]) for (const end of ["\n", "\r\n", "\x1b[0m\n"]) expect(sampleText(`Harbor${page}Plan${end}Review by Mr${page}Kim${end}Son.`, ["MrKim Son"], ["HarborPlan Review"], 160)).toBe("[PII] by [PERSON].");
  for (const blanks of [" ", "  ", " \t", " \x1b[0m\r", " \x85", " \f"]) expect(sampleText(`Read /docs/brief.md\\${blanks}\nNext steps`, [], [], 160)).toBe("Read [PATH] Next steps");
  expect(sampleText("open \x1b[1mc:\\a b\\c\x1b[0m first\r\nthen .\\d", [], [], 160)).toBe("open [PATH] first then .\\d");
});

test("a path of plain names is hidden whole wherever it stands, and the text around it stays (#503 AC1, AC2)", () => {
  const names = ["dir", "자료", "x.y-z_1", "⑴매출"], wrong: string[] = [];
  const quotes = ['""', "''", "``", "“”", "‘’", "«»", "「」", "『』"], prose = [" now", ".", ", 그리고 다음", "를 확인하세요. 다음 단계", "を確認してください。", "입니다. 다음", "→결과"];
  const around: [before: string, after: string, shown?: string][] = [["open ", " now"], ["open ", ", then"], ["open ", "。次に"], ["open ", "→결과"], ["open ", "、次"], ["open ", ",그리고", ""],
    ["PATH=", ";D:\\other\\bin", ""], ["PATH=", ";d:/other/bin", ""], ["cc -I", " now"], ["cl -I", " -Ic:/other now", " -I[PATH] now"],
    ...prose.map((text): [string, string] => ["(", `)${text}`]), ...quotes.flatMap(([open, close]) => prose.map((text): [string, string] => [`자료 ${open}`, `${close}${text}`]))];
  for (const drive of ["C:", "c:"]) for (const [first, second] of [["\\", "\\"], ["/", "/"], ["\\", "/"], ["/", "\\"]] as const) for (const folder of names) for (const file of names) for (const [before, after, shown] of around) {
    const text = `${before}${drive}${first}${folder}${second}${file}${after}`, masked = maskText(text, []);
    if (masked !== `${before}[PATH]${shown ?? after}`) wrong.push(`${text} => ${masked}`);
  }
  expect(wrong).toEqual([]);
});

test("samples from every source are masked as they are shown: in one line, without terminal sequences and after the cut (#503 AC1, #504 AC2)", () => {
  const mine = (text: string, piiPatterns: string[]) => {
    const records: MineRecord[] = (["curated", "capture", "vault"] as const).map((source, i) => ({ source, kind: "decision", at: `2026-10-2${i}T10:00:00.000Z`, text: `${text}\nsummarize the meeting ${i}`, project }));
    const result = mineRecords({ vault: "mine", days: 30, since: "2026-10-01T00:00:00.000Z", projects: [], records, vocab: { actions, objects }, registry: projects, skills: [], minSize: 3, minNovelty: 0, today: "2026-10-31", piiPatterns });
    expect(result.records).toEqual({ curated: 1, capture: 1, vault: 1 });
    const samples = result.candidates.flatMap(candidate => candidate.samples).sort((a, b) => a.at.localeCompare(b.at));
    expect(samples.map(sample => sample.source)).toEqual(["curated", "capture", "vault"]);
    for (const sample of samples) expect(result.report).toContain(`[${sample.source}/decision ${sample.at.slice(0, 10)}] ${sample.text}\n`);
    const shown = samples.map(sample => sample.text.replace(/ summarize the meeting \d$/, ""));
    expect(new Set(shown).size).toBe(1);
    return shown[0]!;
  };
  expect(mine("Mail kim＠example.org from c:\\users\\kim", [])).toBe("Mail [EMAIL] from [PATH]");
  expect(mine("The Harbor\nPlan is short", ["Harbor P[a-z]+"])).toBe("The [PII] is short");
  expect(mine("The Harbor \x1b[1mPlan\x1b[0m is short", ["Harbor P[a-z]+"])).toBe("The [PII] is short");
  expect(mine("Ask Kim\nMinsu today", [])).toBe("Ask [PERSON] today");
  // Windows line breaks as written, and as a terminal prints them.
  for (const pattern of ["Harbor\\r\\nPlan", "Harbor\\nPlan", "Harbor Plan"]) expect(mine("The Harbor\r\nPlan is short", [pattern])).toBe("The [PII] is short");
  // A pattern that needs the line break at the end of a record, which mining trims (#507 AC2).
  const last = (text: string, source: MineRecord["source"]) => mineRecords({ vault: "mine", days: 30, since: "2026-10-01T00:00:00.000Z", projects: [], records: [0, 1, 2].map(i => ({ source, kind: "decision", at: `2026-10-2${i}T10:00:00.000Z`, text: text.replace("#", String(i)), project })), vocab: { actions, objects }, registry: projects, skills: [], minSize: 3, minNovelty: 0, today: "2026-10-31", piiPatterns: ["Harbor Plan\\r\\n"] });
  for (const source of ["curated", "capture", "vault"] as const) {
    expect(last("\r\n summarize the meeting # with Harbor Plan\r\n", source).candidates.flatMap(candidate => candidate.samples.map(sample => sample.text)).sort()).toEqual([0, 1, 2].map(i => `summarize the meeting ${i} with [PII]`));
    expect(last("summarize the meeting # with Harbor Plan", source).candidates[0]!.samples[0]!.text).toContain("with Harbor Plan");
  }
  // A pattern for the trimmed text still matches, next to one that needs the blanks (#506 AC3).
  const ends = (text: string, ...piiPatterns: string[]) => mineRecords({ vault: "mine", days: 30, since: "2026-10-01T00:00:00.000Z", projects: [], records: [0, 1, 2].map(i => ({ source: "curated", kind: "decision", at: `2026-10-2${i}T10:00:00.000Z`, text: text.replace("#", String(i)), project })),
    vocab: { actions, objects }, registry: projects, skills: [], minSize: 3, minNovelty: 0, today: "2026-10-31", piiPatterns }).candidates[0]!.samples[0]!.text;
  for (const pattern of ["Harbor\\nPlan$", "Harbor\\nPlan\\n$"]) expect(ends("summarize the meeting # with Harbor\nPlan\n", pattern)).toMatch(/^summarize the meeting \d with \[PII\]$/);
  // No replacement hides another match from the search, and a label is never searched.
  expect(mine("The Harbor\nPlan is short", ["Harbor P[a-z]+", "Plan"])).toBe("The [PII] is short");
  expect(mine("Open c:\\Users\\\x1b[1mkim\x1b[0m\\report.md today", [])).toBe("Open [PATH] today");
  expect(sampleText("Ask Mr Son today", ["Son"], ["PERSON", "PII"], 160)).toBe("Ask Mr [PERSON] today");
  // A label that does not fit is left out whole.
  expect(sampleText("Ask Mr Son today", ["Son"], [], 10)).toBe("Ask Mr …");
  const long = mine(`${"x".repeat(50)} `.repeat(20), ["x{7}$"]);
  expect(long.endsWith("x [PII]…")).toBe(true);
  for (const text of ["  a \t\n b\u00a0\u3000c \x1b[31md\x1b[0m \r\n", "", " \n", "한글\n\n👍 e"]) expect(oneLine(text)).toBe(terminalText(text).replace(/\s+/g, " ").trim());
});

test("SKILL.md parsing, tokens, Jaccard and candidate scoring match the Python analyze.py functions", () => {
  expect(skillFrontmatter("---\nname: vault-sync\ndescription: Scan work for changes\n  and propose extractions\nx: 1\n---\nbody\n")).toEqual(oracle.fm);
  expect([...tokenize("Vault-sync: scan 회의록 a b_c ZZ")].sort()).toEqual(oracle.tok);
  expect([jaccard(new Set(["a", "b"]), new Set(["b", "c"])), jaccard(new Set(), new Set(["a"]))]).toEqual(oracle.jac);
  // The same hand graph as python-oracle.py: four records, four vocabulary nodes, edges in the same order.
  const at = ["2026-10-01T09:00:00Z", "2026-10-03T09:00:00Z", "2026-10-03T18:00:00Z", "2026-10-08T09:00:00Z"];
  const records = new Map<string, MineRecord>(at.map((value, i) => [`p_${i + 1}`, { source: "capture", kind: "UserPromptSubmit", at: value, text: `r${i}`, project: "x" }]));
  const edges: [string, string][] = [["p_1", "action--summarize"], ["p_1", "object--meeting-notes"], ["p_2", "action--summarize"], ["p_2", "object--meeting-notes"], ["p_3", "action--summarize"], ["p_3", "object--email"], ["p_4", "object--meeting-notes"], ["p_4", "entity--org--acme-corp"]];
  const members = ["p_1", "p_2", "p_3", "p_4", "action--summarize", "object--meeting-notes", "object--email", "entity--org--acme-corp"];
  const neighbors = new Map(members.map(id => [id, new Set<string>()]));
  for (const [a, b] of edges) { neighbors.get(a)!.add(b); neighbors.get(b)!.add(a); }
  const graph: ScoreGraph = { neighbors, records };
  const existing = [{ name: "meeting-notes", bag: tokenize("meeting-notes Turn a transcript into meeting notes") }, { name: "summarize", bag: tokenize("summarize summarize text") }];
  const candidate = communityToCandidate(0, members, graph, existing)!;
  const { label, gloss, size, day_span, unique_days, cohesion, novelty, rank, triggers, trigger_nodes, similar_skills } = candidate;
  expect({ label, gloss, size, day_span, unique_days, cohesion, novelty, rank, triggers, trigger_nodes, similar_skills }).toEqual(oracle.cand);
  expect(communityToCandidate(1, ["p_1", "p_2", "action--summarize"], graph, existing)).toBeNull();
});

// ── end-to-end over a synthetic amem home and vault ───────────────────

const project = "github.com/synthetic/skill-lab";
const other = "github.com/synthetic/other-lab";
const NOW = new Date("2026-10-31T12:00:00Z");
function tree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const file = join(d, entry.name);
      if (entry.isDirectory()) { out.set(file + "/", ""); walk(file); }
      else out.set(file, createHash("sha256").update(readFileSync(file)).digest("hex") + ":" + statSync(file).mtimeMs);
    }
  };
  walk(dir);
  return out;
}
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-mine-"))); roots.push(root);
  const memoryDir = join(root, "memory"), home = join(root, "state"), vault = join(root, "vault");
  mkdirSync(join(vault, "notes"), { recursive: true });
  const registry = join(root, "registry.yaml");
  writeFileSync(registry, "projects:\n  - id: alpha\n    people: [Kim Minsu]\n    orgs: [Acme Corp]\n");
  const note = (stem: string, fm: string, body: string) => writeFileSync(join(vault, "notes", `${stem}.md`), `---\n${fm}\n---\n${body}\n`);
  note("weekly-summary", "type: decision\ndomain: research\ndescription: Summarize meeting notes every Friday\ncreated: 2026-10-20", "# Weekly summary\n\nWe summarize the meeting notes and email them to Kim Minsu.");
  note("draft-replies", "type: insight\ndomain: research\ndescription: Draft email replies from the inbox\ndate: 2026-10-25", "# Draft replies\n\nWrite a draft for each inbox email.");
  note("kim", "type: person\ndomain: people\ndescription: Summarize meeting notes person card", "# Kim\n\nmeeting summary person note");
  note("hub", "type: moc\ndomain: research\ndescription: Summarize meeting notes hub", "# Hub\n");
  note("old", "type: decision\ndomain: research\ndescription: Summarize meeting notes long ago\ncreated: 2025-01-01", "# Old\n");
  note("undated", "type: insight\ndomain: research\ndescription: Organize the inbox", "# Undated\n\nTidy the inbox weekly.");
  utimesSync(join(vault, "notes", "undated.md"), new Date("2026-10-28T00:00:00Z"), new Date("2026-10-28T00:00:00Z"));
  addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp", registry });
  const config = JSON.parse(readFileSync(join(home, "vmem.config.json"), "utf8"));
  config.piiPatterns = ["confidential-codename"];
  writeFileSync(join(home, "vmem.config.json"), JSON.stringify(config, null, 2) + "\n");

  const base = { op: "note" as const, scope: "project" as const, tier: "long" as const, peer: "person", about: [], source: "person" as const };
  let clock = Date.parse("2026-10-21T09:00:00Z");
  // A fixed three days per note (the dates the expectations below were calibrated on), however often the store reads its clock.
  const store = new MemoryStore({ memoryDir, deferPromotions: true, now: () => clock });
  const curated = (entry: Parameters<MemoryStore["note"]>[0]) => { clock += 3 * 86400000; store.note(entry); };
  curated({ ...base, project, kind: "decision", title: "Summarize meeting notes", text: "Summarize the meeting notes into an email digest." });
  curated({ ...base, project, kind: "finding", title: "Policy screened", text: "The confidential-codename summary must stay private." });
  curated({ ...base, project, kind: "fact" as never, title: "Not mined", text: "A fact about meeting notes summary." });
  curated({ ...base, project: other, kind: "fail", title: "Inbox draft", text: "Drafting inbox replies by hand failed; write a template." });
  store.close();
  await migrate({ memoryDir, mode: "apply", generation: "c".repeat(32), authorizedPerson: true, tty: true });
  const capture = new CaptureStore({ memoryDir, project, now: () => NOW.getTime() });
  let day = 22;
  const add = (event: string, excerpt: string, tool?: string) => capture.append({ project, agent: "claude", event, excerpt, at: `2026-10-${day++}T10:00:00.000Z`, ...(tool ? { tool } : {}) } as never);
  add("UserPromptSubmit", "요약해줘 회의록 for /Users/someone/work/notes.md and mail kim@example.org");
  add("UserPromptSubmit", "Please summarize the meeting notes and email the summary");
  add("UserPromptSubmit", "Please summarize the meeting notes for confidential-codename and email the summary");
  add("observation", "Summary of meeting notes was emailed");
  add("summary", "Session summarized meeting notes for Kim Minsu");
  add("PostToolUse", "summarize meeting notes tool event", "Bash");
  add("UserPromptSubmit", "Please summarize the meeting notes and email the summary");
  capture.close();
  const env = { AMEM_HOME: memoryDir, VMEM_HOME: home, CLAUDECODE: "1" };
  return { root, memoryDir, home, vault, env };
}

test("skills mine reads curated, capture and vault records, masks them and writes nothing anywhere", async () => {
  const f = await fixture();
  const before = [tree(f.memoryDir), tree(f.vault), tree(f.home)];
  const result = await mineSkills(f.home, { vault: "mine", env: f.env, vocab: join(FIXTURES, "vocab"), skills: [join(FIXTURES, "skills")], now: NOW, minSize: 3, minNovelty: 0.3 });
  const after = [tree(f.memoryDir), tree(f.vault), tree(f.home)];
  // A read-only SQLite open may create an empty -wal and a -shm WAL index (allocated at its mapped size, no row
  // content) next to a database it reads. Every other file, including each .db, must be byte-identical.
  const sidecar = (file: string) => /\.db-(wal|shm)$/.test(file);
  const content = (m: Map<string, string>) => new Map([...m].filter(([file]) => !sidecar(file)).map(([file, value]) => [file, value.split(":")[0]]));
  for (let i = 0; i < 3; i++) expect(content(after[i]!)).toEqual(content(before[i]!));
  for (const [file, value] of after[0]!) if (sidecar(file) && !before[0]!.has(file)) {
    expect(after[0]!.has(file.replace(/-(wal|shm)$/, ""))).toBe(true);
    if (file.endsWith("-wal")) expect(value.split(":")[0]).toBe(createHash("sha256").update("").digest("hex"));
    else expect(statSync(file).size % 32768).toBe(0);
  }
  expect([...after[1]!.keys()]).toEqual([...before[1]!.keys()]);
  expect([...after[2]!.keys()]).toEqual([...before[2]!.keys()]);

  expect(result.projects).toEqual([other, project].sort());
  // curated: decision + fail pass, one finding screened by piiPatterns, a fact skipped; capture: 5 mined events, a tool event skipped, 1 duplicate;
  // vault: 3 notes in the window (person, moc and an old note excluded; the undated one uses its mtime).
  expect(result.records).toEqual({ curated: 2, capture: 5, vault: 3 });
  expect(result.dropped).toEqual({ synthetic: 0, overCap: 0, secret: 0, policy: 1, oversized: 0, duplicate: 1, unreadable: 0, truncatedCapture: 0, malformedRecord: 0, recordOutsideWindow: 0, recordOutsideCapped: 0, recordOutsideUnavailable: 0 });
  expect(result.graph).toEqual({ nodes: 17, edges: 28, communities: 3, partitioner: "leiden" });
  expect(result.candidates.map(({ cid, label, gloss, size, day_span, unique_days, cohesion, novelty, rank, triggers, similar_skills, sources }) =>
    ({ cid, label, gloss, size, day_span, unique_days, cohesion, novelty, rank, triggers, similar_skills, sources }))).toEqual([
    { cid: 0, label: "summarize-meeting-notes", gloss: "summarize + meeting-notes + email", size: 5, day_span: 3, unique_days: 4, cohesion: 0.5, novelty: 0.8, rank: 1.238,
      triggers: ["summarize", "meeting-notes", "email"], similar_skills: [{ name: "summarize", similarity: 0.2 }, { name: "meeting-notes", similarity: 0.111 }], sources: { curated: 1, capture: 4, vault: 0 } },
    { cid: 1, label: "create-inbox", gloss: "inbox + create + organize", size: 3, day_span: 8, unique_days: 3, cohesion: 0.4, novelty: 1, rank: 0.238,
      triggers: ["inbox", "create", "organize"], similar_skills: [], sources: { curated: 1, capture: 0, vault: 2 } },
  ]);
  // Leiden splits the two records that mention a registry person into their own cluster (below three records).
  expect(result.rejected).toEqual({ below3: 1, detailed: [] });
  expect(result.candidates[0]!.samples.map(s => s.text)).toContain("요약해줘 회의록 for [PATH] and mail [EMAIL]");
  const json = JSON.stringify(result);
  for (const secret of ["kim@example.org", "/Users/someone", "Kim Minsu", "confidential-codename"]) expect(json).not.toContain(secret);
  expect(result.candidates[0]!.samples.map(s => s.text)).toContain("Please summarize the meeting notes for [PII] and email the summary");
  expect(json).toContain("[EMAIL]");
  expect(json).toContain("[PATH]");
  // Both records naming a registry person fall in the cluster below three records, so no sample carries [PERSON] here;
  // the name is still absent above, and maskText's [PERSON] rule is pinned in the materialize parity test.
  expect(result.report).toContain("## Candidates");
  expect(result.report).toContain("- sources: curated 1, capture 4, vault 0");
  expect(result.report).toContain("## Surprising connections");

  // Exact scores are stable for the same inputs.
  const again = await mineSkills(f.home, { vault: "mine", env: f.env, vocab: join(FIXTURES, "vocab"), skills: [join(FIXTURES, "skills")], now: NOW });
  expect(again).toEqual(result);
});

test("a blank line after the frontmatter changes neither a match, a duplicate nor the size of a note (#506 AC3)", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vmem-mine-"))), home = join(root, "state"), vault = join(root, "vault"); roots.push(root);
  mkdirSync(join(vault, "notes"), { recursive: true });
  addVault(home, { id: "mine", path: vault, kind: "personal", write: "mcp" });
  const blank = join(vault, "notes", "blank.md"); writeFileSync(blank, "---\ntitle: Note\ntype: decision\ndescription: Harbor Plan\ncreated: 2026-10-20\n---\n\n\n");
  const [only] = vaultRecords(home, "mine", "2026-10-01T00:00:00.000Z").records; rmSync(blank);
  expect([only!.text, /Harbor Plan\n+$/.test(only!.raw!), sampleText(only!.text, [], ["Harbor Plan\\n+$"], 160, only!.raw)]).toEqual(["Note\nHarbor Plan", true, "Note [PII]"]);
  const bodies = ["Plan to summarize the meeting 0", "\nPlan to summarize the meeting 0\n", "\nPlan to summarize the meeting 1", "\nPlan to summarize the meeting 2"];
  bodies.forEach((body, i) => writeFileSync(join(vault, "notes", `n${i}.md`), `---\ntitle: Note\ntype: decision\ndescription: Harbor\ncreated: 2026-10-2${i}\n---\n${body}\n`));
  const { records } = vaultRecords(home, "mine", "2026-10-01T00:00:00.000Z");
  expect(records.map(record => record.text).sort()).toEqual([0, 0, 1, 2].map(i => `Note\nHarbor\nPlan to summarize the meeting ${i}`));
  const result = mineRecords({ vault: "mine", days: 30, since: "2026-10-01T00:00:00.000Z", projects: [], records, vocab: { actions, objects }, registry: projects, skills: [], minSize: 3, minNovelty: 0, today: "2026-10-31", piiPatterns: ["Harbor\\nPlan"] });
  expect(result.dropped.duplicate).toBe(1);
  expect(result.candidates.flatMap(candidate => candidate.samples.map(sample => sample.text)).sort()).toEqual([0, 1, 2].map(i => `Note [PII] to summarize the meeting ${i}`));
});

test("project filter, thresholds, secrets and bounds", async () => {
  const f = await fixture();
  const one = await mineSkills(f.home, { vault: "mine", env: f.env, project: other, vocab: join(FIXTURES, "vocab"), now: NOW });
  expect(one.projects).toEqual([other]);
  expect(one.records.capture).toBe(0);
  await expect(mineSkills(f.home, { vault: "mine", env: f.env, project: "github.com/synthetic/none", now: NOW })).rejects.toThrow("no active project shard");
  await expect(mineSkills(f.home, { vault: "mine", env: f.env, project: other, allProjects: true })).rejects.toThrow("either");
  await expect(mineSkills(f.home, { vault: "mine", env: f.env, days: 0 })).rejects.toThrow("--days");
  const strict = await mineSkills(f.home, { vault: "mine", env: f.env, vocab: join(FIXTURES, "vocab"), skills: [join(FIXTURES, "skills")], now: NOW, minNovelty: 0.9, minSize: 4 });
  expect(strict.candidates).toEqual([]);
  expect(strict.rejected.detailed.map(r => [r.label, r.reason])).toEqual([["summarize-meeting-notes", "novelty<min"], ["create-inbox", "size<min"]]);
  expect(strict.report).toContain("- create-inbox (size=3, novelty=1, reason=size<min)");

  const record = (text: string, at = "2026-10-30T00:00:00Z"): MineRecord => ({ source: "capture", kind: "UserPromptSubmit", at, text, project: "x" });
  const pure = (records: MineRecord[]) => mineRecords({ vault: "v", days: 30, since: "", projects: [], records, vocab: { actions, objects }, registry: [], skills: [], minSize: 3, minNovelty: 0.3, today: "2026-10-31" });
  const secret = pure([record("summarize meeting ghp_" + "a".repeat(36)), record("summarize meeting a"), record("summarize meeting b"), record("summarize meeting c")]);
  expect(secret.dropped.secret).toBe(1);
  expect(JSON.stringify(secret)).not.toContain("ghp_");
  expect(pure([record("x".repeat(64 * 1024 + 1))]).dropped.oversized).toBe(1);
  const over = pure(Array.from({ length: 20001 }, (_, i) => record(`r${i}`, `2026-10-30T00:00:00.${String(i).padStart(5, "0")}Z`)));
  expect(over.dropped.overCap).toBe(1);
  expect(over.records.capture).toBe(20000);
});

test("isSyntheticPrompt matches only capture UserPromptSubmit envelopes", () => {
  const prompt = (text: string, kind = "UserPromptSubmit", source: MineRecord["source"] = "capture") => ({ source, kind, text });
  for (const text of ["<task-notification>done", "<task-notification id=\"1\">", "<channel source=\"plugin:x\">hi", "<agent-message from=\"a\">", "  \n\t<channel source=\"x\">"]) expect(isSyntheticPrompt(prompt(text))).toBe(true);
  for (const text of ["please read <channel source=\"x\">", "<task-notifications>", "<channel>", "summarize meeting"]) expect(isSyntheticPrompt(prompt(text))).toBe(false);
  expect(isSyntheticPrompt(prompt("<task-notification>x", "observation"))).toBe(false);
  expect(isSyntheticPrompt(prompt("<task-notification>x", "summary"))).toBe(false);
  expect(isSyntheticPrompt(prompt("<task-notification>x", "UserPromptSubmit", "curated"))).toBe(false);
  expect(isSyntheticPrompt(prompt("<task-notification>x", "UserPromptSubmit", "vault"))).toBe(false);
});

test("mineRecords drops synthetic prompts and keeps the newest records over a bound", () => {
  const record = (text: string, at: string, kind = "UserPromptSubmit"): MineRecord => ({ source: "capture", kind, at, text, project: "x" });
  const run = (records: MineRecord[], limits?: { records?: number; bytes?: number }) => mineRecords({ vault: "v", days: 30, since: "", projects: [], records, vocab: { actions, objects }, registry: [], skills: [], minSize: 3, minNovelty: 0.3, today: "2026-10-31", limits });
  const human = ["summarize meeting a", "summarize meeting b", "summarize meeting c"].map((t, i) => record(t, `2026-10-0${i + 1}T00:00:00Z`));
  const base = run(human);
  const noisy = run([...human, record("<task-notification>summarize meeting", "2026-10-05T00:00:00Z"), record(" <channel source=\"p\">summarize meeting", "2026-10-06T00:00:00Z"), record("<agent-message from=\"a\">summarize meeting", "2026-10-07T00:00:00Z"), record("<task-notification>summarize meeting", "2026-10-08T00:00:00Z", "observation")]);
  expect(noisy.dropped.synthetic).toBe(3);
  expect(noisy.report).toContain("- dropped: synthetic 3, secret 0,");
  expect(JSON.stringify(noisy.candidates)).not.toContain("<channel");
  expect(JSON.stringify(noisy.candidates)).not.toContain("<agent-message");
  expect(noisy.records.capture).toBe(4);
  // Under both bounds: same result, no over-cap line.
  expect(base.dropped.overCap).toBe(0);
  expect(base.report).not.toContain("over cap");
  expect(run(human, { records: 3, bytes: 1 << 20 })).toEqual(base);
  const many = [...human, record("summarize meeting d", "2026-10-04T00:00:00Z"), record("summarize meeting e", "2026-10-05T00:00:00Z")];
  const byCount = run(many, { records: 3 });
  expect(byCount.dropped.overCap).toBe(2);
  expect(byCount.records.capture).toBe(3);
  expect(byCount.report).toContain("- over cap: kept the newest 3 records, left out 2 older ones over the record or byte bound; narrow --days or --project to mine them");
  expect(byCount.candidates.flatMap(c => c.samples).join("\n")).not.toContain("meeting a");
  const byBytes = run(many, { bytes: Buffer.byteLength("summarize meeting e") * 2 });
  expect(byBytes.dropped.overCap).toBe(3);
  expect(byBytes.records.capture).toBe(2);
  expect(byBytes.report).toContain("kept the newest 2 records, left out 3 older ones");
});

test("CLI and MCP expose the same read-only command", async () => {
  const f = await fixture();
  const before = tree(f.vault);
  const cli = await runAsync(["skills", "mine", "mine", "--vocab", join(FIXTURES, "vocab"), "--skills", join(FIXTURES, "skills"), "--days", "3650", "--json"], f.env);
  expect(cli.code).toBe(0);
  const parsed = JSON.parse(cli.text);
  expect(parsed.records.curated + parsed.records.capture + parsed.records.vault).toBeGreaterThan(0);
  const markdown = await runAsync(["skills", "mine", "mine", "--vocab", join(FIXTURES, "vocab"), "--days", "3650"], f.env);
  expect(markdown.text).toContain("vmem skills mine");
  expect(markdown.text).not.toContain("# Skill Candidates");
  await expect(runAsync(["skills", "mine", "mine", "--bogus"], f.env)).rejects.toThrow("unknown option");
  await expect(runAsync(["skills", "list"], f.env)).rejects.toThrow("skills mine");
  expect(VMEM_TOOL_NAMES).toContain("vmem_skills_mine");
  const server = createVaultMcp(f.home, f.env);
  const tool = server.tools.find(t => t.name === "vmem_skills_mine")!;
  expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  const viaMcp = await server.handlers.vmem_skills_mine!({ vault: "mine", vocab: join(FIXTURES, "vocab"), days: 3650 }) as { records: unknown; report: string };
  expect(viaMcp.records).toEqual(parsed.records);
  expect(tree(f.vault)).toEqual(before);
});

test("vmem_skills_mine refuses a vault re-registered after server startup", async () => {
  const f = await fixture(), other = await fixture();
  const server = createVaultMcp(f.home, f.env);
  const config = JSON.parse(readFileSync(join(f.home, "vmem.config.json"), "utf8"));
  config.vaults[0].path = other.vault;
  writeFileSync(join(f.home, "vmem.config.json"), JSON.stringify(config));
  const before = tree(other.vault);
  const result = await server.handlers.vmem_skills_mine!({ vault: "mine", days: 3650 }) as { refused?: boolean; issues?: { message: string }[] };
  expect(result.refused).toBe(true);
  expect(result.issues![0]!.message).toContain("binding changed");
  expect(tree(other.vault)).toEqual(before);
});

test("an absent amem home yields vault records only and creates no amem home", async () => {
  const f = await fixture();
  const missing = join(f.root, "no-memory");
  const result = await mineSkills(f.home, { vault: "mine", env: { ...f.env, AMEM_HOME: missing }, vocab: join(FIXTURES, "vocab"), now: NOW });
  expect(result.projects).toEqual([]);
  expect(result.records).toEqual({ curated: 0, capture: 0, vault: 3 });
  expect(() => statSync(missing)).toThrow();
});


test("Recap and Compact keep their event kinds, pass existing screens and leave Title/tool/malformed Record rows out", async () => {
  const f = await fixture();
  const capture = new CaptureStore({ memoryDir: f.memoryDir, project, screen: () => false, now: () => NOW.getTime() });
  const rows = [
    ["Recap", "Summarize meeting notes and email first recap"],
    ["Compact", "Summarize meeting notes and email compact for kim@example.org at /Users/synthetic/notes with confidential-codename"],
    ["Recap", "Summarize meeting notes and email second recap"],
    ["Recap", "Summarize meeting ghp_" + "a".repeat(36)],
    ["Title", "Summarize meeting notes excluded title"],
    ["Record", "Summarize meeting notes excluded record"],
    ["PostToolUse", "Summarize meeting notes excluded tool"],
  ];
  for (const [event, excerpt] of rows) capture.append({ project, agent: "claude", event: event!, excerpt: excerpt!, at: "2026-10-30T10:00:00.000Z" } as never);
  capture.append({ project, agent: "claude", event: "Compact", excerpt: "Summarize meeting notes excluded old compact", at: "2025-01-01T00:00:00.000Z" } as never);
  capture.close();
  const before = [tree(f.memoryDir), tree(f.vault), tree(f.home)];
  const input = await readAmemForMining({ env: f.env, project, since: "2026-10-01T00:00:00.000Z", piiPatterns: ["confidential-codename"] });
  const summaries = input.records.filter(row => row.kind === "Recap" || row.kind === "Compact");
  expect(summaries.map(row => row.kind)).toEqual(["Recap", "Compact", "Recap", "Recap"]);
  expect(input.records.some(row => ["Title", "Record", "PostToolUse"].includes(row.kind))).toBe(false);
  expect(JSON.stringify(input.records)).not.toContain("excluded old compact");
  const result = mineRecords({ vault: "mine", days: 30, since: "2026-10-01", projects: [project], records: summaries, vocab: { actions: [actions[0]!], objects: [] }, registry: [], skills: [], minSize: 3, minNovelty: 0.3, piiPatterns: ["confidential-codename"], today: "2026-10-31" });
  expect(result.records.capture).toBe(3);
  expect(result.dropped.secret).toBe(1);
  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0]!.samples.map(row => row.kind).sort()).toEqual(["Compact", "Recap", "Recap"]);
  const output = JSON.stringify(result);
  for (const text of ["ghp_", "kim@example.org", "/Users/synthetic", "confidential-codename"]) expect(output).not.toContain(text);
  for (const text of ["[EMAIL]", "[PATH]", "[PII]"]) expect(output).toContain(text);
  const after = [tree(f.memoryDir), tree(f.vault), tree(f.home)];
  for (let i = 0; i < before.length; i++) {
    const content = (value: Map<string, string>) => new Map([...value].filter(([file]) => !/\.db-(wal|shm)$/.test(file)));
    expect(content(after[i]!)).toEqual(content(before[i]!));
  }
});


test("Record rows crowded below a truncated read window are counted without reading them", async () => {
  const f = await fixture();
  const capture = new CaptureStore({ memoryDir: f.memoryDir, project, now: () => NOW.getTime() });
  for (const [event, at] of [["Record", "2026-09-20T00:00:00.000Z"], ["Record", "2026-10-29T00:00:00.000Z"], ["Record", "2026-10-29T01:00:00.000Z"], ["PostToolUse", "2026-10-30T00:00:00.000Z"], ["PostToolUse", "2026-10-30T01:00:00.000Z"]]) {
    capture.append({ project, agent: "claude", event: event!, excerpt: event === "Record" ? `amem: fix | src/a.ts | meeting notes fail -> retry ${at}` : "tool output " + at, at: at! } as never);
  }
  capture.close();
  // The September Record is before `since`, so only the two October Records count.
  const input = await readAmemForMining({ env: f.env, project, since: "2026-10-01T00:00:00.000Z", maxCaptureRows: 2 });
  expect([input.truncatedCapture, input.recordOutsideWindow, input.recordOutsideCapped, input.recordOutsideUnavailable]).toEqual([1, 2, 0, 0]);
  expect(input.records.filter(row => row.source === "capture")).toEqual([]);
  const capped = await readAmemForMining({ env: f.env, project, since: "2026-09-01T00:00:00.000Z", maxCaptureRows: 2 });
  expect([capped.recordOutsideWindow, capped.recordOutsideCapped]).toEqual([2, 1]);
  const report = mineRecords({ vault: "mine", days: 30, since: "2026-10-01", projects: input.projects, records: [], vocab: { actions, objects }, registry: [], skills: [], minSize: 3, minNovelty: 0.3, today: "2026-10-31", dropped: { truncatedCapture: 1, recordOutsideWindow: 2, recordOutsideCapped: 1, recordOutsideUnavailable: 1 } });
  expect(report.report).toContain("- Record rows outside the read window: at least 2; 1 truncated shard could not be counted (no Record index yet, or no bounded index plan; an off-hook `amem search` in the project builds a missing index)");
  expect(mineRecords({ vault: "mine", days: 30, since: "2026-10-01", projects: input.projects, records: [], vocab: { actions, objects }, registry: [], skills: [], minSize: 3, minNovelty: 0.3, today: "2026-10-31", dropped: { truncatedCapture: 2, recordOutsideUnavailable: 2 } }).report).toContain("- Record rows outside the read window: 0; 2 truncated shards could not be counted (");
  const complete = await readAmemForMining({ env: f.env, project, since: "2026-10-01T00:00:00.000Z", maxCaptureRows: 20 });
  expect([complete.truncatedCapture, complete.recordOutsideWindow]).toEqual([0, 0]);
  expect(complete.records.filter(row => row.kind === "fix")).toHaveLength(2);
});

test("tool rows can crowd summaries outside a bounded read window and the report counts truncated shards", async () => {
  const f = await fixture();
  const capture = new CaptureStore({ memoryDir: f.memoryDir, project, now: () => NOW.getTime() });
  for (const [event, at] of [["Recap", "2026-10-29T00:00:00.000Z"], ["Compact", "2026-10-29T01:00:00.000Z"], ["PostToolUse", "2026-10-30T00:00:00.000Z"], ["PostToolUse", "2026-10-30T01:00:00.000Z"]]) {
    capture.append({ project, agent: "claude", event: event!, excerpt: "Summarize meeting notes " + at, at: at! } as never);
  }
  capture.close();
  const input = await readAmemForMining({ env: f.env, project, since: "2026-10-01T00:00:00.000Z", maxCaptureRows: 2 });
  expect(input.truncatedCapture).toBe(1);
  expect(input.records.filter(row => row.source === "capture")).toEqual([]);
  const report = mineRecords({ vault: "mine", days: 30, since: "2026-10-01", projects: input.projects, records: [], vocab: { actions, objects }, registry: [], skills: [], minSize: 3, minNovelty: 0.3, today: "2026-10-31", dropped: { truncatedCapture: input.truncatedCapture } });
  expect(report.dropped.truncatedCapture).toBe(1);
  expect(report.report).toContain("truncated capture machine shards: 1");
  expect(report.report).toContain("rows of any event beyond maxReadRows were not read");
  expect(report.report).not.toContain("unavailable");
  const complete = await readAmemForMining({ env: f.env, project, since: "2026-10-01T00:00:00.000Z", maxCaptureRows: 20 });
  expect(complete.truncatedCapture).toBe(0);
  expect(complete.records.filter(row => ["Recap", "Compact"].includes(row.kind)).map(row => row.kind)).toEqual(["Recap", "Compact"]);
});

test("Record capture is parsed into kinds and anchor context, with malformed rows counted and never raw-mined", async () => {
  const f = await fixture();
  const capture = new CaptureStore({ memoryDir: f.memoryDir, project, screen: () => false, now: () => NOW.getTime() });
  const valid = [
    "amem: decision | - | Choose retry with a bounded budget.",
    "amem: fix | src/retry.ts#run | Timeout -> bounded backoff.",
    "amem: fail | src/retry.ts | Busy loop -> wait for a new condition.",
    "amem: contract | - | The retry budget stays fixed.",
    "amem: finding | src/retry.ts | Keep kim@example.org and /Users/synthetic/notes with confidential-codename masked.",
    "amem: finding | src/retry.ts | Secret ghp_" + "a".repeat(36),
    "amem: finding | src/ghp_" + "b".repeat(36) + ".ts | Synthetic anchor must be screened.",
  ];
  const malformed = [
    "retry raw-unparsed-marker must never be mined",
    "amem: unknown | src/retry.ts | raw-unparsed-marker",
    "amem: finding | /Users/synthetic/retry.ts | raw-unparsed-marker",
    valid[0]! + "\namem: unknown | src/retry.ts | raw-unparsed-marker",
    "",
    "```\n" + valid[0]! + "\n```",
    "> " + valid[0]!,
  ];
  for (const excerpt of [...valid, ...malformed]) capture.append({ project, agent: "claude", event: "Record", excerpt, at: "2026-10-30T10:00:00.000Z" } as never);
  for (const event of ["Recap", "Compact", "Title", "PostToolUse"]) capture.append({ project, agent: "claude", event, excerpt: "retry " + event, at: "2026-10-30T11:00:00.000Z" } as never);
  capture.close();
  const before = [tree(f.memoryDir), tree(f.vault), tree(f.home)];
  const input = await readAmemForMining({ env: f.env, project, since: "2026-10-30T00:00:00.000Z" });
  expect(input.malformedRecord).toBe(malformed.length);
  expect(input.records.map(row => row.kind)).toEqual(["decision", "fix", "fail", "contract", "finding", "finding", "finding", "Recap", "Compact"]);
  const fix = input.records.find(row => row.kind === "fix")!;
  expect(fix.text).toBe("Timeout -> bounded backoff.\nsrc/retry.ts#run");
  const vocab = { actions: [{ canon: "retry", surface: ["retry"] }], objects: [] };
  expect([...findMatches(fix.text, buildSurfaceIndex(vocab.actions, vocab.objects, []))]).toEqual(["action--retry"]);
  const result = mineRecords({ vault: "mine", days: 30, since: "2026-10-30", projects: [project], records: input.records, vocab, registry: [], skills: [], minSize: 3, minNovelty: .3, piiPatterns: ["confidential-codename"], today: "2026-10-31", dropped: { malformedRecord: input.malformedRecord } });
  expect(result.records.capture).toBe(7);
  expect(result.dropped).toMatchObject({ secret: 2, malformedRecord: malformed.length });
  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0]!.samples.some(row => row.kind === "fix")).toBe(true);
  const output = JSON.stringify(result);
  for (const text of ["raw-unparsed-marker", "ghp_", "kim@example.org", "/Users/synthetic", "confidential-codename"]) expect(output).not.toContain(text);
  for (const text of ["[EMAIL]", "[PATH]", "[PII]"]) expect(output).toContain(text);
  expect(result.report).toContain("malformed Record 7");
  const integrated = await mineSkills(f.home, { vault: "mine", env: f.env, vocab: join(FIXTURES, "vocab"), now: NOW });
  expect(integrated.dropped.malformedRecord).toBe(malformed.length);
  expect(JSON.stringify(integrated)).not.toContain("raw-unparsed-marker");
  const after = [tree(f.memoryDir), tree(f.vault), tree(f.home)];
  for (let i = 0; i < before.length; i++) {
    const content = (value: Map<string, string>) => new Map([...value].filter(([file]) => !/\.db-(wal|shm)$/.test(file)));
    expect(content(after[i]!)).toEqual(content(before[i]!));
  }
});

test("the memory home's own patterns and deny paths withhold curated entries and captured rows (#498 AC1, AC3)", async () => {
  const f = await fixture(), file = join(f.memoryDir, "amem.config.json"), read = () => readAmemForMining({ env: f.env, since: "2026-10-01T00:00:00.000Z" });
  const capture = new CaptureStore({ memoryDir: f.memoryDir, project, now: () => NOW.getTime() });
  for (const [event, excerpt] of [["Recap", "Summarize the synthetic Harbor Plan for kim@example.org"], ["Record", "amem: decision | src/a.ts | Keep the short lantern list"], ["Recap", "Check Client Files/./sealed/a.md today"], ["Recap", "Check Client Files/./sealed/b.md for kim@example.org"], ["Recap", "Look at Client Files/sealed/../open/c.md"], ["Recap", "Look at Client Files/sealed/../open/d.md for kim@example.org"]])
    capture.append({ project, agent: "claude", event: event!, excerpt: excerpt!, at: "2026-10-30T10:00:00.000Z", ...(event === "Record" ? { paths: ["src/lantern-index.ts"] } : {}) } as never);
  capture.close();
  const all = await read();
  expect(all.records.filter(row => /lantern list/.test(row.text)).map(row => row.kind)).toEqual(["decision"]);
  const count = async (config: object, gone: RegExp) => {
    writeFileSync(file, JSON.stringify(config));
    const left = await read(), dropped = all.records.filter(row => gone.test(row.text));
    expect(left.records).toEqual(all.records.filter(row => !gone.test(row.text)));
    expect(left.screened).toBe(all.screened + dropped.length);
    return new Set(dropped.map(row => row.source));
  };
  expect(await count({ piiPatterns: ["EMAIL DIGEST"] }, /email digest/i)).toEqual(new Set(["curated"]));
  expect(await count({ piiPatterns: ["harbor plan"] }, /harbor plan/i)).toEqual(new Set(["capture"]));
  // agent-mem normalizes paths with spaces too, whether or not its built-in rules know something else in the row.
  expect(await count({ denyPaths: ["Client Files/sealed"] }, /sealed\/[ab]/)).toEqual(new Set(["capture"]));
  // Every stored value counts, also those that are not mined as text.
  const recaps = all.records.filter(row => row.kind === "Recap").length;
  writeFileSync(file, JSON.stringify({ piiPatterns: ["recap"] }));
  const without = await read();
  expect(without.records.filter(row => row.kind === "Recap")).toEqual([]);
  expect(without.screened).toBeGreaterThanOrEqual(all.screened + recaps);
  writeFileSync(file, JSON.stringify({ piiPatterns: ["claude"] }));
  expect((await read()).records.filter(row => row.source === "capture")).toEqual([]);
  // A row without any text left to mine still counts once.
  const blank = new CaptureStore({ memoryDir: f.memoryDir, project, now: () => NOW.getTime() });
  blank.append({ project, agent: "blank-agent", event: "UserPromptSubmit", excerpt: "", at: "2026-10-30T10:00:00.000Z" } as never); blank.close();
  writeFileSync(file, JSON.stringify({ piiPatterns: ["blank-agent"] }));
  expect((await read()).screened).toBe(all.screened + 1);
  // A malformed Record row that the home withholds counts as screened, not as malformed.
  const broken = new CaptureStore({ memoryDir: f.memoryDir, project, now: () => NOW.getTime() });
  broken.append({ project, agent: "broken-agent", event: "Record", excerpt: "not a record line", at: "2026-10-30T10:00:00.000Z" } as never); broken.close();
  writeFileSync(file, JSON.stringify({ piiPatterns: ["no such literal"] }));
  expect(await read()).toMatchObject({ malformedRecord: all.malformedRecord + 1, screened: all.screened });
  writeFileSync(file, JSON.stringify({ piiPatterns: ["broken-agent"] }));
  expect(await read()).toMatchObject({ malformedRecord: all.malformedRecord, screened: all.screened + 1 });
  // Only stored and mined text counts, not the names vmem gives the fields.
  for (const name of ["mined", "excerpt", "tool:"]) expect(await count({ piiPatterns: [name] }, /$^/)).toEqual(new Set());
  // A Record row is asked about as it is stored, with its prefix and its paths.
  for (const literal of ["amem: decision", "lantern-index"]) expect(await count({ piiPatterns: [literal] }, /lantern list/)).toEqual(new Set(["capture"]));
  // agent-mem's built-in rules stay with the documented masking: the rows with an email or a path are kept.
  expect(await count({ piiPatterns: ["no such literal"] }, /$^/)).toEqual(new Set());
});

test("a home phrase that only the one-line form holds is withheld and counted once (#504 AC1)", async () => {
  const f = await fixture(), file = join(f.memoryDir, "amem.config.json"), read = () => readAmemForMining({ env: f.env, since: "2026-10-01T00:00:00.000Z" });
  const capture = new CaptureStore({ memoryDir: f.memoryDir, project, now: () => NOW.getTime() });
  capture.append({ project, agent: "claude", event: "Recap", excerpt: "Summarize the synthetic Harbor\n  Plan", at: "2026-10-30T10:00:00.000Z" } as never);
  capture.append({ project, agent: "claude", event: "Recap", excerpt: "Summarize the synthetic Lantern\fRoute", at: "2026-10-30T11:00:00.000Z" } as never); capture.close();
  const all = await read();
  // The second phrase spans the curated title "Summarize meeting notes" and its text.
  for (const [phrase, gone, source] of [["harbor plan", /Harbor/, "capture"], ["lanternroute", /Lantern/, "capture"], ["notes summarize the meeting", /email digest/, "curated"]] as const) {
    writeFileSync(file, JSON.stringify({ piiPatterns: [phrase] }));
    const left = await read(), dropped = all.records.filter(row => gone.test(row.text));
    expect(dropped.map(row => row.source)).toEqual([source]);
    expect(left.records).toEqual(all.records.filter(row => !gone.test(row.text)));
    expect(left.screened).toBe(all.screened + 1);
  }
});

test("a log of renamed projects that cannot be read ends mining (#504 AC4)", async () => {
  const f = await fixture();
  mkdirSync(join(f.memoryDir, "aliases.jsonl"));
  await expect(readAmemForMining({ env: f.env, since: "2026-10-01T00:00:00.000Z" })).rejects.toThrow("cannot be read; check that it is a regular file");
});

test("captures of a renamed project are read once and screened under both keys (#498 AC1)", async () => {
  const f = await fixture(), file = join(f.memoryDir, "amem.config.json"), renamed = "github.com/synthetic/renamed-mine", at = "2026-10-30T10:00:00.000Z";
  appendAlias(f.memoryDir, { alias: project, key: renamed, actor: "person", machine: "synthetic" });
  const capture = new CaptureStore({ memoryDir: f.memoryDir, project: renamed, now: () => NOW.getTime() });
  capture.append({ project: renamed, agent: "claude", event: "Recap", excerpt: "Summarize the synthetic harbor plan", at } as never); capture.close();
  const mine = async (only?: string) => { const read = await readAmemForMining({ env: f.env, since: "2026-10-01T00:00:00.000Z", ...(only ? { project: only } : {}) }); return { ...read, records: read.records.filter(row => row.source === "capture") }; };
  expect((await mine()).records).toEqual([{ source: "capture", kind: "Recap", at, text: "Summarize the synthetic harbor plan", project: renamed }]);
  writeFileSync(file, JSON.stringify({ piiPatterns: ["renamed-mine"] }));
  for (const only of [undefined, project, renamed]) {
    const read = await mine(only);
    expect(read.records).toEqual([]);
    expect(read.screened).toBeGreaterThan(0);
    expect(read.projects.filter(key => key !== other)).toEqual([]);
  }
});

test("a change of the memory home's configuration during mining ends it (#498)", async () => {
  const f = await fixture(), file = join(f.memoryDir, "amem.config.json"), close = CaptureStore.prototype.close;
  const spy = spyOn(CaptureStore.prototype, "close").mockImplementation(function (this: CaptureStore) { if (!existsSync(file)) writeFileSync(file, JSON.stringify({ piiPatterns: ["anything"] })); return close.call(this); });
  try { await expect(readAmemForMining({ env: f.env, since: "2026-10-01T00:00:00.000Z" })).rejects.toThrow("changed during the read"); } finally { spy.mockRestore(); }
});

test("a memory home configuration that cannot be read ends mining (#498 AC2)", async () => {
  const f = await fixture(), file = join(f.memoryDir, "amem.config.json");
  for (const text of ["{", JSON.stringify({ piiPatterns: "x" })]) {
    writeFileSync(file, text);
    await expect(mineSkills(f.home, { vault: "mine", env: f.env, vocab: join(FIXTURES, "vocab"), now: NOW })).rejects.toThrow();
  }
});

test("in every pair of quotes a whole path is hidden and the text around it stays (#506)", () => {
  const pairs = ['""', "''", "``", "“”", "„“", "‘’", "«»", "»«", "‹›", "「」", "『』", "＂＂", "＇＇", "《》"];
  const before = ["", "KEEPA 가", "cc -I<KEEPA> -I", "say <KEEPA> ", "KEEPA's ", "KEEPA\f"], names = ["zq zq/zq.md", " zq zq", "! zq\\zq.md", "|zq, zq", "「zq」 zq", "Kim's zq zq"];
  const failed: string[] = [];
  for (const pair of pairs) for (const lead of before) for (const root of ["c:/", "C:\\", "Ｃ：＼", "/", "~/"]) for (const name of names) for (const rest of ["", ", KEEPB", " KEEPB .\\KEEPC now"]) {
    const text = `${lead}<${root}${name}>${rest}`.replaceAll("<", pair[0]!).replaceAll(">", pair[1]!), shown = sampleText(text, [], [], 1000);
    if (shown.includes("zq") || ["KEEPA", "KEEPB", "KEEPC"].some(word => text.includes(word) && !shown.includes(word))) failed.push(`${text} => ${shown}`);
  }
  expect(failed).toEqual([]);
});
