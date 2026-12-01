## Vault

- Vault notes are written through the `vmem` MCP tools (vmem_create, vmem_patch, ...).
- Find notes with vmem_search first. Notes, the vault's root docs and files under `ops/` and `reports/` may then be read read-only from files.
- Files under `ops/` and `reports/` are written with `vmem report`.
- Never edit vault files directly or through another MCP server.
- vmem validates every write; a refusal names the rule to fix. vmem_move, vmem_delete, vmem_promote and vmem_promote_from_amem preview first and need confirm=true with the returned fingerprint.
