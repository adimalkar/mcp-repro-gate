import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as z from "zod/v4";

import { canonicalJson } from "./canonical-json.js";
import type { GitApprovalAuthority } from "./git-approval-store.js";
import { digestSchema } from "./git-change-contract.js";
import type { GitChangeProposal } from "./git-change-proposal.js";
import { digestCanonical, sha256 } from "./digest.js";
import {
  authenticateGitOperatorReview,
  gitOperatorKeyId,
  gitOperatorReviewDigest,
  parseGitOperatorReview,
  parseGitOperatorReviewTrust,
  PUBLIC_PEM_PATTERN,
  signatureSchema,
  type GitOperatorReviewV1,
} from "./git-operator-review.js";
import {
  gitPromotionAttemptEvidence,
  parseGitPromotionAttemptEvidence,
  parseGitPromotionRecords,
  type GitPromotionAdmissionV1,
  type GitPromotionAttemptEvidenceV1,
  type GitPromotionOutcomeV1,
  type GitPromotionStatusV1,
  type ImmutablePromotion,
} from "./git-promotion-contract.js";
import { removeScratch, runGit } from "./git-runner.js";
import type { Digest } from "./types.js";

/**
 * What a promotion bundle's claim covers. The Git ref transition is enforced
 * by the gate's compare-and-swap; the candidate objects are observed; no
 * other effect of the agent or the host is covered.
 */
export const GIT_PROMOTION_EVIDENCE_COVERAGE = Object.freeze({
  gitRef: "enforced",
  candidateObjects: "observed",
  filesystem: "not_covered",
  process: "not_covered",
  network: "not_covered",
  credentials: "not_covered",
} as const);

const SIGNATURE_DOMAIN = "reprogate.git-promotion-evidence.v1\n";
const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
const timestampSchema = z.iso.datetime({ offset: false, precision: 3 });

export interface GitPromotionEvidenceManifestV1 {
  manifestVersion: 1;
  attemptId: string;
  repositoryId: string;
  destinationRef: string;
  review: GitOperatorReviewV1;
  attempt: ImmutablePromotion<GitPromotionAttemptEvidenceV1>;
  admission?: GitPromotionAdmissionV1;
  outcome: GitPromotionOutcomeV1;
  coverage: typeof GIT_PROMOTION_EVIDENCE_COVERAGE;
  exportedAt: string;
  hostKeyId: Digest;
}

export interface GitPromotionEvidenceV1 {
  bundleVersion: 1;
  manifest: GitPromotionEvidenceManifestV1;
  manifestDigest: Digest;
  signature: { algorithm: "ed25519"; value: string };
}

function signedBytes(manifestDigest: Digest): Buffer {
  return Buffer.from(`${SIGNATURE_DOMAIN}${manifestDigest}`);
}

/**
 * Build and sign a bundle for one resolved promotion. The host signs only
 * records already in its ledger; the signature attests what that ledger
 * holds, not an independent observation.
 */
export function exportGitPromotionEvidence(input: {
  status: ImmutablePromotion<GitPromotionStatusV1>;
  review: GitOperatorReviewV1;
  signingKey: KeyObject;
  exportedAt?: Date;
}): GitPromotionEvidenceV1 {
  const { status, signingKey } = input;
  if (status.outcome === undefined)
    throw new Error("Only a resolved promotion attempt can be exported");
  if (
    signingKey.type !== "private" ||
    signingKey.asymmetricKeyType !== "ed25519"
  )
    throw new Error("Evidence signing key must be an Ed25519 private key");
  const review = parseGitOperatorReview(input.review);
  if (gitOperatorReviewDigest(review.payload) !== status.attempt.reviewDigest)
    throw new Error("Review does not belong to this promotion attempt");
  const attempt = gitPromotionAttemptEvidence(status.attempt);
  const exportedAt = (input.exportedAt ?? new Date()).toISOString();
  if (
    !timestampSchema.safeParse(exportedAt).success ||
    Date.parse(exportedAt) < Date.parse(status.outcome.decidedAt)
  )
    throw new Error(
      "Evidence export requires a valid time on or after the recorded outcome",
    );
  const manifest: GitPromotionEvidenceManifestV1 = {
    manifestVersion: 1,
    attemptId: attempt.attemptId,
    repositoryId: attempt.proposal.repositoryId,
    destinationRef: attempt.authority.destinationRef,
    review,
    attempt,
    ...(status.admission === undefined ? {} : { admission: status.admission }),
    outcome: status.outcome,
    coverage: GIT_PROMOTION_EVIDENCE_COVERAGE,
    exportedAt,
    hostKeyId: gitOperatorKeyId(createPublicKey(signingKey)),
  };
  const manifestDigest = digestCanonical(manifest);
  return {
    bundleVersion: 1,
    manifest,
    manifestDigest,
    signature: {
      algorithm: "ed25519",
      value: sign(null, signedBytes(manifestDigest), signingKey).toString(
        "base64url",
      ),
    },
  };
}

