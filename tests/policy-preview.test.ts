import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";

import { createActionEnvelope } from "../src/envelope.js";
import { SqliteExecutionStore } from "../src/execution-store.js";
import { createHeldApproval } from "../src/held-approval.js";
import { ReproGateKernel, type PlannedAction } from "../src/kernel.js";
import { evaluatePolicy } from "../src/policy.js";
import {
  parsePolicyPreviewCases,
  previewPolicyChange,
  type PolicyPreviewReport,
} from "../src/policy-preview.js";
import { runPolicyPreviewCli } from "../src/policy-preview-cli.js";
import type { CatalogTool, PolicyV1 } from "../src/types.js";

const artifactDigest = `sha256:${"a".repeat(64)}` as const;
const capabilitySecret = "preview-capability-secret-at-least-32-bytes";
// A raw argument value that must never reach a report or an error.
const SECRET = "raw-argument-value-7f3d9c";

const tool = (
  toolRef: string,
  toolName: string,
  effects: CatalogTool["effects"],
): CatalogTool => ({
  toolRef,
  serverRef: "backend",
  toolName,
  description: toolRef,
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
  },
  effects,
  artifactDigest,
});

const catalog: CatalogTool[] = [
  tool("code.search", "search", ["local_read"]),
  tool("code.write", "write", ["local_write"]),
  tool("web.fetch", "fetch", ["network_read"]),
  tool("release.publish", "publish", ["local_read", "network_write"]),
];

const current: PolicyV1 = {
  version: 1,
  defaults: {
    local_read: "allow",
    local_write: "approval_required",
    process_exec: "approval_required",
    network_read: "approval_required",
    network_write: "deny",
    credential_use: "deny",
    destructive: "deny",
  },
  rules: [
    {
      id: "publish-needs-a-person",
      priority: 10,
      match: { toolRef: "release.publish", effect: "network_write" },
      decision: "approval_required",
      reason: "Publishing needs a person",
    },
  ],
};

const withRules = (
  policy: PolicyV1,
  ...rules: PolicyV1["rules"]
): PolicyV1 => ({ ...policy, rules: [...policy.rules, ...rules] });

function plan(policy: PolicyV1, toolRef: string): PlannedAction {
  return new ReproGateKernel(catalog, policy).plan({
    toolRef,
    arguments: { query: SECRET },
    principal: { host: "test-host", subject: "someone", source: "unknown" },
  });
}

function preview(candidate: PolicyV1, cases: unknown[]): PolicyPreviewReport {
  return previewPolicyChange({
    catalog,
    current,
    candidate,
    cases: { previewVersion: 1, cases },
  });
}

test("a change for another tool keeps decisions but invalidates every current plan", () => {
  const candidate = withRules(current, {
    id: "fetch-docs",
    priority: 5,
    match: { toolRef: "web.fetch" },
    decision: "allow",
    reason: "Documentation fetches are routine",
  });
  const write = plan(current, "code.write");
  const search = plan(current, "code.search");
  const report = preview(candidate, [
    { id: "write", toolRef: "code.write" },
    { id: "write-plan", envelope: write.envelope },
    { id: "search-plan", envelope: search.envelope },
  ]);

  assert.equal(report.policyDigest.changed, true);
  assert.equal(report.policyDigest.current, write.policy.policyDigest);
  assert.deepEqual(report.summary.decisions, {
    same: 3,
    widened: 0,
    narrowed: 0,
    undetermined: 0,
    newDenials: 0,
  });
  assert.deepEqual(report.decisions[0], {
    id: "write",
    toolRefs: ["code.write"],
    current: "approval_required",
    candidate: "approval_required",
    change: "same",
    effects: [
      {
        effect: "local_write",
        current: {
          decision: "approval_required",
          ruleId: "default:local_write",
        },
        candidate: {
          decision: "approval_required",
          ruleId: "default:local_write",
        },
      },
    ],
  });
  // Unchanged decisions, yet both plans and anything approved against them
  // stop working: the digest each one bound has changed.
  assert.deepEqual(report.plans, [
    {
      id: "write-plan",
      actionId: write.envelope.actionId,
      status: "invalidated",
    },
    {
      id: "search-plan",
      actionId: search.envelope.actionId,
      status: "invalidated",
    },
  ]);
  assert.deepEqual(report.summary.plans, {
    checked: 2,
    unchanged: 0,
    invalidated: 2,
    undetermined: 0,
  });
});

