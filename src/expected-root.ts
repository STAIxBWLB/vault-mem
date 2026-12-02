import { closeSync, constants, fsyncSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isDenied } from "./platform.ts";
import { expectedRootContext, loadRegistry, LOCK_FILE } from "./registry.ts";
export { borrowExpectedRootLock } from "./registry.ts";
import { cleanupOwnedFile } from "./write-files.ts";

export class ExpectedRootError extends Error {
  constructor(readonly code: "V01" | "VAULT_DRIFT" | "LOCKED" | "V06", message: string) { super(message); }
}

export function absoluteExpectedRoot(path: unknown): path is string {
  return typeof path === "string" && isAbsolute(path) && !path.includes("\0");
}

/** Keep opt-in root binding on generated CLI confirmation commands. */
export function expectedRootFlags(): string[] {
  const current = expectedRootContext.getStore();
  return current?.active ? ["--expected-root", current.expectedRoot] : [];
}

/** Serialize against register/unregister, from live lookup through the last publication. */
export function withExpectedRoot<T>(home: string, vaultId: string, expectedRoot: unknown, work: () => T): T {
  if (!absoluteExpectedRoot(expectedRoot)) throw new ExpectedRootError("V01", "expected root must be an absolute path; supply the previewed vault directory");
  const lock = join(home, LOCK_FILE);
  if (isDenied(lock, loadRegistry(home).denyPaths ?? [])) throw new ExpectedRootError("V06", "registry lock is denied; inspect configured deny paths");
  let fd: number;
  try { fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch { throw new ExpectedRootError("LOCKED", "registry lock is unavailable; stop concurrent registry updates and inspect the lock"); }
  const current = { home: resolve(home), fd, expectedRoot, active: true };
  const release = () => {
    current.active = false;
    try { cleanupOwnedFile(lock, fd); } finally { closeSync(fd); }
  };
  let result: T;
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), created: new Date().toISOString() }) + "\n");
    fsyncSync(fd);
    const config = loadRegistry(home);
    if (isDenied(lock, config.denyPaths ?? [])) throw new ExpectedRootError("V06", "registry lock is denied; inspect configured deny paths");
    const vault = config.vaults.find(item => item.id === vaultId);
    let matches = false;
    if (vault) {
      try { matches = realpathSync(vault.path) === realpathSync(expectedRoot); } catch { /* An unavailable path cannot match. */ }
    }
    if (!matches) throw new ExpectedRootError("VAULT_DRIFT", "vault is registered elsewhere or its root is unavailable; check vmem vaults list, then preview again");
    result = expectedRootContext.run(current, work);
  } catch (error) {
    release();
    throw error;
  }
  if (result instanceof Promise) return result.finally(release) as T;
  release();
  return result;
}
