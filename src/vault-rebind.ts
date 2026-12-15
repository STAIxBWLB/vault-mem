import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { renameAtomic } from "./atomic-rename.ts";
import type { VaultSpec, VmemConfig } from "./config.ts";
import { enrichmentBindings, stageEnrichmentRebind, readEnrichmentRebindTarget, recordEnrichmentRebindOwner, snapshotEnrichmentRebind, unownedEnrichmentBindings } from "./enrichment-store.ts";
import { borrowExpectedRootLock, withExpectedRoot } from "./expected-root.ts";
import { isDenied } from "./platform.ts";
import { proposalBindingDigest } from "./proposal-provider.ts";
import { listStoredProposalIds, proposalBindings, proposalRebindTarget, readStoredProposal, snapshotProposalRebind } from "./proposal-storage.ts";
import { loadRegistry, syncDirectory } from "./registry.ts";
import { logBinding, matchesBinding } from "./vault-log.ts";
import type { WriteIssue } from "./write-types.ts";

const digest = /^[a-f0-9]{64}$/;
const fail = (message: string): never => { throw new Error(`vaults rebind: ${message}; run vmem doctor to inspect recovery state`); };
const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? (error instanceof Error ? error.message : "unknown filesystem failure");
const exists = (path: string): boolean => {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
};

function inventory(home: string, vault: VaultSpec, config: VmemConfig) {
  const deny = config.denyPaths ?? [], issues: WriteIssue[] = [], binding = logBinding(vault, config), current = proposalBindingDigest(binding);
  const proposals = proposalBindings(home, deny, issues);
  const enrichment = enrichmentBindings(home, vault, config.vaults, deny);
  const owners = new Map(proposals.map(item => [item.bindingDigest, item.vault]));
  for (const registered of config.vaults) {
    try { owners.set(proposalBindingDigest(logBinding(registered, config)), registered.id); }
    catch { /* Missing roots cannot provide a current identity. */ }
  }
  const orphans = proposals.filter(item => item.vault === vault.id && item.bindingDigest !== current);
  const sidecars = enrichment.sources.filter(item => item.binding !== current).map(item => {
    const owner = owners.get(item.binding);
    if (owner && item.owner && owner !== item.owner) fail("sidecar ownership metadata conflicts; inspect the proposal and enrichment stores");
    return { ...item, owner: item.owner ?? owner };
  });
  return { deny, binding, current, proposals, orphans, sidecars, target: enrichment.target, issues };
}

export interface RebindWarning { code: string; message: string; next: string }

export function rebindDiagnostics(home: string, vault: VaultSpec, config: VmemConfig) {
  const next = `vmem vaults rebind ${vault.id}`, warnings: RebindWarning[] = [];
  const storage = inventory(home, vault, config);
  if (storage.orphans.length || storage.sidecars.some(item => item.owner === vault.id)) warnings.push({
    code: "ORPHANED_BINDING", message: "proposal or enrichment data is bound to a previous vault root", next,
  });
  if (storage.issues.some(issue => issue.code === "PROPOSAL_BINDING_UNREADABLE")) warnings.push({
    code: "PROPOSAL_BINDING_UNREADABLE", message: "proposal binding metadata could not be verified; inspect VMEM_HOME/proposals",
    next: `vmem proposal list ${vault.id}`,
  });
  if (storage.proposals.some(item => item.bindingDigest === storage.current && item.vault === vault.id)) {
    const ids = listStoredProposalIds(home, storage.current, storage.deny, [], vault.id);
    for (const id of ids) {
      if (readStoredProposal(home, storage.current, id, storage.deny).state !== "apply_unknown") continue;
      warnings.push({ code: "PROPOSAL_APPLY_UNKNOWN", message: "a proposal apply outcome is uncertain", next: `vmem proposal reconcile ${vault.id} ${id}` });
      break;
    }
  }
  const store = readEnrichmentRebindTarget(storage.target);
  if (store.records.some(record => (record.kind === "fact" || record.kind === "inferred-link") && (record.value as { state?: unknown } | null)?.state === "pending")) {
    warnings.push({ code: "ENRICHMENT_NEEDS_RECONCILIATION", message: "an enrichment intake needs reconciliation; inspect the work list and the journal or proposal first", next: `Call vmem_enrichment_reconcile with vault ${vault.id}` });
  }
  return { warnings, unassigned: storage.sidecars.filter(item => !item.owner).map(item => item.binding) };
}

/** Unassigned legacy sidecars found without a diagnosable vault: no owner record and no proposal store for the binding. */
export function homeUnassignedEnrichment(home: string, config: VmemConfig): { unassigned: string[]; unreadable: string[] } {
  const deny = config.denyPaths ?? [], issues: WriteIssue[] = [];
  const { unowned, unverified } = unownedEnrichmentBindings(home, config.vaults, deny);
  if (!unowned.length && !unverified.length) return { unassigned: [], unreadable: [] };
  const owned = new Set(proposalBindings(home, deny, issues).map(item => item.bindingDigest));
  for (const registered of config.vaults) {
    try { owned.add(proposalBindingDigest(logBinding(registered, config))); }
    catch { /* A missing root has no derivable current binding. */ }
  }
  // An unreadable proposal binding leaves only its own digest uncertain.
  const unreadable = new Set(issues.filter(issue => issue.code === "PROPOSAL_BINDING_UNREADABLE")
    .map(issue => /^proposal binding ([a-f0-9]{64}):/.exec(issue.message)?.[1]).filter((binding): binding is string => !!binding));
  const candidates = unowned.filter(binding => !owned.has(binding));
  return { unassigned: candidates.filter(binding => !unreadable.has(binding)), unreadable: [...candidates.filter(binding => unreadable.has(binding)), ...unverified].sort() };
}

