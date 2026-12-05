# Promoting a reviewed Git change

This guide covers the host-only `git-review` promotion commands. They move one destination branch to the exact commit an operator approved, at most once per approval, after a fresh check at the promotion boundary. The [promotion journal](GIT_PROMOTION_JOURNAL.md) describes the underlying gate, its records and its guarantees. There is no MCP promotion tool: an agent can propose and plan, but only the trusted host promotes.

## What you need

- **A version 2 proposal.** Its destination is an existing local branch at the same commit as the source HEAD, and every worktree must leave that branch available, including during a paused rebase or bisect. The host creates the plan and proposal with `createGitChangeIntentV2` and `createGitChangeProposalV2`, as in the [persisted-plan binding](GIT_CHANGE_PROPOSAL.md#bind-a-git-proposal-to-a-persisted-plan).
- **An imported, signed approval** for that proposal, from the usual [operator review](GIT_OPERATOR_REVIEW.md) flow: `prepare`, `sign`, `import`. Those commands accept version 2 proposals under a version 2 configuration.
- **Private host state.** On POSIX, the fence's parent directory and the directories holding the approval database, the plan database and the config file must be owned by the current user with mode `0700`. Those files, and any SQLite sidecars, must be single-link regular files with mode `0600`. The plan and approval stores create new databases owner-only, but they never change an existing file: `chmod 600` a database created by an older version, and create the config file and directories privately yourself. The fence checks these on every use, names any path that fails, and never repairs it. On Windows, deploy equivalent private ACLs yourself.
- **Cooperating writers.** Every process that promotes, revokes, checks out branches, adds worktrees, or edits configuration, plans or keys for this repository must use the same fence and approval ledger. The fence is a cooperative latch, not an OS sandbox.

## Version 2 configuration

Git Review Configuration v2 adds two fields to every version 1 field ([schema](../schemas/git-review-config-v2.schema.json)):

```json
{
  "configVersion": 2,
  "destinationMode": "uncheckout_destination",
  "ownership": {
    "kind": "persistent_directory",
    "fencePath": "/trusted/reprogate/fence"
  }
}
```

`fencePath` is absolute and names the latch directory itself, which must not exist while nothing is promoting. It must be outside the repository and its Git metadata, and separate from both databases and their sidecars. A version 1 configuration keeps its exact behavior and cannot promote. Each configuration version accepts only proposals of the same version.

Stop all cooperating writers and recovery processes before upgrading the host. The updated host can read and release an existing `owner.json` fence. Each new acquisition writes its owner record under a fresh token-derived filename. Older binaries treat that layout as occupied and invalid. Upgrade all cooperating processes before resuming promotions.

## Commands

```bash
node dist/src/cli.js git-review promote --config /trusted/review.json --proposal proposal.json --patch change.patch --approval-id <approval-id>
node dist/src/cli.js git-review status  --config /trusted/review.json --attempt-id <attempt-id>
node dist/src/cli.js git-review resume  --config /trusted/review.json --attempt-id <attempt-id>
node dist/src/cli.js git-review recover --config /trusted/review.json --attempt-id <attempt-id> --confirm-quiescent
```

- **`promote`** acquires the fence for a fresh attempt ID, prepares the candidate objects, reserves the approval, and runs the final gate. It prints a JSON summary: `attemptId`, `state`, `reason`, `fence`, the destination, the expected old and candidate commits, and the observed destination. If preparation fails before reservation, the approval remains available and the host attempts to release its fence. An acquisition or preparation error includes the attempted ID.
- **`status`** prints the strict readback of the attempt, its admission and its outcome, or `{"found":false}`.
- **`resume`** runs the gate again for an attempt that is still `prepared`, for example after a moved destination is restored. The fence must still be held by that attempt's own owner. An admitted or resolved attempt is refused.
- **`recover`** is for after a crash or an `indeterminate` result. `--confirm-quiescent` states that you have stopped or reaped every process that might still be promoting; it is your assertion, not something the tool can prove.
  - An admitted attempt with no outcome becomes `indeterminate`.
  - A reserved attempt that was never admitted becomes `failed` (`abandoned`).
  - An existing outcome is kept.
  - Recovery reports `released` when it removes the attempt's own fence. It reports `not_held` for an available fence or a different valid owner. An invalid occupied fence or uncertain release reports `retained`. For an invalid fence, pause cooperating writers, establish child quiescence, preserve the latch and ledger for inspection, and reconcile the journal and destination before an operator restores service.
  - A fence acquired for an attempt that was never reserved is released, and the command reports `"state":"unreserved"`.
  - Recovery never moves, restores or overwrites refs.

| Command             | Exit 0                               | Exit 1                                  | Exit 2 |
| ------------------- | ------------------------------------ | --------------------------------------- | ------ |
| `promote`, `resume` | `confirmed`                          | `failed`, `indeterminate`, or any error | usage  |
| `status`            | attempt found                        | unknown attempt or error                | usage  |
| `recover`           | released or not held by this attempt | retained fence or error                 | usage  |

A recovery of an unreserved attempt with an invalid fence exits 1 and reports the unverified ownership on stderr.

## Reading outcomes

| State           | Meaning                                                                                                                                                                                                                              | Usual fence result       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| `confirmed`     | The destination moved from the expected old commit to the candidate, and the readback was exact.                                                                                                                                     | released                 |
| `failed`        | Rejected at the gate before any Git write, or abandoned by recovery. The approval stays consumed.                                                                                                                                    | released                 |
| `indeterminate` | The write was admitted, but its effect is not proven: a lost compare-and-swap, an error, or a non-exact readback. With reason `not_dispatched`, the gate declined to write after a final authorization, destination or expiry check. | retained until `recover` |
| `prepared`      | Reserved but not resolved: a precheck rejected it, or it was interrupted.                                                                                                                                                            | held by the attempt      |

Check the returned `fence` field separately from the journal state. A confirmed or failed attempt can still have a retained fence when cleanup is uncertain.

A `failed` or `indeterminate` attempt cannot be retried, so get a new approval for a new proposal. After an `indeterminate` result, inspect the destination yourself. The recorded `observedDestinationOid` is an observation, not proof of who moved the ref.

## Effects and limits

- A confirmed promotion moves only the destination ref and appends a reflog entry `reprogate promotion <attemptId>`. The gate creates the destination reflog even when automatic reflog creation is disabled. Candidate preparation can leave unreachable objects. Source HEAD, index and worktree are not written.
- Each newly prepared candidate gets a Git keep file (`objects/pack/pack-<hash>.keep`) naming the attempt. The marker protects its pack through `git gc --prune=now` and `git repack -a -d`. ReproGate tries to remove it after resolution or release of an unreserved fence. A leftover marker retains that pack. Keep it in place while the attempt is `prepared`.
- **Upgrading with a prepared attempt.** A candidate prepared before keep-file support can still be pruned after the upgrade. Finish the attempt with `resume` before running aggressive garbage collection or repacking. If the gate reports `Candidate commit <oid> is missing from the repository`, resuming requires restoring those exact objects. To abandon the attempt, confirm quiescence and use `recover`. A later promotion requires a new proposal and approval.
- The host reauthenticates the approval, plan, policy, trust and candidate under the dispatch writer lock. The approval must still be valid when the host admits the attempt and when it launches the Git ref write. A write launched in time can finish after expiry. If a queued attempt expires before launch, establish quiescence, recover the retained fence, and obtain a fresh approval before trying again. Git and SQLite are not one atomic transaction.
- The claim is scoped to the Git ref, under trusted host configuration, ledger, process, key and clock, and cooperating fence ownership. See the [threat model](THREAT_MODEL.md#final-git-promotion-gate-boundary).
- A resolved promotion can be exported as signed portable evidence and verified offline; see [Portable evidence](#portable-evidence).

## Portable evidence

`export-evidence` writes one resolved attempt as a signed, content-addressed bundle ([schema](../schemas/git-promotion-evidence.schema.json)). `verify-evidence` checks a bundle offline. It needs no configuration, database or secret, only public keys.

```bash
node dist/src/cli.js git-review export-evidence --config /trusted/review.json --attempt-id <attempt-id> > bundle.json
node dist/src/cli.js git-review verify-evidence --bundle bundle.json --trust trust.json --repo /trusted/clone [--patch change.patch]
```

**Export needs a host evidence key.** Add it to the version 2 configuration:

```json
"evidence": { "signingKeyPath": "/trusted/reprogate/evidence-key.pem" }
```

- The key is an unencrypted Ed25519 private key with the same file protections as an operator signing key.
- It must not be an operator key.
- Export requires a resolved attempt. If the host clock is behind the recorded outcome time, retry once it reaches that time.

**What the bundle holds:**

- the signed operator review;
- the attempt, without the host's repository path and fence owner (whose token is a local capability);
- the admission, if there was one, and the outcome;
- a fixed coverage statement: the Git ref transition is `enforced`, the candidate objects are `observed`, and filesystem, process, network and credential effects are `not_covered`.

The patch itself is not included. `manifestDigest` is the SHA-256 of the manifest's canonical JSON. The host signs it under a domain prefix.

**`trust.json` lists the keys the verifier accepts:**

```json
{
  "evidenceTrustVersion": 1,
  "hostKeys": [
    { "keyId": "sha256:...", "publicKeyPem": "-----BEGIN PUBLIC KEY-----\n..." }
  ],
  "review": { "audience": "...", "maxReviewTtlMs": 600000, "operators": [] }
}
```

`review` has the same shape as the configuration's `trust`. A host key that is also an operator key is rejected.

**Checks, in order.** Checking stops at the first failure.

| Check              | What it proves                                                                                                                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest_digest`  | The manifest is unchanged.                                                                                                                                                                            |
| `host_signature`   | A trusted host key signed it.                                                                                                                                                                         |
| `manifest_schema`  | Every record is strict, and the proposal, prepared objects, authority, admission and outcome bind together as the ledger requires.                                                                    |
| `review_links`     | The review is the one the attempt reserved: an approval for this effect, valid at least until the admission deadline.                                                                                 |
| `operator_review`  | The review authenticates under `trust.review` (operator and key enabled, audience, permission for this repository and ref) at the recorded reservation time and, if admitted, at the admission time.  |
| `patch_digest`     | With `--patch`: the patch is the one the proposal names.                                                                                                                                              |
| `repository`       | With `--repo`, a failure here means the verifier could not open the clone or set up its temporary object reader.                                                                                      |
| `candidate_commit` | With `--repo`: the candidate commit's bytes hash to its OID and match the recorded digest, its tree is the staged tree and its only parent is the expected old commit.                                |
| `staged_diff`      | With `--repo`: the diff of the base commit against the candidate tree, computed exactly as staging computes it, hashes to the digest the operator signed. It covers every path, mode and change kind. |
| `patch_applies`    | With `--patch` and `--repo`: applying the patch to the base commit reproduces the staged tree.                                                                                                        |

**Results.** The command exits 0 only for `verified`.

- **`verified`:** every check passed, including the effect checks against `--repo`.
- **`unchecked_effect`:** the authorization and attestation checks passed, but no repository was given.
- **`not_promoted`:** the outcome is `failed`: the gate rejected the attempt before any write, or recovery abandoned it. Signatures and links are still checked.
- **`indeterminate`:** the outcome is `indeterminate`: the write was admitted but its effect is not proven. Signatures and links are still checked.
- **`failed`:** a check failed. The report names it.

### Check the release you expect

A bundle proves what one promotion did, not that it is the promotion you are about to ship. A bundle for another branch or an older commit can pass every check above. The expected release is an additional check on otherwise valid evidence: give the verifier the release you expect, taken from your own trusted source and never from the bundle:

```bash
node dist/src/cli.js git-review verify-evidence --bundle bundle.json --trust trust.json --repo . \
  --expect-repository-id example/repository \
  --expect-ref refs/heads/release \
  --expect-commit "$(git rev-parse HEAD)"
```

- The three `--expect-*` options go together, and need `--repo`: an expected release can only be `verified`, never `unchecked_effect`.
- `--expect-ref` is the full ref name. `--expect-commit` is the full lowercase commit ID; an abbreviated one is refused.
- The `expected_release` check runs straight after the signature and schema checks. A mismatch fails the bundle even when its outcome is `failed` or `indeterminate`, and the detail names every field that differs.
- A matching `failed` or `indeterminate` bundle still exits 1.

In a release job, take the expected commit from the checkout being released, and the trust policy from a place the evidence producer cannot write. If one job supplies both `bundle.json` and `trust.json`, it also chooses which host and operator keys the verifier accepts. Here the policy is committed in the protected release branch, and only the bundle comes from the evidence artifact:

```yaml
- uses: actions/checkout@v5
  with:
    ref: release
    fetch-depth: 0
- run: |
    node dist/src/cli.js git-review verify-evidence \
      --bundle evidence/bundle.json --trust .reprogate/promotion-trust.json --repo . \
      --expect-repository-id example/repository \
      --expect-ref refs/heads/release \
      --expect-commit "$(git rev-parse HEAD)"
```

This binds the bundle to the commit the job builds. It still does not read the live destination ref on the host, and the job's checkout is only as trustworthy as the source it fetched from.

`--repo` must be a clone you trust; any clone that has the objects works, including one that only fetched them. The effect checks run in an empty disposable repository that borrows that clone's object store through Git alternates, so the clone's working tree, attributes, index and configuration never take part.

What a `verified` result does not cover:

- **The live destination ref.** It is not read. The claim that the ref moved rests on the host's signed outcome. A destination that moved after promotion is not evidence against it.
- **Trust at the time.** Operator keys and permissions are checked against your current `trust.json`, not the trust in force at promotion.
- **Revocation.** The bundle holds no revocation list; that the approval was unrevoked at admission is the host's attestation.
- **Path privacy.** The proposal's workspace digests are unsalted SHA-256 hashes of absolute host paths, so they can confirm a guessed path.

Review and evidence file readers require valid UTF-8 JSON with unique member names within each object. Names are compared after JSON escape decoding. Integrations passing decoded objects to library verification must enforce this rule when reading the original bytes.
