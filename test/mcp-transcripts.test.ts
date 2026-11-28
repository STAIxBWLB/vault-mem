import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResultTooLarge, runConformance, runTranscripts, type ServeOptions, type TranscriptCase, type Tool } from "@staix/mcp-stdio";
import { mcpServeOptions, type McpTool } from "../src/mcp.ts";
import { createVaultMcp } from "../src/mcp-vault.ts";

// Shared @staix/mcp-stdio transcripts (#304): the core conformance cases with vmem's own options, and the recorded vault-mem cases.
const fixtures = new URL("../node_modules/@staix/mcp-stdio/fixtures/v1/", import.meta.url);
const cases = (file: string) => readFileSync(new URL(file, fixtures), "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as TranscriptCase & { tools?: Tool[] });
const failed = (results: { id: string; passed: boolean; expected: string; actual: string }[]) => results.filter(r => !r.passed).map(r => ({ id: r.id, expected: r.expected, actual: r.actual }));

test("package conformance cases pass with vmem's tool table and options", async () => {
  const home = mkdtempSync(join(tmpdir(), "vmem-conf-"));
  try {
    const server = createVaultMcp(home, { VMEM_HOME: home });
    const results = await runConformance(mcpServeOptions({ tools: server.tools, handlers: server.handlers, name: "vmem", version: "test", instructions: server.instructions }));
    expect(results.length).toBeGreaterThan(10);
    expect(failed(results)).toEqual([]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// core.jsonl is the package's protocol core, recorded with its fixture tools and limits (as in the package's own transcript test).
test("recorded transcripts core.jsonl", async () => {
  const schema = { type: "object", properties: { text: { type: "string" } }, additionalProperties: false };
  const options: Omit<ServeOptions, "input" | "output" | "close"> = {
    name: "fixture", version: "1", tools: ["echo", "fail", "named", "large"].map(name => ({ name, description: name, inputSchema: schema })),
    handlers: { echo: args => args, fail: () => { throw Error("private"); }, named: () => { throw { code: "named" }; }, large: () => "x".repeat(200) },
    limits: { frameBytes: 512, resultBytes: 100, toolFrameBytes: name => name === "echo" ? 180 : undefined },
    failureText: error => error instanceof ResultTooLarge ? "too large" : (error as { code?: string })?.code === "named" ? "named failure" : undefined,
  };
  expect(failed(await runTranscripts(cases("core.jsonl"), options))).toEqual([]);
});

// The vault-mem recordings run through vmem's own serve options (limits, LIMIT failure text).
test.each(["vault-mem.jsonl", "vault-mem-protocol.jsonl", "vault-mem-handler.jsonl"])("recorded transcripts %s", async file => {
  const results = [];
  for (const item of cases(file)) {
    const extra = item as { handlerNames?: string[]; fixtureKind?: string };
    const handler = extra.fixtureKind === "handler-throw" ? () => { throw new Error("fixture failure"); }
      : extra.fixtureKind === "handler-oversize" ? () => "x".repeat(262_145) : (args: Record<string, unknown>) => args;
    const names = extra.handlerNames ?? (item.tools ?? []).map(t => t.name);
    const handlers = Object.fromEntries(names.map(name => [name, handler]));
    const base = mcpServeOptions({ tools: (item.tools ?? []) as McpTool[], handlers, name: "vault-mem", version: "fixture" });
    results.push(...await runTranscripts([item], base));
  }
  expect(failed(results)).toEqual([]);
});

test("deliberate vmem refusals keep the structured refused/issues text; other throws stay opaque", async () => {
  const { McpRefusal, mcpFailureText } = await import("../src/mcp.ts");
  expect(JSON.parse(mcpFailureText(new McpRefusal("proposal apply: confirm requires a fingerprint; request a new preview"))!)).toEqual({ refused: true, issues: [{ code: "ERROR", severity: "error", message: "proposal apply: confirm requires a fingerprint; request a new preview" }] });
  expect(mcpFailureText(new Error("private detail"))).toBeUndefined();
  const home = mkdtempSync(join(tmpdir(), "vmem-refusal-"));
  try {
    const server = createVaultMcp(home, { VMEM_HOME: home });
    const tool = server.tools.find(t => t.name === "vmem_status")!;
    const input = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{}}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"vmem_status","arguments":{}}}\n';
    const [result] = await runTranscripts([{ id: "refusal", input, output: "" }], mcpServeOptions({ tools: [tool], handlers: { vmem_status: () => { throw new McpRefusal("no vaults registered", "V04"); } }, name: "vmem", version: "t" }));
    expect(JSON.parse(JSON.parse(result!.actual.trim().split("\n")[1]!).result.content[0].text)).toEqual({ refused: true, issues: [{ code: "ERROR", severity: "error", message: "no vaults registered" }] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
