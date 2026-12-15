import { spyOn } from "bun:test";
import fs from "node:fs";

/** Pin only the mount type. File identities, contents, path checks and budgets stay real. */
export function assertionMount(kind: "local" | "network") {
  const system = fs.statfsSync("/");
  const volume = { ...system, type: kind === "local" ? 0xef53 : 0x6969 }; // ext, NFS
  return spyOn(fs, "statfsSync").mockImplementation(((file: fs.PathLike) =>
    file === "/" ? { ...system, type: 0xef53 } : volume) as typeof fs.statfsSync);
}
