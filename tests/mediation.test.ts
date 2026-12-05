import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Ajv2020 } from "ajv/dist/2020.js";

import { demoPolicy } from "../src/demo-config.js";
import { digestCanonical } from "../src/digest.js";
import type { ReproGateExecutor } from "../src/executor.js";
import {
  actionCallOutputSchema,
  actionRunOutputSchema,
  actionRunStrikesOutputSchema,
} from "../src/facade.js";
import { sha256File } from "../src/file-digest.js";
import { createHeldApproval } from "../src/held-approval.js";
import {
  HostMediator,
  MediationError,
  REDACTED,
  StrikeCountedError,
  mediationConfigSchema,
} from "../src/mediation.js";
import { ReproGateKernel } from "../src/kernel.js";
import { verifyExecutionReceipt } from "../src/receipt.js";
import { createConfiguredRuntime } from "../src/runtime-config.js";
import { createReproGateServer } from "../src/server.js";

const capabilitySecret = "mediation-capability-secret-at-least-32-bytes";
const receiptSecret = "mediation-receipt-secret-different-32-bytes!";
const textSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
};

function unitMediator(
  maxTextBytes = 64,
  redactPatterns: string[] = [],
  secrets: [string, string] = [capabilitySecret, receiptSecret],
) {
  return new HostMediator(
    {} as ReproGateExecutor,
    new ReproGateKernel([], demoPolicy),
    mediationConfigSchema.parse({
      effects: ["local_read"],
      result: { maxTextBytes: Math.max(256, maxTextBytes), redactPatterns },
    }),
    ...secrets,
  );
}

test("mediation configuration admits only read effects and usable patterns", () => {
  assert.ok(
    mediationConfigSchema.safeParse({ effects: ["local_read"] }).success,
  );
  for (const invalid of [
    { effects: [] },
    { effects: ["local_write"] },
    { effects: ["local_read", "local_read"] },
    { effects: ["local_read"], result: { maxTextBytes: 10 } },
    { effects: ["local_read"], result: { redactPatterns: ["(?i)x"] } },
    { effects: ["local_read"], result: { redactPatterns: ["a*"] } },
    { effects: ["local_read"], unknown: true },
  ])
    assert.equal(
      mediationConfigSchema.safeParse(invalid).success,
      false,
      JSON.stringify(invalid),
    );
});

test("bounded results redact tokens, secrets and host patterns before cutting", () => {
  const mediator = unitMediator(256, ["[Bb]earer [A-Za-z0-9._~+/-]+=*"]);
  const bounded = mediator.bound({
    content: [
      {
        type: "text",
        text: `token rg1.abc_DEF.ghi-JKL secret ${capabilitySecret} ${receiptSecret} Bearer abc.def`,
      },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ],
    structuredContent: { leaked: "rg1.x.y" },
  });
  const text = bounded.content.map((item) => item.text).join("\n");
  assert.equal(text.includes("rg1."), false);
  assert.equal(text.includes(capabilitySecret), false);
  assert.equal(text.includes(receiptSecret), false);
  assert.equal(text.includes("abc.def"), false);
  assert.equal(bounded.redactions, 5);
  assert.equal(bounded.omittedItems, 1);
  assert.equal(bounded.truncated, false);
  assert.ok(text.includes(REDACTED));
});

test("bounding never splits a multi-byte character and reports truncation", () => {
  const mediator = unitMediator(256);
  const bounded = mediator.bound({
    content: [
      { type: "text", text: "é".repeat(200) },
      { type: "text", text: "dropped" },
    ],
  });
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.content.length, 1);
  const kept = bounded.content[0]?.text ?? "";
  assert.equal(kept, "é".repeat(128));
  assert.ok(Buffer.byteLength(kept) <= 256);
});

test("bounded results skip structured mirrors the text items already show", () => {
  const mediator = unitMediator(65536);
  const texts = (result: unknown) =>
    mediator.bound(result).content.map((item) => item.text);
  const structured = { items: [{ id: 1, name: "a" }], total: 1 };
  for (const mirror of [
    JSON.stringify(structured),
    JSON.stringify(structured, null, 2),
  ]) {
    assert.deepEqual(
      texts({
        content: [{ type: "text", text: mirror }],
        structuredContent: structured,
      }),
      [mirror],
    );
    // The mirror need not be the first text item.
    assert.deepEqual(
      texts({
        content: [
          { type: "text", text: "summary" },
          { type: "text", text: mirror },
        ],
        structuredContent: structured,
      }),
      ["summary", mirror],
    );
  }

  // A research-shaped result: readable text plus the same string as a field.
  const page = `# Title\nSource: https://example.test/\n\n${"passage ".repeat(450)}`;
  const research = {
    content: [{ type: "text", text: page }],
    structuredContent: {
      url: "https://example.test/",
      finalUrl: "https://example.test/",
      title: "Title",
      estimatedTokens: 900,
      truncated: false,
      text: page,
    },
  };
  const view = texts(research);
  assert.deepEqual(view, [
    page,
    JSON.stringify({
      ...research.structuredContent,
      text: "[text item 1]",
    }),
  ]);
  const before =
    Buffer.byteLength(page) +
    Buffer.byteLength(JSON.stringify(research.structuredContent));
  const after = view.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.ok(after * 2 <= before + 400, `${String(after)} of ${String(before)}`);

  // Fields keep their names; each marker names the first equal text item.
  const long = "a value longer than its marker";
  assert.deepEqual(
    texts({
      content: [
        { type: "text", text: "other text item" },
        { type: "text", text: long },
        { type: "text", text: long },
      ],
      structuredContent: { stdout: long, stderr: long, short: "", code: 0 },
    }).at(-1),
    JSON.stringify({
      stdout: "[text item 2]",
      stderr: "[text item 2]",
      short: "",
      code: 0,
    }),
  );
  // Values shorter than the marker, and empty strings, are kept.
  assert.deepEqual(
    texts({
      content: [
        { type: "text", text: "ok" },
        { type: "text", text: "" },
      ],
      structuredContent: { stdout: "ok", stderr: "" },
    }),
    ["ok", "", '{"stdout":"ok","stderr":""}'],
  );
  const proto = texts({
    content: [{ type: "text", text: long }],
    structuredContent: JSON.parse(
      `{"__proto__":${JSON.stringify(long)},"n":1}`,
    ) as unknown,
  });
  assert.deepEqual(proto, [long, '{"__proto__":"[text item 1]","n":1}']);

  // Near misses are still appended whole.
  for (const structuredContent of [
    { items: [{ id: 1, name: "b" }], total: 1 },
    { nested: { text: long } },
    { text: `${long}!` },
    [long],
    {},
  ])
    assert.deepEqual(
      texts({
        content: [{ type: "text", text: long }],
        structuredContent,
      }),
      [long, JSON.stringify(structuredContent)],
      JSON.stringify(structuredContent),
    );
  assert.deepEqual(
    texts({
      content: [{ type: "text", text: "{not json" }],
      structuredContent: { a: 1 },
    }),
    ["{not json", '{"a":1}'],
  );
});

