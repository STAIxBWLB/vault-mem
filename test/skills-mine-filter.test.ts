import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "@staix/agent-mem";
import { readAmemForMining } from "../src/amem/seam.ts";

test("filtered capture and the older host fallback mine the same bounded window", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "vmem-mine-filter-"));
  const project = "mine-filter-fixture";
  const since = "2026-10-01T00:00:00.000Z";
  const at = "2026-10-02T00:00:00.000Z";
  const options = { env: { AMEM_HOME: memoryDir }, project, since, maxCaptureRows: 4 };
  const prototype = CaptureStore.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "rowsFiltered")!;
  try {
    const writer = new CaptureStore({ memoryDir, project, now: () => Date.parse(at) });
    try {
      for (const row of [
        { event: "Recap", at: "2026-09-30T00:00:00.000Z", excerpt: "Before cutoff" },
        { event: "Compact", at: "2026-09-29T00:00:00.000Z", excerpt: "Outside window" },
        { event: "Recap", at: since, excerpt: "At cutoff" },
        { event: "PostToolUse", at, excerpt: "Excluded event" },
        { event: "Record", at, excerpt: "amem: decision | - | Keep the capture window bounded." },
      ] as const) writer.append({ project, agent: "claude", ...row });
    } finally {
      writer.close();
    }

    const filtered = spyOn(prototype, "rowsFiltered");
    const rows = spyOn(prototype, "rows");
    try {
      const actual = await readAmemForMining(options);
      expect(filtered).toHaveBeenCalledTimes(1);
      expect(filtered.mock.calls[0]?.[0]).toMatchObject({ limit: 4, since, kinds: expect.arrayContaining(["Recap", "Record"]) });
      expect(rows).not.toHaveBeenCalled();
      expect(actual.truncatedCapture).toBe(1);
      expect(actual.records).toEqual([
        { source: "capture", project, kind: "Recap", at: since, text: "At cutoff" },
        { source: "capture", project, kind: "decision", at, text: "Keep the capture window bounded." },
      ]);

      Object.defineProperty(prototype, "rowsFiltered", { ...descriptor, value: undefined });
      expect(await readAmemForMining(options)).toEqual(actual);
      expect(rows).toHaveBeenCalledTimes(1);
      expect(rows).toHaveBeenCalledWith({ limit: 4 });
    } finally {
      filtered.mockRestore();
      rows.mockRestore();
      Object.defineProperty(prototype, "rowsFiltered", descriptor);
    }
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});