const trustSchema = z.strictObject({
  evidenceTrustVersion: z.literal(1),
  hostKeys: z
    .array(
      z.strictObject({
        keyId: digestSchema,
        publicKeyPem: z.string().max(4096).regex(PUBLIC_PEM_PATTERN),
      }),
    )
    .min(1)
    .max(64),
  review: z.unknown(),
});

/** Public keys a verifier accepts: host evidence keys and operator trust. */
export type GitPromotionEvidenceTrustV1 = z.infer<typeof trustSchema>;

function parseTrust(value: unknown) {
  const trust = trustSchema.parse(value);
  const review = parseGitOperatorReviewTrust(trust.review);
  const operatorKeys = new Set(
    review.operators.flatMap((operator) =>
      operator.keys.map((key) => key.keyId),
    ),
  );
  const hostKeys = new Map<string, KeyObject>();
  for (const key of trust.hostKeys) {
    const publicKey = createPublicKey(key.publicKeyPem);
    if (
      publicKey.asymmetricKeyType !== "ed25519" ||
      gitOperatorKeyId(publicKey) !== key.keyId ||
      hostKeys.has(key.keyId) ||
      operatorKeys.has(key.keyId)
    )
      throw new Error(
        "Evidence trust host keys must be distinct Ed25519 keys, matching their key IDs, and not operator keys",
      );
    hostKeys.set(key.keyId, publicKey);
  }
  return { review: trust.review, hostKeys };
}

const manifestSchema = z.strictObject({
  manifestVersion: z.literal(1),
  attemptId: z.string(),
  repositoryId: z.string(),
  destinationRef: z.string(),
  review: z.unknown(),
  attempt: z.unknown(),
  admission: z.unknown().optional(),
  outcome: z.unknown(),
  coverage: z.unknown(),
  exportedAt: timestampSchema,
  hostKeyId: digestSchema,
});
const bundleSchema = z.strictObject({
  bundleVersion: z.literal(1),
  manifest: z.unknown(),
  manifestDigest: digestSchema,
  signature: z.strictObject({
    algorithm: z.literal("ed25519"),
    value: signatureSchema,
  }),
});
// Keys JSON.parse keeps as own properties but object schemas may drop.
const PROTOTYPE_KEYS = ["__proto__", "constructor", "prototype"];

export type GitPromotionEvidenceResult =
  "verified" | "unchecked_effect" | "not_promoted" | "indeterminate" | "failed";

export interface GitPromotionEvidenceCheck {
  check: string;
  ok: boolean;
  detail?: string;
}

export interface GitPromotionEvidenceReport {
  result: GitPromotionEvidenceResult;
  manifestDigest?: Digest;
  attemptId?: string;
  outcome?: GitPromotionOutcomeV1["state"];
  checks: GitPromotionEvidenceCheck[];
}

/**
 * The release a caller expects a bundle to describe, from its own trusted
 * source (for example a release job's repository, branch and checked-out
 * commit), never from the bundle. Supplying it also requires the Git object
 * checks, so `unchecked_effect` cannot satisfy an expectation.
 */
export interface GitPromotionExpectedRelease {
  repositoryId: string;
  destinationRef: string;
  candidateCommitOid: string;
}