test("structured mirrors are kept whole when redaction or the bound could differ", () => {
  // A host pattern spanning fields must still match after deduplication.
  const pem = unitMediator(4096, [
    "-----BEGIN [A-Z ]+-----[\\s\\S]*?-----END [A-Z ]+-----",
  ]);
  const footer = "-----END PRIVATE KEY-----";
  const key = pem.bound({
    content: [{ type: "text", text: footer }],
    structuredContent: {
      head: "-----BEGIN PRIVATE KEY-----",
      body: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
      foot: footer,
    },
  });
  assert.equal(JSON.stringify(key.content).includes("MIIEvQ"), false);
  assert.equal(key.redactions, 1);

  // A secret the text spells with \u escapes is still counted once redacted
  // in the structured copy, as before.
  const mediator = unitMediator(4096);
  const escaped = `{"k":"${Array.from(capabilitySecret, (char) => char)
    .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("")}"}`;
  const counted = mediator.bound({
    content: [{ type: "text", text: escaped }],
    structuredContent: { k: capabilitySecret },
  });
  assert.equal(counted.content.length, 2);
  assert.equal(counted.redactions, 1);

  // Redaction counts match the old view when a mirrored field is secret.
  const secretText = `key ${capabilitySecret}`;
  const both = mediator.bound({
    content: [{ type: "text", text: secretText }],
    structuredContent: { text: secretText },
  });
  assert.equal(both.redactions, 2);
  assert.equal(JSON.stringify(both.content).includes(capabilitySecret), false);

  // A cut text item stops the view before the structured JSON.
  const small = unitMediator(256);
  const huge = `[${"0,".repeat(5000)}0]`;
  const cut = small.bound({
    content: [{ type: "text", text: huge }],
    structuredContent: JSON.parse(huge) as unknown,
  });
  assert.equal(cut.truncated, true);
  assert.equal(cut.content.length, 1);
});

test("skipping a mirror can leave room that was truncated before", () => {
  const mediator = unitMediator(4096);
  const page = "z".repeat(3000);
  const bounded = mediator.bound({
    content: [{ type: "text", text: page }],
    structuredContent: { text: page, title: "T" },
  });
  // Before, the escaped copy overflowed the 4096-byte bound.
  assert.equal(bounded.truncated, false);
  assert.deepEqual(
    bounded.content.map((item) => item.text),
    [page, '{"text":"[text item 1]","title":"T"}'],
  );
  assert.equal(bounded.redactions, 0);

  // A skipped mirror that exactly fills the bound withholds nothing.
  const exact = unitMediator(256);
  const mirror = JSON.stringify({ text: "w".repeat(245) });
  assert.equal(Buffer.byteLength(mirror), 256);
  const full = exact.bound({
    content: [{ type: "text", text: mirror }],
    structuredContent: JSON.parse(mirror) as unknown,
  });
  assert.equal(full.truncated, false);
  assert.deepEqual(
    full.content.map((item) => item.text),
    [mirror],
  );
});

async function configuredRuntime(
  context: TestContext,
  mediation?: unknown,
  echoEffects: string[] = ["local_read"],
  policyDefaults: Record<string, string> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "reprogate-mediation-"));
  const workspace = join(directory, "workspace");
  const state = join(directory, "state");
  mkdirSync(workspace);
  mkdirSync(state);
  const fixtureUrl = pathToFileURL(
    fileURLToPath(new URL("./fixtures/downstream-server.js", import.meta.url)),
  ).href;
  const artifactPath = join(state, "downstream.mjs");
  writeFileSync(artifactPath, `await import(${JSON.stringify(fixtureUrl)});\n`);
  const artifactDigest = await sha256File(artifactPath);
  const configPath = join(state, "runtime.json");
  const tool = (toolName: string, effects: string[], inputSchema: unknown) => ({
    toolRef: `configured.${toolName}`,
    serverRef: "configured",
    toolName,
    description: `Configured ${toolName}`,
    inputSchema,
    effects,
    filesystemRoots: [workspace],
    artifactDigest,
  });
  writeFileSync(
    configPath,
    JSON.stringify({
      configVersion: 1,
      databasePath: join(state, "reprogate.sqlite"),
      catalog: [
        tool("echo", echoEffects, textSchema),
        tool("resolve", ["local_read"], textSchema),
        tool("publish", ["local_write"], {
          ...textSchema,
          properties: { content: { type: "string" } },
          required: ["content"],
        }),
      ],
      policy: {
        ...demoPolicy,
        defaults: { ...demoPolicy.defaults, ...policyDefaults },
      },
      backends: {
        configured: {
          transport: "stdio",
          command: process.execPath,
          args: [artifactPath],
          cwd: state,
          environment: { inherit: "safe", from: {} },
          artifact: { path: artifactPath, digest: artifactDigest },
        },
      },
      observer: { kind: "filesystem_manifest", roots: [workspace] },
      secrets: {
        capabilitySecretEnv: "MEDIATION_CAPABILITY_SECRET",
        receiptSecretEnv: "MEDIATION_RECEIPT_SECRET",
        receiptKeyId: "mediation-key",
      },
      ...(mediation === undefined ? {} : { mediation }),
    }),
  );
  let runtime: Awaited<ReturnType<typeof createConfiguredRuntime>>;
  try {
    runtime = await createConfiguredRuntime(configPath, {
      ...process.env,
      MEDIATION_CAPABILITY_SECRET: capabilitySecret,
      MEDIATION_RECEIPT_SECRET: receiptSecret,
    });
  } catch (startError) {
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
    throw startError;
  }
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createReproGateServer(
    runtime.kernel,
    runtime.executor,
    undefined,
    runtime.mediator,
  );
  const client = new Client({ name: "mediation-test", version: "1.0.0" });
  context.after(async () => {
    await client.close();
    await server.close();
    runtime.close();
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      structuredContent?: unknown;
      content: { type: string; text?: string }[];
    };
  const plan = async (toolRef: string, args: Record<string, unknown>) =>
    (
      (await call("action.plan", { toolRef, arguments: args }))
        .structuredContent as { actionId: string }
    ).actionId;
  const counts = () => {
    const db = new DatabaseSync(runtime.config.databasePath);
    try {
      const count = (table: string) =>
        Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
      return {
        executions: count("executions"),
        tokenUses: count("token_uses"),
      };
    } finally {
      db.close();
    }
  };
  return { runtime, client, call, plan, counts, configPath };
}

