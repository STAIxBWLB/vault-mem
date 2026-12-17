import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// #438: the root AGENTS.md, managed ranges included, stays within 12,000 UTF-8 bytes, and a
// 12 KiB personal file plus this root, source headers and separator stays within 32 KiB.
const ROOT_BUDGET = 12_000;
const INPUT_BUDGET = 32 * 1024;
const root = readFileSync(join(import.meta.dir, "..", "AGENTS.md"), "utf8");
const size = (text: string) => Buffer.byteLength(text, "utf8");
const personal = "가".repeat(4096); // synthetic, 12,288 B; no real home directory is read

function combined(project: string): number {
  const bytes = size(project);
  if (bytes > ROOT_BUDGET) throw new Error(`AGENTS.md is ${bytes} B, over the ${ROOT_BUDGET} B budget`);
  const total = size(`<!-- From: /personal/AGENTS.md -->\n${personal}\n\n<!-- From: /project/AGENTS.md -->\n${project}`);
  if (total > INPUT_BUDGET) throw new Error(`instructions are ${total} B, over the ${INPUT_BUDGET} B budget`);
  return total;
}

test("root AGENTS.md fits its budget and keeps the fixture rule visible", () => {
  expect(size(root)).toBeLessThanOrEqual(ROOT_BUDGET);
  expect(root).toContain("Keep note contents and credentials out of fixtures.");
  expect(combined(root)).toBeLessThanOrEqual(INPUT_BUDGET);
});

test("an oversized root is detected", () => {
  const over = root + "x".repeat(ROOT_BUDGET - size(root) + 1);
  expect(() => combined(over)).toThrow(`over the ${ROOT_BUDGET} B budget`);
});