test("a candidate with the same canonical policy invalidates nothing", () => {
  // Same policy, other key order: the digest is canonical.
  const reordered = JSON.parse(
    JSON.stringify({
      rules: current.rules,
      defaults: current.defaults,
      version: 1,
    }),
  ) as PolicyV1;
  const write = plan(current, "code.write");
  const report = preview(reordered, [
    { id: "write-plan", envelope: write.envelope },
  ]);
  assert.equal(report.policyDigest.changed, false);
  assert.equal(report.plans[0]?.status, "unchanged");
  assert.equal(report.decisions[0]?.change, "same");
});

test("a new denial and a widened allowance are reported with their rules", () => {
  const candidate = withRules(
    current,
    {
      id: "no-writes",
      priority: 20,
      match: { toolRef: "code.write" },
      decision: "deny",
      reason: "Freeze",
    },
    {
      id: "publish-freely",
      priority: 20,
      match: { toolRef: "release.publish", effect: "network_write" },
      decision: "allow",
      reason: "Trusted publisher",
    },
  );
  const publish = plan(current, "release.publish");
  const report = preview(candidate, [
    { id: "write", toolRef: "code.write" },
    { id: "publish", toolRef: "release.publish" },
    { id: "publish-plan", envelope: publish.envelope },
  ]);

  assert.deepEqual(
    report.decisions.map(({ id, current, candidate, change }) => ({
      id,
      current,
      candidate,
      change,
    })),
    [
      {
        id: "write",
        current: "approval_required",
        candidate: "deny",
        change: "narrowed",
      },
      {
        id: "publish",
        current: "approval_required",
        candidate: "allow",
        change: "widened",
      },
      {
        id: "publish-plan",
        current: "approval_required",
        candidate: "allow",
        change: "widened",
      },
    ],
  );
  assert.equal(report.summary.decisions.newDenials, 1);
  assert.equal(report.summary.decisions.widened, 2);
  assert.deepEqual(report.decisions[1]?.effects, [
    {
      effect: "local_read",
      current: { decision: "allow", ruleId: "default:local_read" },
      candidate: { decision: "allow", ruleId: "default:local_read" },
    },
    {
      effect: "network_write",
      current: {
        decision: "approval_required",
        ruleId: "publish-needs-a-person",
      },
      candidate: { decision: "allow", ruleId: "publish-freely" },
    },
  ]);
  // A widened decision still needs a new plan: the old one is invalidated.
  assert.equal(report.plans[0]?.status, "invalidated");
});

test("cases the preview cannot decide are reported, not guessed", () => {
  const ambiguous = withRules(
    current,
    {
      id: "fetch-a",
      priority: 7,
      match: { toolRef: "web.fetch" },
      decision: "allow",
      reason: "a",
    },
    {
      id: "fetch-b",
      priority: 7,
      match: { effect: "network_read" },
      decision: "deny",
      reason: "b",
    },
  );
  const fetch = plan(current, "web.fetch");
  const tampered = { ...fetch.envelope, runId: "another-run" };
  const stale = plan(withRules(current), "code.write");
  const otherPolicy = plan(
    { ...current, defaults: { ...current.defaults, destructive: "allow" } },
    "code.write",
  );
  const unsigned: Partial<typeof fetch.envelope> = { ...fetch.envelope };
  delete unsigned.actionId;
  const unknownTool = createActionEnvelope({
    ...(unsigned as Omit<typeof fetch.envelope, "actionId">),
    tool: { ...fetch.envelope.tool, toolName: "removed" },
  });
  const report = preview(ambiguous, [
    { id: "missing", toolRef: "no.such.tool" },
    { id: "fetch", toolRef: "web.fetch" },
    { id: "fetch-plan", envelope: fetch.envelope },
    { id: "tampered", envelope: tampered },
    { id: "other-policy", envelope: otherPolicy.envelope },
    { id: "removed-tool", envelope: unknownTool },
    { id: "same-policy", envelope: stale.envelope },
  ]);

  assert.deepEqual(
    report.decisions.map(({ id, change, reason }) => ({ id, change, reason })),
    [
      { id: "missing", change: "undetermined", reason: "unknown_tool" },
      {
        id: "fetch",
        change: "undetermined",
        reason: "candidate_policy_ambiguous",
      },
      {
        id: "fetch-plan",
        change: "undetermined",
        reason: "candidate_policy_ambiguous",
      },
      {
        id: "tampered",
        change: "undetermined",
        reason: "envelope_digest_mismatch",
      },
      {
        id: "other-policy",
        change: "undetermined",
        reason: "planned_under_other_policy",
      },
      {
        id: "removed-tool",
        change: "undetermined",
        reason: "plan_tool_not_in_catalog",
      },
      { id: "same-policy", change: "same", reason: undefined },
    ],
  );
  // The plan for an ambiguous tool is still invalidated: it is current now
  // and the candidate changes the digest it bound.
  assert.deepEqual(
    report.plans.map(({ id, status, reason }) => ({ id, status, reason })),
    [
      { id: "fetch-plan", status: "invalidated", reason: undefined },
      {
        id: "tampered",
        status: "undetermined",
        reason: "envelope_digest_mismatch",
      },
      {
        id: "other-policy",
        status: "undetermined",
        reason: "planned_under_other_policy",
      },
      {
        id: "removed-tool",
        status: "undetermined",
        reason: "plan_tool_not_in_catalog",
      },
      { id: "same-policy", status: "invalidated", reason: undefined },
    ],
  );
  assert.equal(report.summary.decisions.undetermined, 6);
  assert.equal(report.summary.plans.undetermined, 3);

  // An ambiguous current policy is attributed to the current side.
  const fromAmbiguous = previewPolicyChange({
    catalog,
    current: ambiguous,
    candidate: current,
    cases: {
      previewVersion: 1,
      cases: [{ id: "fetch", toolRef: "web.fetch" }],
    },
  });
  assert.deepEqual(
    {
      ...fromAmbiguous.decisions[0],
      effects: undefined,
    },
    {
      id: "fetch",
      toolRefs: ["web.fetch"],
      current: null,
      candidate: "approval_required",
      change: "undetermined",
      reason: "current_policy_ambiguous",
      effects: undefined,
    },
  );
});

