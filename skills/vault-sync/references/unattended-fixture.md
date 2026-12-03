# Unattended vault-sync verification

Use a disposable workspace, separate `VMEM_HOME` and `AMEM_HOME`, and an isolated registered vault with a writable CLI policy. Use synthetic Markdown sources and curated memory entries. The promotion fixture in `test/promote.test.ts` shows how to seed an isolated amem generation.

| Case | Fixture and action | Expected result |
| --- | --- | --- |
| Work create and patch | Run unattended over a new work source and a second source that calls for an update to an existing note. | Two pending operations with different targets and revision lines. The new note is absent and the existing note's bytes are unchanged. |
| Rerun | Run the same scan with the queue still pending. | Zero submitted and two deduped, even if a fresh draft would use different wording. Changing one source's bytes makes that revision eligible again. |
| Amem | Include one curated decision with an available create preview. | One additional pending create with `promoted_from`. An immediate rerun dedupes it alongside the work candidates. No amem link is written. |
| Amem metadata drift | Rerun with a different valid `--topics` choice and a different fallback `--stem` for the same curated decision. | Zero new proposals for that memory id. The pending create is matched by `promoted_from` before previewing, even when the target would differ. |
| Rejected work revision | Reject a pending work proposal via a reject preview and fingerprint confirmation. Rerun with the same source bytes and target. | Zero submitted and one previously rejected. |
| New work revision | Change the rejected work source's bytes while keeping its target and rerun. | One submitted for the changed revision and zero previously rejected. |
| Rejected amem entry | Use an entry whose title cannot produce an ASCII stem. Reject its create, then rerun with the same memory id and different valid topics and domain. | Both previews use the same `mem-<first 12 hex digits>` fallback stem. The rejected create at that target matches by memory id and counts as previously rejected. |
| Rejected inspection bound | With no amem candidates, seed 101 rejected proposals for different older revisions of one candidate's target. Include a second candidate with no rejected proposals for its target. | At most 100 rejected IDs inspected with show. The first candidate is counted as a deferred rejected check, and only the second is submitted. |
| Unrelated rejected history | Seed 101 rejected proposals whose target paths differ from both a new amem candidate and a new work candidate. | Both candidates are submitted. None of the unrelated rejected operations are read with show. |
| Refusal | Put a schema-invalid candidate ahead of a valid one. | One refusal by ordinal and class. The later candidate is still submitted. The summary includes no source text. |
| Cap | Supply eleven eligible candidates with distinct targets. | Ten submitted and one over the cap. The next run dedupes the ten and submits the deferred candidate. |
| Interactive | Run the same scope without the unattended argument and decline the displayed proposals. | The original confirmation flow runs and the pending queue stays unchanged. |

Compare note hashes, the sync timestamp and task-log state before and after the unattended runs. Use `proposal list` and `proposal show` to inspect the queue in the fixture.