test("action.run executes an allowed read with a host-issued capability and a bounded view", async (context) => {
  const { runtime, client, call } = await configuredRuntime(context, {
    effects: ["local_read"],
    result: {
      maxTextBytes: 256,
      redactPatterns: ["[Bb]earer [A-Za-z0-9._~+/-]+=*"],
    },
  });
  const tools = (await client.listTools()).tools;
  const run = tools.find((tool) => tool.name === "action.run");
  assert.ok(run);
  assert.equal(run.annotations?.openWorldHint, false);
  assert.equal(
    JSON.stringify(run.inputSchema).includes("capabilityToken"),
    false,
  );
  const text = `rg1.aaa.bbb ${capabilitySecret} Bearer xyz.123 ${"é".repeat(300)}`;
  const planned = await call("action.plan", {
    toolRef: "configured.echo",
    arguments: { text },
  });
  const { actionId, nextStep } = planned.structuredContent as {
    actionId: string;
    nextStep: string;
  };
  assert.equal(nextStep, "run");
  const inspected = await call("action.inspect", { actionId });
  assert.equal(
    (inspected.structuredContent as { nextStep: string }).nextStep,
    "run",
  );
  const result = await call("action.run", {
    actionId,
    arguments: { text },
    detail: "full",
  });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  const summary = actionRunOutputSchema.parse(result.structuredContent);
  assert.equal(summary.detail, "full");
  assert.equal(summary.outcome, "succeeded");
  assert.equal(summary.truncated, true);
  assert.ok(summary.redactions >= 3);
  // The summary's JSON comes first, then the bounded text, which
  // structuredContent also carries for hosts that read only that.
  const { content: structuredText, ...withoutText } = summary;
  assert.equal(result.content[0]?.text, JSON.stringify(withoutText));
  assert.deepEqual(result.content.slice(1), structuredText);
  assert.equal(result.content.length, 2);
  assert.ok(Buffer.byteLength(result.content[1]?.text ?? "") <= 256);
  const visible = JSON.stringify(result);
  for (const hidden of ["rg1.aaa", capabilitySecret, "xyz.123"])
    assert.equal(visible.includes(hidden), false, hidden);
  const record = runtime.store.getExecution(summary.executionId);
  assert.ok(record?.receipt);
  assert.equal(record.state, "succeeded");
  assert.ok(record.capabilityId.startsWith("host-mediated:"));
  assert.equal(record.receipt.receiptDigest, summary.receiptDigest);
  assert.equal(record.receipt.resultDigest, summary.resultDigest);
  assert.equal(verifyExecutionReceipt(record.receipt, receiptSecret), true);
});

test("action.run shows a downstream result that mirrors itself once", async (context) => {
  const { call, plan } = await configuredRuntime(context, {
    effects: ["local_read"],
  });
  // The echo fixture returns { length } as structuredContent; this text is
  // its own exact JSON mirror.
  const text = '{"length":13}';
  assert.equal(text.length, 13);
  const actionId = await plan("configured.echo", { text });
  const result = await call("action.run", { actionId, arguments: { text } });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  const summary = actionRunOutputSchema.parse(result.structuredContent);
  assert.deepEqual(summary.content, [{ type: "text", text }]);
  assert.equal(summary.truncated, false);
});

test("action.run refuses plans outside mediation without executing", async (context) => {
  const { runtime, call, plan, counts } = await configuredRuntime(context, {
    effects: ["local_read"],
  });
  const approval = await plan("configured.publish", { content: "x" });
  const expired = runtime.kernel.plan({
    toolRef: "configured.echo",
    arguments: { text: "old" },
    now: new Date(Date.now() - 60 * 60 * 1000),
  }).envelope.actionId;
  const inspectedExpired = await call("action.inspect", { actionId: expired });
  assert.equal(
    (inspectedExpired.structuredContent as { nextStep: string }).nextStep,
    "stop",
  );
  const echo = await plan("configured.echo", { text: "exact" });
  const cases: [string, Record<string, unknown>, string][] = [
    [approval, { content: "x" }, "not_allowed"],
    [expired, { text: "old" }, "expired"],
    [`sha256:${"0".repeat(64)}`, { text: "x" }, "unknown_action"],
  ];
  for (const [actionId, args, code] of cases) {
    const refused = await call("action.run", { actionId, arguments: args });
    assert.equal(refused.isError, true, code);
    assert.deepEqual(JSON.parse(refused.content[0]?.text ?? ""), {
      error: code,
    });
  }
  const changed = await call("action.run", {
    actionId: echo,
    arguments: { text: "different" },
  });
  assert.equal(changed.isError, true);
  assert.match(
    changed.content[0]?.text ?? "",
    /do not match the approved action/u,
  );
  assert.deepEqual(counts(), { executions: 0, tokenUses: 0 });
});

test("action.run is absent without host mediation configured", async (context) => {
  const plain = await configuredRuntime(context);
  assert.equal(
    (await plain.client.listTools()).tools.some(
      (tool) => tool.name === "action.run",
    ),
    false,
  );
});

test("the runtime configuration schema accepts and constrains mediation", () => {
  const schema = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../schemas/runtime-config.schema.json", import.meta.url),
      ),
      "utf8",
    ),
  ) as { $defs: { mediation: object } };
  const validate = new Ajv2020({ strict: true }).compile(
    schema.$defs.mediation,
  );
  assert.equal(
    validate({
      effects: ["local_read", "network_read"],
      result: { maxTextBytes: 4096, redactPatterns: ["secret-[0-9]+"] },
      strikes: { resolverToolRef: "research.resolve_stuck_error", limit: 3 },
    }),
    true,
  );
  for (const invalid of [
    { effects: ["local_write"] },
    { effects: [] },
    { effects: ["local_read"], result: { maxTextBytes: 1 } },
    { effects: ["local_read"], strikes: { resolverToolRef: "x", limit: 1 } },
    { effects: ["local_read"], strikes: {} },
  ])
    assert.equal(validate(invalid), false, JSON.stringify(invalid));
});