test("aliases of one plan that the candidate splits are undetermined", () => {
  const aliases = [
    ...catalog,
    {
      ...tool("code.search", "search", ["local_read"]),
      toolRef: "alias.search",
    },
  ];
  const search = new ReproGateKernel(aliases, current).plan({
    toolRef: "code.search",
    arguments: {},
  });
  const candidate = withRules(current, {
    id: "alias-denied",
    priority: 9,
    match: { toolRef: "alias.search" },
    decision: "deny",
    reason: "Retired alias",
  });
  const report = previewPolicyChange({
    catalog: aliases,
    current,
    candidate,
    cases: {
      previewVersion: 1,
      cases: [{ id: "search-plan", envelope: search.envelope }],
    },
  });
  assert.deepEqual(report.decisions[0], {
    id: "search-plan",
    toolRefs: ["alias.search", "code.search"],
    current: "allow",
    candidate: null,
    change: "undetermined",
    reason: "candidate_aliases_disagree",
  });
  assert.equal(report.plans[0]?.status, "invalidated");
});

test("preview decisions agree with the kernel for every tool and plan", () => {
  const candidates: PolicyV1[] = [
    current,
    withRules(current, {
      id: "deny-writes",
      priority: 3,
      match: { effect: "local_write" },
      decision: "deny",
      reason: "x",
    }),
    { ...current, defaults: { ...current.defaults, network_read: "allow" } },
  ];
  const plans = catalog.map((item) => plan(current, item.toolRef));
  for (const candidate of candidates) {
    const report = preview(candidate, [
      ...catalog.map((item) => ({
        id: `t-${item.toolName}`,
        toolRef: item.toolRef,
      })),
      ...plans.map((item, index) => ({
        id: `p-${String(index)}`,
        envelope: item.envelope,
      })),
    ]);
    const live = new ReproGateKernel(catalog, candidate);
    for (const [index, item] of catalog.entries()) {
      const fresh = evaluatePolicy(candidate, item.toolRef, item.effects);
      assert.equal(report.decisions[index]?.candidate, fresh.decision);
      const planned = plans[index];
      assert.ok(planned);
      const planEntry = report.plans[index];
      // Invalidated exactly when the live kernel no longer honours the plan.
      assert.equal(
        planEntry?.status === "invalidated",
        live.currentDecision(planned.envelope) === undefined,
      );
      assert.equal(
        report.decisions[catalog.length + index]?.candidate,
        live.plan({ toolRef: item.toolRef, arguments: {} }).policy.decision,
      );
    }
  }
});

