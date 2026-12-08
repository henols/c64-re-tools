# Provenance and claims

Use these commands to record where a file came from and what a result proves. Reverse engineering does not need them. A project that has no artifact works as before.

## Artifacts

- `artifact <name> --file <file> --type <type>` records a file of the project with its SHA-256.
- The types are `commercial-disk`, `commercial-tape`, `cracked-release`, `snapshot`, `prg` and `other`.
- The authenticity is `unknown` unless you say another value. The values are `authenticated`, `unverified` and `unknown`.
- Set `authenticated` only when a person or a trusted source established that the artifact is a commercial original. A file name, a label or a shared lineage does not establish it.
- `--stage`, `--lineage` and `--gaps` give the capture stage, the known or possible lineage, and what is not known.

## Comparisons

- `comparison <name> --operation <text> --inputs <A,B> --ranges '$0800-$0fff' --outcome PASS|FAIL|INCONCLUSIVE` records one comparison.
- The ranges are the exact ranges that the comparison covered. A range that you did not compare does not go in the list.
- `--file <file>` names the file that recorded the result. The knowledge keeps its SHA-256.

## Claims

- `claim <name> --statement <text> --scope <text> --class <class> --support <names>` records a claim.
- The classes are `observed`, `derived`, `inferred` and `unknown`. An `observed` or `derived` claim names its support.
- The support is a list of artifacts and comparisons that exist.
- `--asserts authentication` marks a claim that an artifact is a commercial original. `--asserts byte-identity` marks a claim that bytes are equal. The default is `none`.
- `--limitations` gives what the claim does not show.
- A write of the knowledge, a release or a revert does not change the class of a claim. Only a claim write with a new `--class` does.

## Audit

- `audit` checks each claim against the recorded evidence and fails when a check fails.
- It checks: the names of the support, the SHA-256 of each artifact file and each result file, the SHA-256 of each input that a comparison used, the outcome of each comparison, and the ranges that the scope of the claim names. It checks that an authentication claim has an authenticated artifact, and that a byte-identity claim has a passing comparison.
- Its findings are `unknown-evidence-id`, `artifact-file-missing`, `artifact-hash-mismatch`, `stale-comparison`, `range-not-covered`, `inconclusive-or-failed-support`, `authenticity-unsupported` and `class-upgrade`. The finding `class-upgrade` means that a claim has a stronger class than its support gives: observed needs a passing comparison that is not stale.
- A comparison records the SHA-256 of each of its inputs. A comparison that an earlier toolkit version recorded has no input hashes: `audit` reports it, and each claim that it supports, as `stale-comparison`. `audit` does not add the hashes to old evidence. To clear the finding, run the comparison again with `compare --record <name>`.
- It does not decide if a historical conclusion is true. A person or an agent reviews that.
- Two cracked releases that share bytes show a shared lineage. They do not show anything about a commercial original that nobody examined.
