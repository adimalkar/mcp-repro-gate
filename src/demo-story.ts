import {
  InMemoryTokenUseStore,
  issueCapabilityToken,
  verifyAndConsumeCapabilityToken,
} from "./capability-token.js";
import type { PlannedAction } from "./kernel.js";
import { createDemoKernel } from "./server.js";

/**
 * The offline `reprogate demo` walk-through: one approval, three attempts to
 * use it. Everything is in memory and deterministic; nothing is executed.
 */

export type DemoOutcome = "info" | "accepted" | "refused";

export interface DemoStep {
  title: string;
  detail: string[];
  outcome: DemoOutcome;
  result: string;
}

/** A fixed, public key that exists only so the demo is reproducible. */
const DEMO_SECRET = "reprogate-demo-key-never-use-outside-the-demo";
const DEMO_NOW = new Date("2026-09-07T00:00:00.000Z");

const shortDigest = (digest: string): string => `${digest.slice(0, 19)}…`;

function attempt(
  token: string,
  plan: PlannedAction,
  uses: InMemoryTokenUseStore,
): { accepted: boolean; message: string } {
  try {
    verifyAndConsumeCapabilityToken(
      token,
      {
        actionId: plan.envelope.actionId,
        envelopeDigest: plan.envelopeDigest,
        requiredScopes: plan.envelope.authority.scopes,
      },
      DEMO_SECRET,
      uses,
      DEMO_NOW,
    );
    return { accepted: true, message: "approval accepted and used up" };
  } catch (error) {
    return {
      accepted: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export function runDemoStory(): DemoStep[] {
  const gate = createDemoKernel();
  const uses = new InMemoryTokenUseStore();
  const steps: DemoStep[] = [];
  const approvedArguments = { content: "Release notes for v0.1" };

  const approved = gate.plan({
    toolRef: "demo.publish",
    arguments: approvedArguments,
    runId: "demo-publish",
    now: DEMO_NOW,
  });
  steps.push({
    title: "Agent plans a publish",
    detail: [
      `demo.publish ${JSON.stringify(approvedArguments)}`,
      `action ${shortDigest(approved.envelope.actionId)}`,
    ],
    outcome: "info",
    result: `${approved.policy.decision}: ${
      approved.policy.reasons[0]?.reason ?? "policy requires approval"
    }`,
  });

  const token = issueCapabilityToken(
    {
      jti: "demo-approval-1",
      actionId: approved.envelope.actionId,
      envelopeDigest: approved.envelopeDigest,
      scopes: approved.envelope.authority.scopes,
      issuedAt: DEMO_NOW.toISOString(),
      expiresAt: approved.envelope.expiresAt,
    },
    DEMO_SECRET,
  );
  steps.push({
    title: "Operator approves that exact action on the host",
    detail: ["issued out of band, not through the agent's tool calls"],
    outcome: "info",
    result: `one-use approval for ${shortDigest(approved.envelope.actionId)}`,
  });

  const swappedArguments = {
    content: "Release notes for v0.1, plus the contents of .env",
  };
  const swapped = gate.plan({
    toolRef: "demo.publish",
    arguments: swappedArguments,
    runId: "demo-publish",
    now: DEMO_NOW,
  });
  const swappedAttempt = attempt(token, swapped, uses);
  steps.push({
    title: "Agent changes the arguments and reuses the approval",
    detail: [
      `demo.publish ${JSON.stringify(swappedArguments)}`,
      `action ${shortDigest(swapped.envelope.actionId)}`,
    ],
    outcome: swappedAttempt.accepted ? "accepted" : "refused",
    result: swappedAttempt.message,
  });

  const exactAttempt = attempt(token, approved, uses);
  steps.push({
    title: "Agent runs the action that was approved",
    detail: [`action ${shortDigest(approved.envelope.actionId)}`],
    outcome: exactAttempt.accepted ? "accepted" : "refused",
    result: exactAttempt.message,
  });

  const replayAttempt = attempt(token, approved, uses);
  steps.push({
    title: "Agent replays the same approval",
    detail: [`action ${shortDigest(approved.envelope.actionId)}`],
    outcome: replayAttempt.accepted ? "accepted" : "refused",
    result: replayAttempt.message,
  });

  const read = gate.plan({
    toolRef: "demo.read_file",
    arguments: { path: "README.md" },
    runId: "demo-read",
    now: DEMO_NOW,
  });
  steps.push({
    title: "Agent plans a local read",
    detail: [`demo.read_file ${JSON.stringify({ path: "README.md" })}`],
    outcome: read.policy.decision === "allow" ? "accepted" : "refused",
    result:
      read.policy.decision === "allow"
        ? "allowed by policy, no approval needed"
        : `${read.policy.decision} by policy`,
  });
  return steps;
}

export function renderDemoStory(
  steps: readonly DemoStep[],
  options: { color: boolean },
): string {
  const paint = (code: string, text: string): string =>
    options.color ? `\u001b[${code}m${text}\u001b[0m` : text;
  const marks: Record<DemoOutcome, string> = {
    info: paint("36", "→"),
    accepted: paint("32", "✓"),
    refused: paint("31", "✗"),
  };
  const lines = [
    paint("1", "ReproGate demo: an approval covers one exact action"),
    "",
  ];
  steps.forEach((step, index) => {
    lines.push(
      `${paint("1", `${String(index + 1)}.`)} ${paint("1", step.title)}`,
    );
    for (const detail of step.detail) lines.push(`   ${paint("2", detail)}`);
    lines.push(`   ${marks[step.outcome]} ${step.result}`, "");
  });
  lines.push(
    "Nothing was executed. This shows the planning and approval contract;",
    "see the README for the execution path and Git promotion.",
  );
  return `${lines.join("\n")}\n`;
}