test("cases refuse raw arguments and reports carry none", () => {
  const write = plan(current, "code.write");
  const report = JSON.stringify(
    preview(current, [{ id: "write-plan", envelope: write.envelope }]),
  );
  assert.doesNotMatch(report, new RegExp(SECRET, "u"));
  assert.doesNotMatch(report, /someone|test-host/u);

  for (const cases of [
    [{ id: "with-args", toolRef: "code.write", arguments: { query: SECRET } }],
    [
      {
        id: "with-args",
        envelope: { ...write.envelope, arguments: { query: SECRET } },
      },
    ],
    [{ id: SECRET.repeat(10), toolRef: "code.write" }],
    [
      { id: "same", toolRef: "code.write" },
      { id: "same", toolRef: "code.search" },
    ],
  ])
    assert.throws(
      () => preview(current, cases),
      (error: Error) =>
        /^Cases (are|is) invalid/u.test(error.message) &&
        !error.message.includes(SECRET),
    );
  assert.throws(
    () => parsePolicyPreviewCases({ previewVersion: 1, cases: [] }),
    /Cases is invalid: cases: too_small/u,
  );
  assert.throws(
    () =>
      previewPolicyChange({
        catalog,
        current,
        candidate: { ...current, defaults: { local_read: SECRET } },
        cases: {
          previewVersion: 1,
          cases: [{ id: "a", toolRef: "code.write" }],
        },
      }),
    (error: Error) =>
      error.message.startsWith("Candidate policy is invalid") &&
      !error.message.includes(SECRET),
  );
});

test("the cases JSON schema accepts and refuses what the parser does", () => {
  const read = (name: string) =>
    JSON.parse(
      readFileSync(
        fileURLToPath(new URL(`../../schemas/${name}`, import.meta.url)),
        "utf8",
      ),
    ) as object;
  const ajv = new Ajv2020({ strict: true, validateFormats: false });
  ajv.addSchema(read("action-envelope.schema.json"));
  const validate = ajv.compile(read("policy-preview-cases.schema.json"));
  const envelope = plan(current, "code.write").envelope;
  const documents: [unknown, boolean][] = [
    [{ previewVersion: 1, cases: [{ id: "a", toolRef: "code.write" }] }, true],
    [{ previewVersion: 1, cases: [{ id: "a", envelope }] }, true],
    [{ previewVersion: 1, cases: [] }, false],
    [{ previewVersion: 2, cases: [{ id: "a", toolRef: "x" }] }, false],
    [{ previewVersion: 1, cases: [{ id: "-a", toolRef: "x" }] }, false],
    [
      { previewVersion: 1, cases: [{ id: "a", toolRef: "x", arguments: {} }] },
      false,
    ],
    [
      { previewVersion: 1, cases: [{ id: "a", envelope, toolRef: "x" }] },
      false,
    ],
    [
      {
        previewVersion: 1,
        cases: [{ id: "a", envelope: { ...envelope, extra: 1 } }],
      },
      false,
    ],
    [
      {
        previewVersion: 1,
        cases: [
          {
            id: "a",
            envelope: {
              ...envelope,
              authority: { ...envelope.authority, effects: [] },
            },
          },
        ],
      },
      false,
    ],
  ];
  for (const [document, valid] of documents) {
    assert.equal(validate(document), valid, JSON.stringify(document));
    let parsed = true;
    try {
      parsePolicyPreviewCases(document);
    } catch {
      parsed = false;
    }
    assert.equal(parsed, valid, JSON.stringify(document));
  }
});

function cliFixture(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "reprogate-preview-"));
  context.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const databasePath = join(directory, "reprogate.sqlite");
  // Backend and observer paths do not exist: the preview never reads them.
  const config = {
    configVersion: 1,
    databasePath,
    catalog,
    policy: current,
    backends: {
      backend: {
        transport: "stdio",
        command: join(directory, "missing", "backend"),
        args: [],
        environment: { inherit: "none", from: {} },
        artifact: {
          path: join(directory, "missing", "artifact"),
          digest: artifactDigest,
        },
      },
    },
    observer: {
      kind: "filesystem_manifest",
      roots: [join(directory, "missing")],
    },
    secrets: {
      capabilitySecretEnv: "PREVIEW_CAPABILITY_SECRET",
      receiptSecretEnv: "PREVIEW_RECEIPT_SECRET",
      receiptKeyId: "preview",
    },
  };
  const write = (name: string, value: unknown) => {
    const path = join(directory, name);
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
    return path;
  };
  return { directory, databasePath, config, write };
}

function runCli(args: string[]) {
  let stdout = "";
  let stderr = "";
  const status = runPolicyPreviewCli(args, {
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
  });
  return { status, stdout, stderr };
}

