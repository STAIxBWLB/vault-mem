import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResultTooLarge, runConformance, runTranscripts, type ServeOptions, type TranscriptCase, type Tool, type TranscriptTransport } from "@staix/mcp-stdio";
import { mcpServeOptions, type McpTool } from "../src/mcp.ts";
import { createVaultMcp } from "../src/mcp-vault.ts";

// Shared @staix/mcp-stdio transcripts (#304): the core conformance cases with vmem's own options, and the recorded vault-mem cases.
const fixtures = new URL("../node_modules/@staix/mcp-stdio/fixtures/v1/", import.meta.url);
const cases = (file: string) => readFileSync(new URL(file, fixtures), "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as TranscriptCase & { tools?: Tool[] });
const failed = (results: { id: string; passed: boolean; expected: string; actual: string }[]) => results.filter(r => !r.passed).map(r => ({ id: r.id, expected: r.expected, actual: r.actual }));

test.each(["stdio", "socket"] as const)("package conformance cases pass with vmem options over %s", async transport => {
  const home = mkdtempSync(join(tmpdir(), "vmem-conf-"));
  try {
    const server = createVaultMcp(home, { VMEM_HOME: home });
    const results = await runConformance(mcpServeOptions({ tools: server.tools, handlers: server.handlers, name: "vmem", version: "test", instructions: server.instructions }), transport);
    expect(results.length).toBeGreaterThan(10);
    expect(failed(results)).toEqual([]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// core.jsonl is the package's protocol core, recorded with its fixture tools and limits (as in the package's own transcript test).
test.each(["stdio", "socket"] as const)("recorded transcripts core.jsonl over %s", async transport => {
  const schema = { type: "object", properties: { text: { type: "string" } }, additionalProperties: false };
  const options: Omit<ServeOptions, "input" | "output" | "close"> = {
    name: "fixture", version: "1", tools: ["echo", "fail", "named", "large"].map(name => ({ name, description: name, inputSchema: schema })),
    handlers: { echo: args => args, fail: () => { throw Error("private"); }, named: () => { throw { code: "named" }; }, large: () => "x".repeat(200) },
    limits: { frameBytes: 512, resultBytes: 100, toolFrameBytes: name => name === "echo" ? 180 : undefined },
    failureText: error => error instanceof ResultTooLarge ? "too large" : (error as { code?: string })?.code === "named" ? "named failure" : undefined,
  };
  expect(failed(await runTranscripts(cases("core.jsonl"), options, transport))).toEqual([]);
});

// The vault-mem recordings run through vmem's own serve options (limits, LIMIT failure text).
const transports: TranscriptTransport[] = ["stdio", "socket"];
const recordings = ["vault-mem.jsonl", "vault-mem-protocol.jsonl", "vault-mem-handler.jsonl"];
test.each(recordings.flatMap(file => transports.map(transport => [file, transport] as const)))("recorded transcripts %s over %s", async (file, transport) => {
  const results = [];
  for (const item of cases(file)) {
    const extra = item as { handlerNames?: string[]; fixtureKind?: string };
    const handler = extra.fixtureKind === "handler-throw" ? () => { throw new Error("fixture failure"); }
      : extra.fixtureKind === "handler-oversize" ? () => "x".repeat(262_145) : (args: Record<string, unknown>) => args;
    const names = extra.handlerNames ?? (item.tools ?? []).map(t => t.name);
    const handlers = Object.fromEntries(names.map(name => [name, handler]));
    const base = mcpServeOptions({ tools: (item.tools ?? []) as McpTool[], handlers, name: "vault-mem", version: "fixture" });
    results.push(...await runTranscripts([item], base, transport));
  }
  expect(failed(results)).toEqual([]);
});

// The 48 KiB reply models count the fields the package adds to a stateless (2026-07-28) result (OCR P1 on #333).
test("reply-size models cover the stateless result envelope", async () => {
  const { PassThrough } = await import("node:stream");
  const { serve } = await import("@staix/mcp-stdio");
  const { assertFrameBytes } = await import("../src/assertions.ts");
  const { proposalReplyBytes } = await import("../src/proposal-provider.ts");
  const { encodedBytes } = await import("../src/graph-evidence.ts");
  // A reply the models fit just inside 48 KiB, answered to the largest id the transport accepts (200 escaped units).
  let size = 40_000;
  while (assertFrameBytes({ ok: true, text: "y".repeat(size + 1) }, "result") <= 48 * 1024) size++;
  const value = { ok: true, text: "y".repeat(size) };
  const id = "\u0001".repeat(200);
  const input = new PassThrough(), output = new PassThrough();
  let wire = "";
  output.on("data", chunk => { wire += chunk; });
  const tool = { name: "vmem_assert", description: "fixture", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: {} } as McpTool;
  const running = serve({ ...mcpServeOptions({ tools: [tool], handlers: { vmem_assert: () => value }, version: "0.16.0" }), input, output });
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  input.end(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "vmem_assert", arguments: {}, _meta: meta } }) + "\n");
  await running;
  const frame = wire.split("\n").find(line => line.includes("resultType"))!;
  expect(frame).toBeDefined();
  const emitted = Buffer.byteLength(frame) + 1;
  expect(assertFrameBytes(value, "result")).toBeGreaterThanOrEqual(emitted);
  expect(emitted).toBeLessThanOrEqual(48 * 1024);
  expect(proposalReplyBytes(value)).toBeGreaterThanOrEqual(emitted);
  expect(encodedBytes(value as never)).toBeGreaterThanOrEqual(emitted);
});
