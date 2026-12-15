---
name: vault-enrich
description: Enrich opted-in vault notes with externally produced embeddings, summaries, community labels, inferred links or assertion facts through vmem's hash-bound intake.
---

# Vault enrichment

Before the first vmem call, read `references/vault-adapter.md` for runtime discovery and bind a vault id. Pass that `vault` to each tool. Workspace-specific steps in the adapter are optional.

Enrichment requires the selected vault's explicit opt-in and an allowed write channel. Inspect effective settings with `vmem settings <vault>`; if enrichment is disabled, stop and let the person decide whether to enable it using the settings preview and confirmation. Respect current secret, PII and path policies when reading, producing and submitting results. Do not send protected content to an external service without authorization. A host agent may perform the model or embedding work; vmem does not call models.

## Work and intake

1. Call `vmem_enrichment_work` with `vault`, `kind` (one of `embedding`, `summary`, `community-label`, `inferred-link`, `fact`) and optional `limit` (1..100). Each item supplies `path` and `contentHash`; use `next` as `after` for another page. An item with `status: needs-reconciliation` must be resolved before retrying that path and kind.
2. Read the selected note with `vmem_read`, including continuation pages as needed, and generate a result for that exact content. Do not infer missing note text. If the content has changed since the work item was listed, obtain fresh work and recompute.
3. Call `vmem_enrichment_intake` with `vault`, `path`, `contentHash`, `kind`, `producer: {skill, version, model}`, `createdAt` (canonical UTC ISO timestamp with milliseconds, such as `2026-11-22T00:00:00.000Z`) and `value`. The producer is caller-supplied and unverified. Values depend on kind:
   - `embedding`: a numeric vector with 1..4096 dimensions. Every value must be finite and remain finite after Float32 conversion; at least one value must remain nonzero after conversion. Each vault sidecar accepts one model and dimension; reuse them. Stored values are rounded to Float32.
   - `summary` or `community-label`: nonempty text up to 8192 UTF-8 bytes.
   - `inferred-link`: `{target: "note-stem"}` for a different flat lowercase note stem. Intake submits an `infer-link` proposal, not a direct note edit. Review the proposal and use the existing preview, fingerprint and confirmation flow to apply it; applying adds a plain body link and the target to `inferred_links` together.
   - `fact`: an array of assertion operations including `assert` or `revise`, with the existing assertion journal's evidence or source requirements. Resolve subjects and heads from the journal; do not fabricate evidence or treat producer metadata as verification.
4. Inspect the complete receipt, including `ok`, `applied`, nested `receipt`, `issues` and `issue` when present. A stale-hash refusal requires rereading the note, requesting fresh work and recomputing. Do not retry a partial or uncertain fact/link intake until its publication state is resolved.

Fact and inferred-link intake accepts several distinct values per note version. It deduplicates on the note path, kind, content hash and canonical value digest. An unresolved reservation blocks further intake for that path and kind until reconciled. Work continues to list the note for additional fact or link values after a successful intake. Embeddings, summaries and community labels keep only the latest result. A completed legacy intake without a value digest still blocks that note version because its original input cannot be verified.

Use `vmem_enrichment_get` with `vault`, `path` and `kind` to inspect status (`current`, `stale`, `missing` or `needs-reconciliation`). Sidecar data is local to the vmem home and is not synced across machines.

## Uncertain fact or link intake

If the outcome is uncertain or the work/get status is `needs-reconciliation`, do not replay it. Preview `vmem_enrichment_reconcile` with `vault`, `path`, `kind` and a candidate `resolution` (`published` or `not_published`), without `confirm`; its `intakeId` identifies the reservation. Inspect assertion journal entries via `vmem_assertions` for the matching origin intake id, or inspect proposals with `vmem_proposal_list` and `vmem_proposal_show` (the proposal id is the intake id and its agent label is `enrichment:<intakeId>`). Check the available journal/proposal coverage and any nested receipt before deciding. If evidence is incomplete or ambiguous, stop and report it rather than guessing. After inspection, request a fresh preview for the verified resolution, then confirm with its returned `fingerprint`. A `not_published` resolution allows new work; a `published` resolution prevents replay. Respect any refusal and inspect or repair its stated cause first.

If `vmem_proposal_list` exceeds the ordinary directory limit, ask the reviewer to pause producers. Inspect the stable queue with `recovery: true`, preserving the state filter and passing `nextCursor` as `after` on each page until null, even after an empty page. If recovery fails, stop and report the incomplete coverage.

## Vector reads

Use `vmem_similar` with `vault` and `path` for neighbors of a note with a current stored embedding. Before calling `vmem_search` with a vector, use `vmem_enrichment_get` on a current embedding record to read its producer model and vector length. Provide both `model` and `vector` using that model and dimension. If no embeddings are stored, search retains lexical ranking. When embeddings are stored, a model or dimension mismatch is an error; use the recorded model and dimension. A valid query also retains lexical ranking if no current eligible vectors match. Both results are suggestions, not evidence of a factual claim or permission to write links.