test("the CLI previews offline and leaves the ledger untouched", (context) => {
  const { directory, databasePath, config, write } = cliFixture(context);
  const store = new SqliteExecutionStore(databasePath);
  const kernel = new ReproGateKernel(catalog, current, store);
  const pending = kernel.plan({
    toolRef: "code.write",
    arguments: { query: SECRET },
  });
  store.holdApproval(createHeldApproval(pending, capabilitySecret));
  store.close();

  const configPath = write("runtime.json", config);
  const candidate = withRules(current, {
    id: "freeze",
    priority: 50,
    match: { toolRef: "code.write" },
    decision: "deny",
    reason: "Freeze",
  });
  const candidatePolicy = write("candidate-policy.json", candidate);
  const candidateConfig = write("candidate.json", {
    ...config,
    catalog: [...catalog].reverse(),
    policy: candidate,
  });
  const cases = write("cases.json", {
    previewVersion: 1,
    cases: [
      { id: "write", toolRef: "code.write" },
      { id: "pending", envelope: pending.envelope },
    ],
  });
  const snapshot = () =>
    readdirSync(directory)
      .sort()
      .map((name) => [
        name,
        readFileSync(join(directory, name)).toString("base64"),
      ]);
  const before = snapshot();

  for (const candidateArgs of [
    ["--candidate-policy", candidatePolicy],
    ["--candidate-config", candidateConfig],
  ]) {
    const result = runCli([
      "preview",
      "--config",
      configPath,
      ...candidateArgs,
      "--cases",
      cases,
    ]);
    assert.equal(result.stderr, "");
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout) as PolicyPreviewReport;
    assert.equal(report.summary.decisions.newDenials, 2);
    assert.deepEqual(report.plans, [
      {
        id: "pending",
        actionId: pending.envelope.actionId,
        status: "invalidated",
      },
    ]);
    assert.doesNotMatch(result.stdout, new RegExp(SECRET, "u"));
    assert.doesNotMatch(result.stdout, /approvalId|capability|signature/iu);
  }
  // No write, journal or new file: the database was never opened.
  assert.deepEqual(snapshot(), before);
  const reopened = new SqliteExecutionStore(databasePath);
  try {
    assert.ok(reopened.get(pending.envelope.actionId));
  } finally {
    reopened.close();
  }
});

test("the CLI never opens the database and refuses bad usage or another catalog", (context) => {
  const { config, write } = cliFixture(context);
  const configPath = write("runtime.json", config);
  const cases = write("cases.json", {
    previewVersion: 1,
    cases: [{ id: "write", toolRef: "code.write" }],
  });
  const policy = write("policy.json", current);
  // The configured database does not exist. Opening it would create it.
  const offline = runCli([
    "preview",
    "--config",
    configPath,
    "--candidate-policy",
    policy,
    "--cases",
    cases,
  ]);
  assert.equal(offline.status, 0);
  assert.equal(existsSync(config.databasePath), false);
  for (const args of [
    [],
    ["preview"],
    ["preview", "--config", configPath, "--cases", cases],
    [
      "preview",
      "--config",
      configPath,
      "--candidate-policy",
      policy,
      "--candidate-config",
      configPath,
      "--cases",
      cases,
    ],
    [
      "preview",
      "--config",
      "relative.json",
      "--candidate-policy",
      policy,
      "--cases",
      cases,
    ],
    [
      "preview",
      "--config",
      configPath,
      "--candidate-policy",
      policy,
      "--cases",
    ],
    [
      "check",
      "--config",
      configPath,
      "--candidate-policy",
      policy,
      "--cases",
      cases,
    ],
  ]) {
    const result = runCli(args);
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /^Usage: reprogate policy preview/u);
    assert.equal(result.stdout, "");
  }

  const otherCatalog = write("other.json", {
    ...config,
    catalog: catalog.map((item) =>
      item.toolRef === "code.write"
        ? { ...item, effects: ["local_read"] }
        : item,
    ),
  });
  const result = runCli([
    "preview",
    "--config",
    configPath,
    "--candidate-config",
    otherCatalog,
    "--cases",
    cases,
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /different catalog/u);

  const duplicateKeys = join(config.databasePath, "..", "duplicate.json");
  writeFileSync(
    duplicateKeys,
    '{"previewVersion":1,"previewVersion":1,"cases":[{"id":"a","toolRef":"code.write"}]}',
  );
  const duplicate = runCli([
    "preview",
    "--config",
    configPath,
    "--candidate-policy",
    policy,
    "--cases",
    duplicateKeys,
  ]);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /duplicate keys/u);
});

test("reprogate policy preview is wired into the main CLI", () => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "policy"], {
    encoding: "utf8",
    input: "",
    timeout: 30_000,
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^Usage: reprogate policy preview/u);
});