export interface GitPromotionEvidenceOptions {
  repositoryPath?: string;
  patch?: Uint8Array;
  expected?: GitPromotionExpectedRelease;
}

const EXPECTED_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

// Every way the expectation is malformed or the bundle differs from it.
function expectedReleaseProblems(
  expected: Record<keyof GitPromotionExpectedRelease, unknown>,
  actual: GitPromotionExpectedRelease,
  repositoryPath: string | undefined,
): string[] {
  const { repositoryId, destinationRef, candidateCommitOid } = expected;
  if (
    typeof repositoryId !== "string" ||
    repositoryId.length === 0 ||
    typeof destinationRef !== "string" ||
    !destinationRef.startsWith("refs/") ||
    typeof candidateCommitOid !== "string" ||
    !EXPECTED_OID.test(candidateCommitOid)
  )
    return [
      "expected release needs a repository ID, a full ref name starting with refs/, and a full lowercase commit ID",
    ];
  const problems: string[] = [];
  const fields = [
    "repositoryId",
    "destinationRef",
    "candidateCommitOid",
  ] as const;
  for (const field of fields)
    if (expected[field] !== actual[field])
      problems.push(
        `${field} is ${JSON.stringify(actual[field])}, expected ${JSON.stringify(expected[field])}`,
      );
  if (repositoryPath === undefined)
    problems.push("an expected release needs a repository to check objects");
  return problems;
}

type GitObjectReader = (args: string[], input?: Uint8Array) => Buffer;

class CheckFailed extends Error {}

/**
 * Verify a promotion bundle offline with public keys only. Checks stop at
 * the first failure. The effect checks run in a disposable repository that
 * borrows the trusted repository's object store, so no working tree,
 * attributes or repository configuration of that clone is involved.
 */