function plan(home: string, id: string, enrichmentFrom?: string) {
  const config = loadRegistry(home), vault = config.vaults.find(item => item.id === id);
  if (!vault) return fail("unknown vault; choose an id from vmem vaults list");
  if (vault.write === "none") fail("vault write policy refuses rebind; inspect the registered vault policy");
  const storage = inventory(home, vault, config);
  if (storage.issues.some(issue => issue.code === "PROPOSAL_BINDING_UNREADABLE")) fail("proposal ownership is incomplete; inspect VMEM_HOME/proposals before rebinding");
  if (storage.orphans.length > 1) fail("more than one orphaned proposal binding matches this vault; inspect and back up the stores before rebinding");
  const proposalSource = storage.orphans[0]?.bindingDigest;
  const ownedSidecars = storage.sidecars.filter(item => item.owner === id);
  if (ownedSidecars.length > 1) fail("more than one orphaned enrichment binding matches this vault; inspect and back up the stores before rebinding");
  const selected = enrichmentFrom ? storage.sidecars.find(item => item.binding === enrichmentFrom) : ownedSidecars[0];
  if (enrichmentFrom && (!selected || (selected.owner && selected.owner !== id) || (ownedSidecars[0] && ownedSidecars[0].binding !== enrichmentFrom)))
    fail("selected sidecar is unavailable or belongs to another binding; inspect vmem doctor before retrying");
  const proposalTarget = proposalRebindTarget(home, storage.current, storage.deny);
  const proposalOccupied = !!proposalSource && exists(proposalTarget);
  const enrichmentOccupied = !!selected && [storage.target.base, storage.target.delta, storage.target.legacy].some(exists);
  const proposal = proposalSource && !proposalOccupied ? snapshotProposalRebind(home, id, proposalSource, storage.current, storage.deny) : undefined;
  const enrichment = selected && !enrichmentOccupied ? snapshotEnrichmentRebind(storage.target, selected.binding, storage.deny) : undefined;
  if (!proposal && !enrichment) {
    if (proposalOccupied) fail("the current binding already holds proposal data; back up and inspect both proposal stores before retrying");
    if (enrichmentOccupied) fail("the current binding already holds enrichment data; back up and inspect both sidecars before retrying");
  }
  const blocked: ("proposals" | "enrichment")[] = [];
  if (proposalOccupied) blocked.push("proposals");
  if (enrichmentOccupied) blocked.push("enrichment");
  if (!matchesBinding(loadRegistry(home), id, storage.binding)) fail("vault identity or policy changed; inspect the registration and preview again");
  const fingerprint = createHash("sha256").update(JSON.stringify([storage.binding, proposalSource, proposal?.fingerprint, selected?.binding, enrichment?.fingerprint, blocked])).digest("hex");
  return { ...storage, proposalSource: proposal ? proposalSource : undefined, proposalTarget, proposal, enrichmentSource: enrichment ? selected?.binding : undefined, enrichment, fingerprint, blocked };
}