test("plans without declared effects or with unlisted effects are never mediated", async () => {
  // The kernel refuses effect-less tools, so model a tampered store row.
  const kernel = new ReproGateKernel(
    [
      {
        toolRef: "programmatic.network",
        serverRef: "programmatic",
        toolName: "network",
        description: "Network read",
        inputSchema: {},
        effects: ["network_read"],
      },
    ],
    {
      ...demoPolicy,
      defaults: { ...demoPolicy.defaults, network_read: "allow" },
    },
  );
  const network = kernel.plan({
    toolRef: "programmatic.network",
    arguments: {},
  });
  assert.equal(network.policy.decision, "allow");
  const effectless = {
    ...network,
    envelope: {
      ...network.envelope,
      actionId: `sha256:${"1".repeat(64)}`,
      authority: { ...network.envelope.authority, effects: [] },
    },
  };
  const plans = new Map<string, unknown>([
    [network.envelope.actionId, network],
    [effectless.envelope.actionId, effectless],
  ]);
  let executed = 0;
  const executor = {
    store: { get: (actionId: string) => plans.get(actionId) },
    execute: () => {
      executed++;
      return Promise.reject(new Error("must not execute"));
    },
  } as unknown as ReproGateExecutor;
  const mediator = new HostMediator(
    executor,
    kernel,
    mediationConfigSchema.parse({ effects: ["local_read"] }),
    capabilitySecret,
    receiptSecret,
  );
  for (const actionId of plans.keys()) {
    await assert.rejects(
      mediator.run({ actionId, arguments: {} }),
      (error: unknown) =>
        error instanceof MediationError && error.code === "effect_not_mediated",
      actionId,
    );
  }
  assert.equal(executed, 0);
});

test("escaped, split and partial secrets are redacted wherever they appear", () => {
  const awkward = 'cap"secret\\with-quote-and-backslash-0123456789';
  const mediator = unitMediator(4096, [], [awkward, receiptSecret]);
  const half = Math.floor(receiptSecret.length / 2);
  const bounded = mediator.bound({
    content: [
      { type: "text", text: `tail ${receiptSecret.slice(0, half)}` },
      { type: "text", text: `${receiptSecret.slice(half)} head` },
      {
        type: "text",
        text: `nested ${receiptSecret.slice(0, 20)}x${receiptSecret.slice(5)}`,
      },
    ],
    structuredContent: { value: awkward },
  });
  const visible = JSON.stringify(bounded.content);
  for (const fragment of [
    receiptSecret.slice(0, 12),
    receiptSecret.slice(-12),
    awkward.slice(0, 12),
    JSON.stringify(awkward).slice(1, 13),
    JSON.stringify(awkward).slice(-13, -1),
  ])
    assert.equal(visible.includes(fragment), false, fragment);
  assert.ok(bounded.redactions >= 4);
  assert.equal(
    mediator
      .redactMessage(`downstream said ${awkward} and ${receiptSecret}`)
      .includes("secret"),
    false,
  );
});

test("nothing after the first cut is shown", () => {
  const mediator = unitMediator(256);
  const bounded = mediator.bound({
    content: [
      // Cut to 85 three-byte characters, leaving 1 byte that "Z" would fit.
      { type: "text", text: "€".repeat(100) },
      { type: "text", text: "Z" },
    ],
  });
  assert.equal(bounded.truncated, true);
  assert.deepEqual(
    bounded.content.map((item) => item.text),
    ["€".repeat(85)],
  );
});

test("a policy or catalog change since planning withdraws mediation", async () => {
  const tool = {
    toolRef: "programmatic.read",
    serverRef: "programmatic",
    toolName: "read",
    description: "Local read",
    inputSchema: {},
    effects: ["local_read" as const],
  };
  const planning = new ReproGateKernel([tool], demoPolicy);
  const plan = planning.plan({ toolRef: tool.toolRef, arguments: {} });
  assert.equal(plan.policy.decision, "allow");
  const changes = [
    new ReproGateKernel([tool], {
      ...demoPolicy,
      defaults: { ...demoPolicy.defaults, local_read: "approval_required" },
    }),
    new ReproGateKernel(
      [{ ...tool, effects: ["local_write" as const] }],
      demoPolicy,
    ),
    new ReproGateKernel(
      [{ ...tool, inputSchema: { type: "object" } }],
      demoPolicy,
    ),
    new ReproGateKernel([], demoPolicy),
  ];
  for (const live of changes) {
    const executor = {
      store: { get: () => plan, countCapabilityUses: () => 0 },
      execute: () => Promise.reject(new Error("must not execute")),
    } as unknown as ReproGateExecutor;
    const mediator = new HostMediator(
      executor,
      live,
      mediationConfigSchema.parse({ effects: ["local_read"] }),
      capabilitySecret,
      receiptSecret,
    );
    await assert.rejects(
      mediator.run({ actionId: plan.envelope.actionId, arguments: {} }),
      (error: unknown) =>
        error instanceof MediationError && error.code === "stale_plan",
    );
  }
});

test("each plan runs at most maxRunsPerPlan times, even concurrently", async (context) => {
  const { call, plan, counts } = await configuredRuntime(context, {
    effects: ["local_read"],
  });
  const actionId = await plan("configured.echo", { text: "once" });
  const runs = await Promise.all(
    [0, 1, 2].map(() =>
      call("action.run", { actionId, arguments: { text: "once" } }),
    ),
  );
  const outcomes = runs
    .map((run) =>
      run.isError === true
        ? (JSON.parse(run.content[0]?.text ?? "") as { error: string }).error
        : "succeeded",
    )
    .sort();
  assert.deepEqual(outcomes, ["run_limit", "run_limit", "succeeded"]);
  assert.deepEqual(counts(), { executions: 1, tokenUses: 1 });
  const again = await call("action.run", {
    actionId,
    arguments: { text: "once" },
  });
  assert.deepEqual(JSON.parse(again.content[0]?.text ?? ""), {
    error: "run_limit",
  });
});

