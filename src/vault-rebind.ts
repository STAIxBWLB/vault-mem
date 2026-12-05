import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { renameAtomic } from "./atomic-rename.ts";
import type { VaultSpec, VmemConfig } from "./config.ts";
import { enrichmentBindings, publishEnrichmentRebind, readEnrichmentStore, recordEnrichmentRebindOwner, snapshotEnrichmentRebind } from "./enrichment-store.ts";
import { borrowExpectedRootLock, withExpectedRoot } from "./expected-root.ts";
import { isDenied } from "./platform.ts";
import { proposalBindingDigest } from "./proposal-provider.ts";
import { listStoredProposalIds, proposalBindings, proposalRebindTarget, readStoredProposal, snapshotProposalRebind } from "./proposal-storage.ts";
import { loadRegistry, syncDirectory } from "./registry.ts";
import { logBinding, matchesBinding } from "./vault-log.ts";
import type { WriteIssue } from "./write-types.ts";

const digest = /^[a-f0-9]{64}$/;
const fail = (message: string): never => { throw new Error(`vaults rebind: ${message}; run vmem doctor to inspect recovery state`); };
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

export function rebindDiagnostics(home: string, vault: VaultSpec, config: VmemConfig): RebindWarning[] {
  const next = `vmem vaults rebind ${vault.id}`, warnings: RebindWarning[] = [];
  const storage = inventory(home, vault, config);
  if (storage.orphans.length || storage.sidecars.some(item => item.owner === vault.id)) warnings.push({
    code: "ORPHANED_BINDING", message: "proposal or enrichment data is bound to a previous vault root", next,
  });
  const legacy = storage.sidecars.filter(item => !item.owner);
  if (legacy.length) warnings.push({
    code: "UNASSIGNED_ENRICHMENT", message: "legacy enrichment data has no vault ownership metadata; verify its origin before selecting it",
    next: `${next} --enrichment-from ${legacy[0]!.binding}`,
  });
  if (storage.issues.some(issue => issue.code === "PROPOSAL_BINDING_UNREADABLE")) warnings.push({
    code: "PROPOSAL_BINDING_UNREADABLE", message: "proposal binding metadata could not be verified; inspect VMEM_HOME/proposals",
    next: `vmem proposal list ${vault.id}`,
  });
  if (storage.proposals.some(item => item.bindingDigest === storage.current && item.vault === vault.id)) {
    const ids = listStoredProposalIds(home, storage.current, storage.deny);
    for (const id of ids) {
      if (readStoredProposal(home, storage.current, id, storage.deny).state !== "apply_unknown") continue;
      warnings.push({ code: "PROPOSAL_APPLY_UNKNOWN", message: "a proposal apply outcome is uncertain", next: `vmem proposal reconcile ${vault.id} ${id}` });
      break;
    }
  }
  const store = readEnrichmentStore(home, vault, config.vaults, storage.deny);
  if (store.records.some(record => (record.kind === "fact" || record.kind === "inferred-link") && (record.value as { state?: unknown } | null)?.state === "pending")) {
    warnings.push({ code: "ENRICHMENT_NEEDS_RECONCILIATION", message: "an enrichment intake needs reconciliation; inspect the work list and journal or proposal, then call vmem_enrichment_reconcile", next: "vmem mcp" });
  }
  return warnings;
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
  if ((proposalSource || selected) && (exists(proposalTarget) || [storage.target.base, storage.target.delta, storage.target.legacy].some(exists)))
    fail("the current binding already holds data; back up and inspect both stores before retrying");
  const proposal = proposalSource ? snapshotProposalRebind(home, id, proposalSource, storage.current, storage.deny) : undefined;
  const enrichment = selected ? snapshotEnrichmentRebind(storage.target, selected.binding, storage.deny) : undefined;
  if (!proposal && !enrichment && storage.sidecars.some(item => !item.owner))
    fail("legacy sidecar ownership cannot be established; use vmem doctor and supply --enrichment-from only after verifying its origin");
  if (!matchesBinding(loadRegistry(home), id, storage.binding)) fail("vault identity or policy changed; inspect the registration and preview again");
  const fingerprint = createHash("sha256").update(JSON.stringify([storage.binding, proposalSource, proposal?.fingerprint, selected?.binding, enrichment?.fingerprint])).digest("hex");
  return { ...storage, vault, proposalSource, proposalTarget, proposal, enrichmentSource: selected?.binding, enrichment, fingerprint };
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
  syncDirectory(parent);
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
}