function privateArchive(home: string, deny: string[]): string {
  const root = realpathSync(home), parent = join(root, "rebind-backups");
  if (isDenied(parent, deny)) fail("backup directory is denied; inspect configured deny paths");
  try { mkdirSync(parent, { mode: 0o700 }); syncDirectory(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const info = lstatSync(parent);
  if (!info.isDirectory() || realpathSync(parent) !== parent || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid()))
    fail("backup directory is linked or not private; inspect VMEM_HOME/rebind-backups");
  const archive = mkdtempSync(join(parent, "rebind-"));
  try { syncDirectory(parent); }
  catch (error) {
    const reason = `could not flush VMEM_HOME/rebind-backups (${errorCode(error)})`;
    try { rmSync(archive, { recursive: true, force: true }); }
    catch (cleanup) { fail(`${reason}, and removing the new archive failed (${errorCode(cleanup)}); delete ${archive} after inspection`); }
    fail(`${reason}; check its permissions and free space`);
  }
  return archive;
}

export interface VaultRebindResult {
  vault: string;
  applied: boolean;
  fingerprint: string;
  proposals: number;
  enrichmentRecords: number;
  proposalBinding: string | null;
  enrichmentBinding: string | null;
  targetBinding: string;
  backup?: string;
  blocked?: ("proposals" | "enrichment")[];
}

export function rebindVault(home: string, id: string, options: { confirm?: boolean; fingerprint?: string; enrichmentFrom?: string } = {}): VaultRebindResult {
  if ((options.confirm === true) !== (options.fingerprint !== undefined) || (options.fingerprint && !digest.test(options.fingerprint)) ||
      (options.enrichmentFrom !== undefined && !digest.test(options.enrichmentFrom)))
    fail("invalid confirmation or sidecar digest; use a fresh preview and its fingerprint");
  const run = (): VaultRebindResult => {
    const current = plan(home, id, options.enrichmentFrom);
    const result = { vault: id, applied: false, fingerprint: current.fingerprint, proposals: current.proposal?.count ?? 0, enrichmentRecords: current.enrichment?.count ?? 0,
      proposalBinding: current.proposalSource ?? null, enrichmentBinding: current.enrichmentSource ?? null, targetBinding: current.current, ...(current.blocked.length ? { blocked: current.blocked } : {}) };
    if (!options.confirm) return result;
    if (options.fingerprint !== result.fingerprint) fail("preview fingerprint changed; request a new rebind preview");
    if (!current.proposal && !current.enrichment) return result;

    const archive = privateArchive(home, current.deny);
    const proposalStage = join(archive, "prepared-proposals"), enrichmentStage = join(archive, "prepared-enrichment");
    let renamedAny = false;
    const move = (from: string, to: string, renamed: () => void) => {
      if (isDenied(from, current.deny) || isDenied(to, current.deny)) fail("rebind path is denied; inspect configured deny paths");
      renameAtomic(from, to, false, "rebind");
      renamedAny = true;
      renamed();
      syncDirectory(dirname(to));
      if (dirname(from) !== dirname(to)) syncDirectory(dirname(from));
    };
    // Each store commits independently. Archive its verified source before exposing the
    // replacement. A failed publication restores that store's original names where possible.
    const commit = (stage: string, target: string, sources: readonly [string, string][]) => {
      if (!matchesBinding(loadRegistry(home), id, current.binding)) fail("vault identity changed during rebind; inspect the registry and preview again");
      if (exists(target)) fail("the rebind destination became occupied; inspect the destination and preview again");
      const moved: [string, string][] = [];
      let published = false;
      try {
        for (const [from, to] of sources) move(from, to, () => moved.push([from, to]));
        move(stage, target, () => { published = true; });
      } catch (error) {
        if (!published) {
          for (const [from, to] of moved.reverse()) {
            try { move(to, from, () => {}); } catch { /* Retain the original in the private archive. */ }
          }
        }
        throw error;
      }
    };
    try {
      if (current.proposalSource) {
        if (isDenied(proposalStage, current.deny)) fail("staging directory is denied; inspect configured deny paths");
        mkdirSync(proposalStage, { mode: 0o700 });
        const staged = snapshotProposalRebind(home, id, current.proposalSource, current.current, current.deny, proposalStage);
        if (staged.fingerprint !== current.proposal?.fingerprint) fail("proposal data changed during preparation; request a new rebind preview");
      }
      if (current.enrichmentSource) {
        if (isDenied(enrichmentStage, current.deny)) fail("staging file is denied; inspect configured deny paths");
        stageEnrichmentRebind(current.target, current.enrichmentSource, enrichmentStage, current.deny);
      }
      if (plan(home, id, options.enrichmentFrom).fingerprint !== current.fingerprint) fail("rebind inputs changed during preparation; request a new preview");
      if (current.enrichment) {
        recordEnrichmentRebindOwner(current.target, id, current.deny);
        commit(enrichmentStage, current.target.base, current.enrichment.paths.map(file => [file, join(archive, basename(file))]));
      }
      if (current.proposal && current.proposalSource) {
        if (snapshotProposalRebind(home, id, current.proposalSource, current.current, current.deny).fingerprint !== current.proposal.fingerprint)
          fail("proposal source changed during publication; inspect the source and destination stores");
        commit(proposalStage, current.proposalTarget, [[current.proposal.source, join(archive, "proposals-" + current.proposalSource)]]);
      }
      return { ...result, applied: true, backup: archive };
    } catch (cause) {
      if (!renamedAny) {
        // Nothing moved, so the archive holds only staged copies; the originals are untouched.
        try { rmSync(archive, { recursive: true, force: true }); }
        catch (cleanup) {
          const detail = cause instanceof Error ? cause.message : "unknown filesystem failure";
          throw new Error(`${detail}; staged copies could not be removed (${errorCode(cleanup)}), delete ${archive} after inspection`, { cause });
        }
        try { syncDirectory(dirname(archive)); } catch { /* The copies are gone; an unflushed parent keeps the original refusal. */ }
        throw cause;
      }
      const detail = cause instanceof Error ? cause.message : "unknown filesystem failure";
      throw new Error(`vaults rebind: ${detail}; recovery may be incomplete. Keep both stores and inspect ${archive} and vmem doctor before retrying`, { cause });
    }
  };
  if (!options.confirm || borrowExpectedRootLock(home) !== undefined) return run();
  const vault = loadRegistry(home).vaults.find(item => item.id === id);
  if (!vault) return fail("unknown vault; choose an id from vmem vaults list");
  return withExpectedRoot(home, id, vault.path, run);
}