test("network reads are mediated only when allowlisted, with an open-world hint", async (context) => {
  const network = await configuredRuntime(
    context,
    { effects: ["network_read"], maxRunsPerPlan: 2 },
    ["network_read"],
    { network_read: "allow" },
  );
  const run = (await network.client.listTools()).tools.find(
    (tool) => tool.name === "action.run",
  );
  assert.equal(run?.annotations?.openWorldHint, true);
  const text = "remote";
  const actionId = await network.plan("configured.echo", { text });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await network.call("action.run", {
      actionId,
      arguments: { text },
      detail: "full",
    });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    const summary = actionRunOutputSchema.parse(result.structuredContent);
    assert.equal(summary.detail, "full");
    const record = network.runtime.store.getExecution(summary.executionId);
    assert.equal(
      record?.capabilityId,
      `host-mediated:${actionId.slice(7)}:${String(attempt + 1)}`,
    );
    // The receipt covers the complete downstream result, not the view.
    assert.equal(
      summary.resultDigest,
      digestCanonical({
        content: [{ type: "text", text }],
        structuredContent: { length: text.length },
      }),
    );
  }

  const localOnly = await configuredRuntime(
    context,
    { effects: ["local_read"] },
    ["network_read"],
    { network_read: "allow" },
  );
  const refused = await localOnly.call("action.run", {
    actionId: await localOnly.plan("configured.echo", { text }),
    arguments: { text },
  });
  assert.deepEqual(JSON.parse(refused.content[0]?.text ?? ""), {
    error: "effect_not_mediated",
  });
});

test("a window cut mid-secret never shows the fragment before the cut", () => {
  const mediator = unitMediator(256);
  // Repeated secrets shrink under redaction, so the window's own end falls
  // inside the budget; shifting a pad moves that end across a secret.
  for (let pad = 0; pad < receiptSecret.length; pad++) {
    const text = `${"p".repeat(pad)}${receiptSecret.repeat(60)}`;
    const visible = mediator
      .bound({ content: [{ type: "text", text }] })
      .content.map((item) => item.text)
      .join("");
    for (let size = 4; size < 12; size++)
      assert.equal(
        visible.includes(receiptSecret.slice(0, size)),
        false,
        `${String(pad)}:${String(size)}`,
      );
  }
});

test("concurrent runs take the next free slot up to the limit", async (context) => {
  const { call, plan, counts } = await configuredRuntime(context, {
    effects: ["local_read"],
    maxRunsPerPlan: 3,
  });
  const actionId = await plan("configured.echo", { text: "slots" });
  const runs = await Promise.all(
    [0, 1, 2, 3].map(() =>
      call("action.run", { actionId, arguments: { text: "slots" } }),
    ),
  );
  assert.equal(runs.filter((run) => run.isError === undefined).length, 3);
  assert.equal(runs.filter((run) => run.isError === true).length, 1);
  assert.deepEqual(counts(), { executions: 3, tokenUses: 3 });
});

test("compact action.run summaries omit digests and reach text-only and structured-only hosts", async (context) => {
  const { call, plan } = await configuredRuntime(context, {
    effects: ["local_read"],
  });
  const text = "compact view";
  const actionId = await plan("configured.echo", { text });
  const result = await call("action.run", { actionId, arguments: { text } });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  const summary = actionRunOutputSchema.parse(result.structuredContent);
  assert.deepEqual(Object.keys(summary).sort(), [
    "content",
    "detail",
    "executionId",
    "omittedItems",
    "outcome",
    "redactions",
    "truncated",
  ]);
  assert.equal(summary.detail, "compact");
  const downstream = [text, JSON.stringify({ length: text.length })];
  // Text-only hosts: the summary's JSON, then the downstream text unescaped.
  const { content: structuredText, ...withoutText } = summary;
  assert.deepEqual(
    result.content.map((item) => item.text),
    [JSON.stringify(withoutText), ...downstream],
  );
  // Structured-only hosts: the same bounded text in structuredContent.
  assert.deepEqual(
    structuredText.map((item) => item.text),
    downstream,
  );
});

test("action.run works through the stdio CLI in the modern protocol era", async (context) => {
  const { configPath } = await configuredRuntime(context, {
    effects: ["local_read"],
  });
  const client = new Client(
    { name: "modern-run", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(new URL("../src/cli.js", import.meta.url)),
      "serve",
      "--config",
      configPath,
    ],
    env: {
      ...process.env,
      MEDIATION_CAPABILITY_SECRET: capabilitySecret,
      MEDIATION_RECEIPT_SECRET: receiptSecret,
    },
    stderr: "pipe",
  });
  // Close the CLI child inside the test: the runtime helper's cleanup runs
  // first and cannot remove the scratch directory on Windows while the
  // child still holds the database open.
  try {
    await client.connect(transport);
    assert.equal(client.getProtocolEra(), "modern");
    const text = "modern era";
    const plan = async () => {
      const planned = await client.callTool({
        name: "action.plan",
        arguments: { toolRef: "configured.echo", arguments: { text } },
      });
      return (planned.structuredContent as { actionId: string }).actionId;
    };
    const compact = await client.callTool({
      name: "action.run",
      arguments: { actionId: await plan(), arguments: { text } },
    });
    assert.equal(compact.isError, undefined, JSON.stringify(compact.content));
    const compactSummary = actionRunOutputSchema.parse(
      compact.structuredContent,
    );
    assert.equal(compactSummary.detail, "compact");
    assert.equal(compactSummary.receiptDigest, undefined);
    assert.equal(compactSummary.content[0]?.text, text);
    // Each plan runs once (default run limit), so full detail needs a new plan.
    const full = await client.callTool({
      name: "action.run",
      arguments: {
        actionId: await plan(),
        arguments: { text },
        detail: "full",
      },
    });
    const fullSummary = actionRunOutputSchema.parse(full.structuredContent);
    assert.equal(fullSummary.detail, "full");
    assert.ok(fullSummary.receiptDigest);
    assert.ok(fullSummary.resultDigest);
  } finally {
    await client.close();
  }
});

