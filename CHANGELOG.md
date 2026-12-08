# Changelog

## Unreleased

### Migration

- A comparison now records the SHA-256 of each of its inputs (`inputSha256s`). The knowledge index version is 18, and the index is built again at the first use.
- A comparison that an earlier toolkit version recorded has no input hashes. `audit` reports it, and each claim that it supports, as `stale-comparison`. `audit` does not add the hashes to old evidence.
- To clear the finding, run the comparison again with `compare --record <name>`. The audit message gives this command.
- See `skills/c64-knowledge/references/provenance.md`, section Audit.
