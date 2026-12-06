import { dlopen, FFIType, ptr } from "bun:ffi";

/** Atomic no-replace and directory exchange. Unsupported kernels or filesystems are refused. */
export function renameAtomic(from: string, to: string, exchange: boolean, purpose: "skill" | "rebind" | "proposal archive" = "skill"): void {
  const inspect = purpose === "skill" ? "inspect the skill root" : "inspect the destination";
  if (process.platform !== "linux" && process.platform !== "darwin") {
    if (purpose === "skill") throw new Error("atomic skill rename is unsupported on this platform; use vmem skills export on a supported host");
    throw new Error(`atomic ${purpose} rename is unsupported on this platform; retry on a supported host`);
  }
  const fromBytes = Buffer.alloc(Buffer.byteLength(from) + 1), toBytes = Buffer.alloc(Buffer.byteLength(to) + 1);
  fromBytes.write(from); toBytes.write(to);
  let result: number;
  try {
  if (process.platform === "darwin") {
    const lib = dlopen("/usr/lib/libSystem.B.dylib", { renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
    try { result = lib.symbols.renamex_np(ptr(fromBytes), ptr(toBytes), exchange ? 2 : 4); } finally { lib.close(); }
  } else {
    const lib = dlopen("libc.so.6", { renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
    try { result = lib.symbols.renameat2(-100, ptr(fromBytes), -100, ptr(toBytes), exchange ? 2 : 1); } finally { lib.close(); }
  }
  } catch (error) { throw new Error(`atomic ${purpose} rename is unavailable; inspect platform and filesystem support before retrying`, { cause: error }); }
  if (result !== 0) throw new Error(`atomic ${purpose} rename failed or target changed; ${inspect} and retry on a supported filesystem`);
}