function strikeHarness(limit?: number) {
  const tools = ["build", "test", "resolve"].map((name) => ({
    toolRef: `strike.${name}`,
    serverRef: "strike",
    toolName: name,
    description: name,
    inputSchema: {},
    effects: ["local_read" as const],
  }));
  const kernel = new ReproGateKernel(tools, demoPolicy);
  const ids: Record<string, string> = {};
  const plans = new Map<string, unknown>();
  for (const tool of tools) {
    const plan = kernel.plan({ toolRef: tool.toolRef, arguments: {} });
    ids[tool.toolName] = plan.envelope.actionId;
    plans.set(plan.envelope.actionId, plan);
  }
  // Each call consumes the next scripted step; the default is success.
  const script: ("succeeded" | "failed" | "throw" | "consumed")[] = [];
  let executed = 0;
  // A held run waits for release() before it finishes.
  let held: Promise<undefined> | undefined;
  const hold = () => {
    let release: ((value: undefined) => void) | undefined;
    held = new Promise<undefined>((resolve) => {
      release = resolve;
    });
    return () => {
      release?.(undefined);
    };
  };
  const executor = {
    store: {
      get: (actionId: string) => plans.get(actionId),
      countCapabilityUses: () => 0,
    },
    execute: async () => {
      const step = script.shift() ?? "succeeded";
      const wait = held;
      held = undefined;
      await wait;
      if (step === "consumed")
        throw new Error("Capability token has already been consumed");
      executed++;
      if (step === "throw")
        throw new Error("Execution arguments do not match the approved action");
      return {
        receipt: {
          executionId: `execution-${String(executed)}`,
          outcome: step,
          receiptDigest: `sha256:${"a".repeat(64)}`,
          resultDigest: `sha256:${"b".repeat(64)}`,
        },
        downstreamResult: {
          content: [{ type: "text", text: step }],
          ...(step === "failed" ? { isError: true } : {}),
        },
      };
    },
  } as unknown as ReproGateExecutor;
  const mediator = new HostMediator(
    executor,
    kernel,
    mediationConfigSchema.parse({
      effects: ["local_read"],
      strikes: {
        resolverToolRef: "strike.resolve",
        ...(limit === undefined ? {} : { limit }),
      },
    }),
    capabilitySecret,
    receiptSecret,
  );
  const run = (name: string) =>
    mediator.run({ actionId: ids[name] ?? "", arguments: {} });
  return { mediator, kernel, script, run, hold, executed: () => executed };
}

const resolveRequired = (failures: number) => (error: unknown) =>
  error instanceof MediationError &&
  error.code === "resolve_required" &&
  error.strikes?.failures === failures &&
  error.strikes.resolverToolRef === "strike.resolve";

test("two consecutive failures block a tool until the resolver succeeds", async () => {
  const { script, run, executed } = strikeHarness();
  script.push("failed");
  assert.deepEqual((await run("build")).strikes, {
    failures: 1,
    limit: 2,
    resolverToolRef: "strike.resolve",
  });
  // A success in between resets the count.
  assert.equal((await run("build")).strikes, undefined);
  script.push("failed", "throw");
  assert.equal((await run("build")).strikes?.failures, 1);
  // An executor error is a strike too, and reports its count.
  await assert.rejects(
    run("build"),
    (error: unknown) =>
      error instanceof StrikeCountedError &&
      error.message.includes("do not match") &&
      error.strikes.failures === 2,
  );
  const before = executed();
  await assert.rejects(run("build"), resolveRequired(2));
  assert.equal(executed(), before, "a blocked tool runs nothing");
  // Other tools stay usable.
  assert.equal((await run("test")).outcome, "succeeded");
  // The resolver is never counted or blocked; only its success unblocks.
  script.push("failed", "failed", "failed");
  for (let attempt = 0; attempt < 3; attempt++) {
    const resolver = await run("resolve");
    assert.equal(resolver.outcome, "failed");
    assert.equal(resolver.strikes, undefined);
  }
  await assert.rejects(run("build"), resolveRequired(2));
  assert.equal((await run("resolve")).outcome, "succeeded");
  assert.equal((await run("build")).outcome, "succeeded");
});

test("executor errors reset on success and stale failures miss a fresh period", async () => {
  const { script, run, hold } = strikeHarness();
  script.push("throw");
  await assert.rejects(run("build"), StrikeCountedError);
  assert.equal((await run("build")).outcome, "succeeded");
  script.push("failed");
  assert.equal((await run("build")).strikes?.failures, 1);

  // A failure in flight when the resolver succeeds does not count after it.
  script.push("failed");
  const release = hold();
  const slow = run("build");
  assert.equal((await run("resolve")).outcome, "succeeded");
  release();
  assert.equal((await slow).strikes?.failures, 0);
  script.push("failed");
  assert.equal((await run("build")).strikes?.failures, 1);
});

test("strike limits are configurable and refusals that run nothing do not count", async () => {
  const three = strikeHarness(3);
  three.script.push("failed", "failed", "failed");
  for (const failures of [1, 2, 3])
    assert.equal((await three.run("build")).strikes?.failures, failures);
  await assert.rejects(three.run("build"), resolveRequired(3));

  const { script, run } = strikeHarness();
  script.push("failed", "consumed");
  await run("build");
  await assert.rejects(
    run("build"),
    (error: unknown) =>
      error instanceof MediationError && error.code === "run_limit",
  );
  // run_limit ran nothing, so one failure still leaves the tool usable.
  assert.equal((await run("build")).outcome, "succeeded");

  for (const strikes of [
    { resolverToolRef: "x", limit: 1 },
    { resolverToolRef: "x", limit: 6 },
    { resolverToolRef: "" },
    { resolverToolRef: "x", unknown: true },
  ])
    assert.equal(
      mediationConfigSchema.safeParse({ effects: ["local_read"], strikes })
        .success,
      false,
      JSON.stringify(strikes),
    );
});

test("the strike resolver must be a catalog tool with only mediated effects", () => {
  const { kernel } = strikeHarness();
  const network = new ReproGateKernel(
    [
      {
        toolRef: "strike.web",
        serverRef: "strike",
        toolName: "web",
        description: "web",
        inputSchema: {},
        effects: ["network_read"],
      },
    ],
    demoPolicy,
  );
  for (const [live, resolverToolRef] of [
    [kernel, "strike.missing"],
    [network, "strike.web"],
  ] as const)
    assert.throws(
      () =>
        new HostMediator(
          {} as ReproGateExecutor,
          live,
          mediationConfigSchema.parse({
            effects: ["local_read"],
            strikes: { resolverToolRef },
          }),
          capabilitySecret,
          receiptSecret,
        ),
      /strike resolver/u,
      resolverToolRef,
    );
});