export function verifyGitPromotionEvidence(
  bundleInput: unknown,
  trustValue: unknown,
  options: GitPromotionEvidenceOptions = {},
): GitPromotionEvidenceReport {
  const checks: GitPromotionEvidenceCheck[] = [];
  const report: GitPromotionEvidenceReport = { result: "failed", checks };
  const check = (name: string, ok: boolean, detail?: string) => {
    checks.push({
      check: name,
      ok,
      ...(detail === undefined ? {} : { detail }),
    });
    if (!ok) throw new CheckFailed(name);
  };
  const attemptTo = <T>(name: string, run: () => T): T => {
    try {
      return run();
    } catch (error) {
      if (error instanceof CheckFailed) throw error;
      check(name, false, error instanceof Error ? error.message : undefined);
      throw new CheckFailed(name);
    }
  };
  try {
    // Read each caller option once, so a check and the work it guards
    // always see the same value.
    const { repositoryPath, patch, expected } = attemptTo("options", () => {
      // JavaScript callers can pass anything; check what was given.
      const { repositoryPath, patch, expected } = options as Record<
        keyof GitPromotionEvidenceOptions,
        unknown
      >;
      if (repositoryPath !== undefined && typeof repositoryPath !== "string")
        throw new Error("repositoryPath must be a string");
      if (patch !== undefined && !(patch instanceof Uint8Array))
        throw new Error("patch must be bytes");
      if (
        expected !== undefined &&
        (expected === null || typeof expected !== "object")
      )
        throw new Error("expected must be an object");
      return {
        repositoryPath,
        patch: patch === undefined ? undefined : Buffer.from(patch),
        expected:
          expected === undefined
            ? undefined
            : {
                repositoryId: Reflect.get(expected, "repositoryId") as unknown,
                destinationRef: Reflect.get(
                  expected,
                  "destinationRef",
                ) as unknown,
                candidateCommitOid: Reflect.get(
                  expected,
                  "candidateCommitOid",
                ) as unknown,
              },
      };
    });
    const trust = attemptTo("trust", () =>
      parseTrust(plainSnapshot(trustValue)),
    );
    const parsed = attemptTo("bundle_schema", () => {
      // Every later check, including the signature, reads this one inert
      // copy: never a getter or proxy that could change between reads.
      const bundle = plainSnapshot(bundleInput);
      const b = bundleSchema.parse(bundle);
      const manifest = b.manifest;
      if (
        manifest === null ||
        typeof manifest !== "object" ||
        Array.isArray(manifest) ||
        PROTOTYPE_KEYS.some((key) => Object.hasOwn(manifest, key))
      )
        throw new Error("Manifest must be a plain object");
      return { ...b, manifest: manifest as Record<string, unknown> };
    });
    report.manifestDigest = parsed.manifestDigest;
    // The digest covers the manifest exactly as received, not a parsed copy.
    check(
      "manifest_digest",
      attemptTo(
        "manifest_digest",
        () => digestCanonical(parsed.manifest) === parsed.manifestDigest,
      ),
    );
    const hostKey = trust.hostKeys.get(String(parsed.manifest.hostKeyId));
    check(
      "host_signature",
      hostKey !== undefined &&
        verify(
          null,
          signedBytes(parsed.manifestDigest),
          hostKey,
          Buffer.from(parsed.signature.value, "base64url"),
        ),
      hostKey === undefined ? "host key is not trusted" : undefined,
    );

    const manifest = attemptTo("manifest_schema", () => {
      const m = manifestSchema.parse(parsed.manifest);
      const attempt = parseGitPromotionAttemptEvidence(m.attempt);
      const review = parseGitOperatorReview(m.review);
      const { admission, outcome } = parseGitPromotionRecords(
        attempt,
        m.admission === undefined ? null : canonicalJson(m.admission),
        canonicalJson(m.outcome),
      );
      if (outcome === undefined) throw new Error("Bundle has no outcome");
      if (
        canonicalJson(m.coverage) !==
        canonicalJson(GIT_PROMOTION_EVIDENCE_COVERAGE)
      )
        throw new Error("Unexpected coverage statement");
      if (
        m.attemptId !== attempt.attemptId ||
        m.repositoryId !== attempt.proposal.repositoryId ||
        m.destinationRef !== attempt.authority.destinationRef ||
        Date.parse(m.exportedAt) < Date.parse(outcome.decidedAt)
      )
        throw new Error("Manifest header does not match its records");
      return { ...m, attempt, review, admission, outcome };
    });
    report.attemptId = manifest.attemptId;
    report.outcome = manifest.outcome.state;
    const { attempt, review, admission, outcome } = manifest;
    if (expected !== undefined) {
      const problems = expectedReleaseProblems(
        expected,
        {
          repositoryId: manifest.repositoryId,
          destinationRef: manifest.destinationRef,
          candidateCommitOid: attempt.prepared.candidateCommitOid,
        },
        repositoryPath,
      );
      check(
        "expected_release",
        problems.length === 0,
        problems.length === 0 ? undefined : problems.join("; "),
      );
    }

    check(
      "review_links",
      gitOperatorReviewDigest(review.payload) === attempt.reviewDigest &&
        review.payload.decision === "approve" &&
        // The reservation's deadline never outlives the approval.
        Date.parse(attempt.admissionDeadline) <=
          Date.parse(review.payload.expiresAt),
    );
    // The review must have been valid when the host reserved the attempt
    // and, if it was admitted, at the admission the host recorded.
    const times = [
      attempt.reservedAt,
      ...(admission === undefined ? [] : [admission.admittedAt]),
    ];
    check(
      "operator_review",
      times.every(
        (time) =>
          authenticateGitOperatorReview(
            review,
            // The verifier only reads these frozen snapshots.
            attempt.proposal as GitChangeProposal,
            attempt.authority as GitApprovalAuthority,
            attempt.effectDigest,
            trust.review,
            Date.parse(time),
          ) !== undefined,
      ),
    );

    if (outcome.state !== "confirmed") {
      report.result =
        outcome.state === "failed" ? "not_promoted" : "indeterminate";
      return report;
    }
    if (patch !== undefined)
      check("patch_digest", sha256(patch) === attempt.proposal.patchDigest);
    if (repositoryPath === undefined) {
      // A patch digest alone says nothing about the resulting commit.
      report.result = "unchecked_effect";
      return report;
    }
    const prepared = attempt.prepared;
    const verifyObjects = (git: GitObjectReader): void => {
      attemptTo("candidate_commit", () => {
        const raw = git(["cat-file", "commit", prepared.candidateCommitOid]);
        const header = raw.toString("utf8").split("\n\n", 1)[0] ?? "";
        const parents = header
          .split("\n")
          .filter((line) => line.startsWith("parent "));
        const rehashed = git(["hash-object", "-t", "commit", "--stdin"], raw)
          .toString("utf8")
          .trim();
        if (
          rehashed !== prepared.candidateCommitOid ||
          sha256(raw) !== prepared.hostCommitMetadataDigest ||
          !header.startsWith(`tree ${prepared.candidateTreeOid}\n`) ||
          parents.length !== 1 ||
          parents[0] !== `parent ${prepared.expectedOldOid}`
        )
          throw new Error(
            "Candidate commit is not the staged tree on the expected parent",
          );
        checks.push({ check: "candidate_commit", ok: true });
      });
      attemptTo("staged_diff", () => {
        // Exactly the staging computation: the candidate tree in an index,
        // diffed against the base commit.
        git(["read-tree", prepared.candidateTreeOid]);
        // write-tree re-hashes the tree read from the borrowed objects.
        if (
          git(["write-tree"]).toString("utf8").trim() !==
          prepared.candidateTreeOid
        )
          throw new Error("Candidate tree objects do not hash to their OID");
        const diff = git([
          "diff",
          "--cached",
          "--binary",
          "--no-ext-diff",
          "--no-textconv",
          prepared.baseCommit,
          "--",
        ]);
        if (sha256(diff) !== prepared.staged.stagedPatchDigest)
          throw new Error("Diff does not match the staged patch digest");
        checks.push({ check: "staged_diff", ok: true });
      });
      if (patch !== undefined)
        attemptTo("patch_applies", () => {
          git(["read-tree", prepared.baseCommit]);
          git(["apply", "--cached", "--binary", "-"], patch);
          const tree = git(["write-tree"]).toString("utf8").trim();
          if (tree !== prepared.candidateTreeOid)
            throw new Error("Patch does not reproduce the staged tree");
          checks.push({ check: "patch_applies", ok: true });
        });
    };
    attemptTo("repository", () => {
      withBorrowedObjects(repositoryPath, verifyObjects);
    });
    report.result = "verified";
    return report;
  } catch (error) {
    if (!(error instanceof CheckFailed)) throw error;
    report.result = "failed";
    return report;
  }
}