export function rebindVault(home: string, id: string, options: { confirm?: boolean; fingerprint?: string; enrichmentFrom?: string } = {}): VaultRebindResult {
  if ((options.confirm === true) !== (options.fingerprint !== undefined) || (options.fingerprint && !digest.test(options.fingerprint)) ||
      (options.enrichmentFrom !== undefined && !digest.test(options.enrichmentFrom)))
    fail("invalid confirmation or sidecar digest; use a fresh preview and its fingerprint");
  const run = (): VaultRebindResult => {
    const current = plan(home, id, options.enrichmentFrom);
    const result = { vault: id, applied: false, fingerprint: current.fingerprint, proposals: current.proposal?.count ?? 0, enrichmentRecords: current.enrichment?.count ?? 0,
      proposalBinding: current.proposalSource ?? null, enrichmentBinding: current.enrichmentSource ?? null, targetBinding: current.current };
    if (!options.confirm) return result;
    if (options.fingerprint !== result.fingerprint) fail("preview fingerprint changed; request a new rebind preview");
    if (!current.proposal && !current.enrichment) return result;

    const archive = privateArchive(home, current.deny), stage = join(archive, "prepared-proposals");
    const move = (from: string, to: string) => {
      if (isDenied(from, current.deny) || isDenied(to, current.deny)) fail("rebind path is denied; inspect configured deny paths");
      renameAtomic(from, to, false, "rebind");
      syncDirectory(dirname(to));
      if (dirname(from) !== dirname(to)) syncDirectory(dirname(from));
    };
    try {
      if (current.proposalSource) {
        if (isDenied(stage, current.deny)) fail("staging directory is denied; inspect configured deny paths");
        mkdirSync(stage, { mode: 0o700 });
        const staged = snapshotProposalRebind(home, id, current.proposalSource, current.current, current.deny, stage);
        if (staged.fingerprint !== current.proposal?.fingerprint) fail("proposal data changed during preparation; request a new rebind preview");
      }
      if (plan(home, id, options.enrichmentFrom).fingerprint !== current.fingerprint) fail("rebind inputs changed during preparation; request a new preview");
      if (current.enrichmentSource) {
        publishEnrichmentRebind(current.target, current.enrichmentSource, current.deny);
        recordEnrichmentRebindOwner(current.target, id, current.deny);
      }
      if (current.proposal) move(stage, current.proposalTarget);
      if (!matchesBinding(loadRegistry(home), id, current.binding)) fail("vault identity changed during publication; inspect the registry");
      if (current.proposalSource && snapshotProposalRebind(home, id, current.proposalSource, current.current, current.deny).fingerprint !== current.proposal?.fingerprint)
        fail("proposal source changed during publication; inspect the source and destination stores");
      if (current.enrichmentSource && snapshotEnrichmentRebind(current.target, current.enrichmentSource, current.deny).fingerprint !== current.enrichment?.fingerprint)
        fail("enrichment source changed during publication; inspect the source and destination stores");
      if (current.proposal) move(current.proposal.source, join(archive, "proposals-" + current.proposalSource));
      for (const file of current.enrichment?.paths ?? []) move(file, join(archive, basename(file)));
      return { ...result, applied: true, backup: archive };
    } catch (cause) {
      throw new Error(`vaults rebind: recovery may be incomplete; keep both stores and inspect ${archive} and vmem doctor before retrying`, { cause });
    }
  };
  if (!options.confirm || borrowExpectedRootLock(home) !== undefined) return run();
  const vault = loadRegistry(home).vaults.find(item => item.id === id);
  if (!vault) return fail("unknown vault; choose an id from vmem vaults list");
  return withExpectedRoot(home, id, vault.path, run);
}