test("action.run reports strikes, refuses with the resolver and states the rule", async (context) => {
  const plain = await configuredRuntime(context, { effects: ["local_read"] });
  const plainRun = (await plain.client.listTools()).tools.find(
    (tool) => tool.name === "action.run",
  );
  assert.ok(plainRun);
  assert.equal(plainRun.description?.includes("resolve_required"), false);
  assert.equal(
    JSON.stringify(plainRun.outputSchema).includes("strikes"),
    false,
  );

  // A resolver the agent could never run stops startup.
  await assert.rejects(
    configuredRuntime(context, {
      effects: ["local_read"],
      strikes: { resolverToolRef: "configured.publish" },
    }),
    /strike resolver/u,
  );

  const { runtime, client, call, plan, counts } = await configuredRuntime(
    context,
    {
      effects: ["local_read"],
      maxRunsPerPlan: 5,
      strikes: { resolverToolRef: "configured.resolve" },
    },
  );
  const run = (await client.listTools()).tools.find(
    (tool) => tool.name === "action.run",
  );
  assert.match(run?.description ?? "", /After 2 consecutive failures/u);
  assert.match(run?.description ?? "", /configured\.resolve/u);
  assert.ok(JSON.stringify(run?.outputSchema).includes("strikes"));

  for (const [text, failures] of [
    ["fail:one", 1],
    ["fail:two", 2],
  ] as const) {
    const actionId = await plan("configured.echo", { text });
    const failed = await call("action.run", { actionId, arguments: { text } });
    assert.equal(failed.isError, undefined, JSON.stringify(failed.content));
    const summary = actionRunStrikesOutputSchema.parse(
      failed.structuredContent,
    );
    assert.equal(summary.outcome, "failed");
    assert.deepEqual(summary.strikes, {
      failures,
      limit: 2,
      resolverToolRef: "configured.resolve",
    });
    assert.deepEqual(
      (JSON.parse(failed.content[0]?.text ?? "") as { strikes?: unknown })
        .strikes,
      summary.strikes,
    );
  }
  const fine = await plan("configured.echo", { text: "fine" });
  const blocked = await call("action.run", {
    actionId: fine,
    arguments: { text: "fine" },
  });
  assert.equal(blocked.isError, true);
  assert.deepEqual(JSON.parse(blocked.content[0]?.text ?? ""), {
    error: "resolve_required",
    resolverToolRef: "configured.resolve",
    failures: 2,
  });
  assert.deepEqual(counts(), { executions: 2, tokenUses: 2 });
  // Earlier refusals keep their own codes while a tool is blocked.
  const expired = runtime.kernel.plan({
    toolRef: "configured.echo",
    arguments: { text: "old" },
    now: new Date(Date.now() - 60 * 60 * 1000),
  }).envelope.actionId;
  assert.deepEqual(
    JSON.parse(
      (
        await call("action.run", {
          actionId: expired,
          arguments: { text: "old" },
        })
      ).content[0]?.text ?? "",
    ),
    { error: "expired" },
  );

  const resolver = await plan("configured.resolve", { text: "fail:two" });
  const resolved = await call("action.run", {
    actionId: resolver,
    arguments: { text: "fail:two" },
  });
  const resolvedSummary = actionRunStrikesOutputSchema.parse(
    resolved.structuredContent,
  );
  assert.equal(resolvedSummary.outcome, "succeeded");
  assert.equal(resolvedSummary.strikes, undefined);
  const retried = await call("action.run", {
    actionId: fine,
    arguments: { text: "fine" },
  });
  assert.equal(
    actionRunStrikesOutputSchema.parse(retried.structuredContent).outcome,
    "succeeded",
  );
  // An executor error reports the strike it caused.
  const mismatch = await call("action.run", {
    actionId: fine,
    arguments: { text: "other" },
  });
  assert.equal(mismatch.isError, true);
  const reported = JSON.parse(mismatch.content[0]?.text ?? "") as {
    error: string;
    strikes: unknown;
  };
  assert.match(reported.error, /do not match the approved action/u);
  assert.deepEqual(reported.strikes, {
    failures: 1,
    limit: 2,
    resolverToolRef: "configured.resolve",
  });
});

test("action.call plans and runs a configured read in one call", async (context) => {
  const { runtime, client, call, counts } = await configuredRuntime(context, {
    effects: ["local_read"],
    oneCall: ["configured.echo", "configured.resolve"],
  });
  const tool = (await client.listTools()).tools.find(
    (entry) => entry.name === "action.call",
  );
  assert.ok(tool);
  // Each call stores a plan and a receipt, so it is not read-only.
  const { readOnlyHint, destructiveHint, openWorldHint } =
    tool.annotations ?? {};
  assert.deepEqual(
    [readOnlyHint, destructiveHint, openWorldHint],
    [false, false, false],
  );
  const toolRefSchema: unknown = Reflect.get(
    tool.inputSchema.properties ?? {},
    "toolRef",
  );
  assert.deepEqual((toolRefSchema as { enum?: string[] } | undefined)?.enum, [
    "configured.echo",
    "configured.resolve",
  ]);
  assert.equal(
    JSON.stringify(tool.inputSchema).includes("capabilityToken"),
    false,
  );
  // One search returns the schemas action.call needs, and only theirs.
  const found = (await call("catalog.search", { query: "configured" }))
    .structuredContent as {
    tools: { toolRef: string; inputSchema?: unknown }[];
  };
  assert.deepEqual(
    found.tools.map((entry) => [entry.toolRef, "inputSchema" in entry]),
    [
      ["configured.echo", true],
      ["configured.publish", false],
      ["configured.resolve", true],
    ],
  );
  assert.deepEqual(found.tools[0]?.inputSchema, textSchema);
  const search = (await client.listTools()).tools.find(
    (entry) => entry.name === "catalog.search",
  );
  assert.match(
    search?.description ?? "",
    /only for tools action\.call can run/u,
  );

  const result = await call("action.call", {
    toolRef: "configured.echo",
    arguments: { text: "one call" },
    detail: "full",
  });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  const summary = actionCallOutputSchema.parse(result.structuredContent);
  assert.equal(summary.outcome, "succeeded");
  assert.ok(summary.content.some((item) => item.text.includes("one call")));
  const { content: text, ...withoutText } = summary;
  assert.deepEqual(JSON.parse(result.content[0]?.text ?? ""), withoutText);
  assert.deepEqual(result.content.slice(1), text);
  // The same plan, capability and receipt as action.plan then action.run.
  const plan = runtime.kernel.explain(summary.actionId);
  assert.equal(plan?.policy.decision, "allow");
  assert.equal(plan.envelope.tool.toolName, "echo");
  const record = runtime.store.getExecution(summary.executionId);
  assert.ok(record?.receipt);
  assert.equal(record.actionId, summary.actionId);
  assert.equal(
    record.capabilityId,
    `host-mediated:${summary.actionId.slice(7)}:1`,
  );
  assert.equal(record.receipt.receiptDigest, summary.receiptDigest);
  assert.equal(verifyExecutionReceipt(record.receipt, receiptSecret), true);
  const inspected = await call("action.inspect", {
    actionId: summary.actionId,
  });
  assert.equal(
    (inspected.structuredContent as { nextStep: string }).nextStep,
    "stop",
  );
  assert.deepEqual(counts(), { executions: 1, tokenUses: 1 });
});