// Plain JSON data, read once and bounded, as the CLI's file reader gives.
function plainSnapshot(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (typeof text !== "string") throw new Error("Input is not JSON data");
  if (Buffer.byteLength(text) > MAX_BUNDLE_BYTES)
    throw new Error("Input is too large");
  return JSON.parse(text) as unknown;
}

/**
 * Run with an empty disposable repository that borrows the trusted
 * repository's objects through alternates: every object is visible, but no
 * working tree, attributes, index or repository configuration of the trusted
 * clone takes part.
 */
function withBorrowedObjects(
  repositoryPath: string,
  run: (git: GitObjectReader) => void,
): void {
  const root = realpathSync.native(repositoryPath);
  const common = runGit([
    "-C",
    root,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ])
    .toString("utf8")
    .replace(/\n$/u, "");
  if (common.includes("\n") || common !== common.trim())
    throw new Error("Unsupported repository path for evidence checks");
  const format = runGit(["-C", root, "rev-parse", "--show-object-format"])
    .toString("utf8")
    .trim();
  if (format !== "sha1" && format !== "sha256")
    throw new Error("Unsupported Git object format");
  const scratch = mkdtempSync(join(tmpdir(), "reprogate-evidence-"));
  try {
    const repo = join(scratch, "repo");
    runGit(["init", "--quiet", `--object-format=${format}`, "--", repo]);
    writeFileSync(
      join(repo, ".git", "objects", "info", "alternates"),
      `${join(common, "objects")}\n`,
    );
    // Commit-graph files are caches; read trees from the objects themselves.
    run((args, input) =>
      runGit(["-C", repo, "-c", "core.commitGraph=false", ...args], input),
    );
  } finally {
    removeScratch(scratch);
  }
}