test("action.call never runs a call that policy does not allow", async (context) => {
  for (const [decision, nextStep] of [
    ["approval_required", "await_approval"],
    ["deny", "stop"],
  ] as const) {
    const { call, counts } = await configuredRuntime(
      context,
      {
        effects: ["local_read"],
        heldApprovals: true,
        oneCall: ["configured.echo"],
      },
      ["local_read"],
      { local_read: decision },
    );
    const refused = await call("action.call", {
      toolRef: "configured.echo",
      arguments: { text: "x" },
    });
    assert.equal(refused.isError, true, decision);
    const body = JSON.parse(refused.content[0]?.text ?? "") as Record<
      string,
      unknown
    >;
    assert.deepEqual(
      { ...body, actionId: undefined },
      { error: "not_allowed", actionId: undefined, decision, nextStep },
    );
    assert.match(String(body.actionId), /^sha256:[0-9a-f]{64}$/u);
    assert.deepEqual(counts(), { executions: 0, tokenUses: 0 }, decision);
  }

  const { call, counts } = await configuredRuntime(context, {
    effects: ["local_read"],
    oneCall: ["configured.echo"],
  });
  // Arguments the tool can never accept, and a tool not configured here.
  const invalid = await call("action.call", {
    toolRef: "configured.echo",
    arguments: { text: 1 },
  });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0]?.text ?? "", /fail the input schema/u);
  const unlisted = await call("action.call", {
    toolRef: "configured.publish",
    arguments: { content: "x" },
  });
  assert.equal(unlisted.isError, true);
  assert.deepEqual(counts(), { executions: 0, tokenUses: 0 });
});

test("action.call tools must be catalog tools with only mediated effects", async (context) => {
  for (const oneCall of [["configured.publish"], ["configured.missing"]])
    await assert.rejects(
      configuredRuntime(context, { effects: ["local_read"], oneCall }),
      /One-call tool configured\.(publish|missing) must be a catalog tool with only mediated effects/u,
    );
  // Held approvals alone mediate no effect, so nothing can run in one call.
  await assert.rejects(
    configuredRuntime(context, {
      heldApprovals: true,
      oneCall: ["configured.echo"],
    }),
    /One-call tool configured\.echo/u,
  );
  for (const invalid of [
    { effects: ["local_read"], oneCall: [] },
    { effects: ["local_read"], oneCall: ["a", "a"] },
    { effects: ["local_read"], oneCall: [""] },
  ])
    assert.equal(
      mediationConfigSchema.safeParse(invalid).success,
      false,
      JSON.stringify(invalid),
    );
  const schema = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../schemas/runtime-config.schema.json", import.meta.url),
      ),
      "utf8",
    ),
  ) as { $defs: { mediation: object } };
  const validate = new Ajv2020({ strict: true }).compile(
    schema.$defs.mediation,
  );
  assert.equal(
    validate({ effects: ["local_read"], oneCall: ["graph.search_graph"] }),
    true,
  );
  for (const oneCall of [[], ["a", "a"], [""]])
    assert.equal(
      validate({ effects: ["local_read"], oneCall }),
      false,
      JSON.stringify(oneCall),
    );

  // Without the option, nothing changes.
  const plain = await configuredRuntime(context, { effects: ["local_read"] });
  assert.equal(
    (await plain.client.listTools()).tools.some(
      (tool) => tool.name === "action.call",
    ),
    false,
  );
  const found = (await plain.call("catalog.search", { query: "configured" }))
    .structuredContent as { tools: object[] };
  assert.ok(found.tools.every((entry) => !("inputSchema" in entry)));
  const search = (await plain.client.listTools()).tools.find(
    (tool) => tool.name === "catalog.search",
  );
  assert.equal(
    JSON.stringify(search?.outputSchema).includes("inputSchema"),
    false,
  );
});

test("action.call never takes a held approval that appears after planning", async (context) => {
  const { runtime, call } = await configuredRuntime(context, {
    effects: ["local_read"],
    heldApprovals: true,
    oneCall: ["configured.echo"],
  });
  const { mediator } = runtime;
  assert.ok(mediator);
  // An operator holds the new plan between action.call's plan and run.
  const run = mediator.run.bind(mediator);
  let held: string | undefined;
  mediator.run = (input) => {
    const plan = runtime.store.get(input.actionId);
    assert.ok(plan);
    const approval = createHeldApproval(plan, capabilitySecret);
    runtime.store.holdApproval(approval);
    held = approval.approvalId;
    return run(input);
  };
  const result = await call("action.call", {
    toolRef: "configured.echo",
    arguments: { text: "race" },
  });
  mediator.run = run;
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  const summary = actionCallOutputSchema.parse(result.structuredContent);
  assert.ok(held);
  assert.ok(
    runtime.store
      .getExecution(summary.executionId)
      ?.capabilityId.startsWith("host-mediated:"),
  );
  assert.equal(runtime.store.hasCapabilityUse(`host-held:${held}`), false);
  // The held approval is still the operator's to use through action.run.
  const later = await call("action.run", {
    actionId: summary.actionId,
    arguments: { text: "race" },
  });
  assert.equal(later.isError, undefined, JSON.stringify(later.content));
  assert.equal(runtime.store.hasCapabilityUse(`host-held:${held}`), true);
});
