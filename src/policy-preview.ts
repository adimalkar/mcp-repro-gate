import * as z from "zod/v4";

import { digestCanonical } from "./digest.js";
import { verifyActionEnvelope } from "./envelope.js";
import { toolsBoundBy } from "./kernel.js";
import { evaluatePolicy } from "./policy.js";
import { catalogToolSchema, policyV1Schema } from "./runtime-config.js";
import type {
  ActionEnvelopeV1,
  CatalogTool,
  Decision,
  Digest,
  EffectClass,
  PolicyV1,
} from "./types.js";

/** Longest rule id the preview reports, which bounds the report's size. */
const MAX_RULE_ID_LENGTH = 256;

/** Most cases one preview accepts. */
export const MAX_POLICY_PREVIEW_CASES = 1000;

const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const effectSchema = z.enum([
  "local_read",
  "local_write",
  "process_exec",
  "network_read",
  "network_write",
  "credential_use",
  "destructive",
]);
const uniqueStrings = z
  .array(z.string())
  .refine((items) => new Set(items).size === items.length, "Items repeat");
// The preview ignores expiry; the actionId check covers these fields.
const timestamp = z.string().min(1);

// Mirrors schemas/action-envelope.schema.json. An envelope carries digests
// of the arguments, never the arguments themselves.
const envelopeSchema = z
  .object({
    envelopeVersion: z.literal(1),
    actionId: digestSchema,
    runId: z.string().min(1),
    principal: z
      .object({
        host: z.string().min(1),
        clientVersion: z.string().optional(),
        subject: z.string().optional(),
        source: z.enum(["transport_verified", "client_asserted", "unknown"]),
      })
      .strict(),
    tool: z
      .object({
        serverRef: z.string().min(1),
        toolName: z.string().min(1),
        schemaDigest: digestSchema,
        artifactDigest: digestSchema.optional(),
        trustSource: z.literal("operator_catalog"),
      })
      .strict(),
    input: z
      .object({
        argumentsDigest: digestSchema,
        // Plans saved before the kernel removed repeated labels carry them.
        sensitivityLabels: z.array(z.string()),
      })
      .strict(),
    authority: z
      .object({
        policyDigest: digestSchema,
        effects: z
          .array(effectSchema)
          .min(1)
          .refine(
            (items) => new Set(items).size === items.length,
            "Items repeat",
          ),
        scopes: uniqueStrings,
        filesystemRoots: uniqueStrings,
        networkDestinations: uniqueStrings,
        secretHandles: uniqueStrings,
      })
      .strict(),
    observedWorkspace: z
      .object({
        source: z.literal("gateway_observed"),
        rootDigest: digestSchema,
        commit: z.string().optional(),
        treeDigest: digestSchema.optional(),
        dirtyDiffDigest: digestSchema.optional(),
      })
      .strict()
      .optional(),
    plannedAt: timestamp,
    expiresAt: timestamp,
  })
  .strict();

const caseIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u, "Invalid case id");
const toolCaseSchema = z
  .object({ id: caseIdSchema, toolRef: z.string().min(1).max(256) })
  .strict();
const planCaseSchema = z
  .object({ id: caseIdSchema, envelope: envelopeSchema })
  .strict();

const casesDocumentSchema = z
  .object({
    previewVersion: z.literal(1),
    cases: z.array(z.unknown()).min(1).max(MAX_POLICY_PREVIEW_CASES),
  })
  .strict();

type ToolCase = z.infer<typeof toolCaseSchema>;
type PlanCase = z.infer<typeof planCaseSchema>;

export type DecisionChange = "same" | "widened" | "narrowed" | "undetermined";

export type PolicyPreviewReason =
  | "unknown_tool"
  | "envelope_digest_mismatch"
  | "plan_tool_not_in_catalog"
  | "planned_under_other_policy"
  | "current_policy_ambiguous"
  | "candidate_policy_ambiguous"
  | "current_aliases_disagree"
  | "candidate_aliases_disagree";

export interface PolicyPreviewEffect {
  effect: EffectClass;
  current: { decision: Decision; ruleId: string } | null;
  candidate: { decision: Decision; ruleId: string } | null;
}

export interface PolicyPreviewDecision {
  id: string;
  /** Catalog tools the case resolves to; several for an aliased plan. */
  toolRefs: string[];
  current: Decision | null;
  candidate: Decision | null;
  change: DecisionChange;
  /** Per-effect rule attribution, for tool cases only. */
  effects?: PolicyPreviewEffect[];
  reason?: PolicyPreviewReason;
}

/**
 * Whether the gateway's binding check (`ReproGateKernel.currentDecision`,
 * which host-mediated runs and held approvals use) accepts the plan under
 * each policy. `stale`: accepted now, refused under the candidate.
 * `restored`: refused now, accepted again under the candidate.
 * `not_current`: refused under both.
 */
export type PlanStatus =
  "unchanged" | "stale" | "restored" | "not_current" | "undetermined";

export interface PolicyPreviewPlan {
  id: string;
  actionId: Digest;
  status: PlanStatus;
  /** Why the plan is refused now, for `not_current` and `restored`. */
  reason?: PolicyPreviewReason;
}

export interface PolicyPreviewReport {
  previewVersion: 1;
  policyDigest: { current: Digest; candidate: Digest; changed: boolean };
  summary: {
    cases: number;
    decisions: Record<DecisionChange, number> & { newDenials: number };
    plans: Record<PlanStatus, number> & { checked: number };
  };
  /** One entry per case: the decision under each policy. */
  decisions: PolicyPreviewDecision[];
  /** One entry per plan case: whether the gateway would still honour it. */
  plans: PolicyPreviewPlan[];
}

export interface PolicyPreviewInput {
  /** Validated here, as the runtime config validates them. */
  catalog: unknown;
  current: unknown;
  candidate: unknown;
  /** A cases document: `{ previewVersion: 1, cases: [...] }`. */
  cases: unknown;
}

const severity: Record<Decision, number> = {
  allow: 0,
  approval_required: 1,
  deny: 2,
};

/** A Zod error as paths and codes, safe to print for untrusted input. */
export function issuesText(
  error: z.ZodError,
  prefix: (string | number)[] = [],
): string {
  // Paths and codes only: never an input value or a caller's key name.
  // Paths are cut at the first segment the caller named, for the same reason.
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const path: string[] = [];
      for (const segment of [...prefix, ...issue.path]) {
        if (typeof segment === "number") path.push(String(segment));
        else if (
          typeof segment === "string" &&
          /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(segment)
        )
          path.push(segment);
        else {
          path.push("…");
          break;
        }
      }
      return `${path.join(".") || "(root)"}: ${issue.code}`;
    })
    .join("; ");
}

function parseOrThrow<T>(
  schema: z.ZodType<T>,
  value: unknown,
  label: string,
  prefix: (string | number)[] = [],
): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new Error(`${label} is invalid: ${issuesText(result.error, prefix)}`);
  return result.data;
}

/** Parse and check a cases document. Raw arguments are refused, not read. */
export function parsePolicyPreviewCases(
  value: unknown,
): (ToolCase | PlanCase)[] {
  const document = parseOrThrow(casesDocumentSchema, value, "Cases");
  const ids = new Set<string>();
  return document.cases.map((item, index) => {
    const isPlan =
      item !== null &&
      typeof item === "object" &&
      Object.hasOwn(item, "envelope");
    const parsed: ToolCase | PlanCase = isPlan
      ? parseOrThrow(planCaseSchema, item, "Cases", ["cases", index])
      : parseOrThrow(toolCaseSchema, item, "Cases", ["cases", index]);
    if (ids.has(parsed.id))
      throw new Error(
        `Cases are invalid: cases.${String(index)}: duplicate id`,
      );
    ids.add(parsed.id);
    return parsed;
  });
}

type Evaluation =
  | {
      decision: Decision;
      reasons: { effect: EffectClass; decision: Decision; ruleId: string }[];
    }
  | "ambiguous";

function evaluate(policy: PolicyV1, tool: CatalogTool): Evaluation {
  try {
    const result = evaluatePolicy(policy, tool.toolRef, tool.effects);
    return {
      decision: result.decision,
      reasons: result.reasons.map(({ effect, decision, ruleId }) => ({
        effect,
        decision,
        ruleId,
      })),
    };
  } catch {
    // The only failure for a valid catalog tool: tied rules that disagree.
    return "ambiguous";
  }
}

// The decision the gateway would give a plan bound to these aliases: one
// decision if every alias agrees, as ReproGateKernel.currentDecision does.
function combined(
  policy: PolicyV1,
  tools: CatalogTool[],
): Decision | "ambiguous" | "disagree" {
  let decision: Decision | undefined;
  for (const tool of tools) {
    const result = evaluate(policy, tool);
    if (result === "ambiguous") return "ambiguous";
    if (decision !== undefined && result.decision !== decision)
      return "disagree";
    decision = result.decision;
  }
  if (decision === undefined) throw new Error("No tools to evaluate");
  return decision;
}

function change(current: Decision, candidate: Decision): DecisionChange {
  const delta = severity[candidate] - severity[current];
  return delta === 0 ? "same" : delta < 0 ? "widened" : "narrowed";
}

function undetermined(
  id: string,
  toolRefs: string[],
  reason: PolicyPreviewReason,
  current: Decision | null = null,
  candidate: Decision | null = null,
): PolicyPreviewDecision {
  return { id, toolRefs, current, candidate, change: "undetermined", reason };
}

function previewTool(
  item: ToolCase,
  catalog: Map<string, CatalogTool>,
  current: PolicyV1,
  candidate: PolicyV1,
): PolicyPreviewDecision {
  const tool = catalog.get(item.toolRef);
  if (tool === undefined) return undetermined(item.id, [], "unknown_tool");
  const before = evaluate(current, tool);
  const after = evaluate(candidate, tool);
  const toolRefs = [tool.toolRef];
  if (before === "ambiguous")
    return undetermined(
      item.id,
      toolRefs,
      "current_policy_ambiguous",
      null,
      after === "ambiguous" ? null : after.decision,
    );
  if (after === "ambiguous")
    return undetermined(
      item.id,
      toolRefs,
      "candidate_policy_ambiguous",
      before.decision,
    );
  return {
    id: item.id,
    toolRefs,
    current: before.decision,
    candidate: after.decision,
    change: change(before.decision, after.decision),
    effects: before.reasons.map((reason, index) => {
      const next = after.reasons[index];
      if (next?.effect !== reason.effect)
        throw new Error("Policy reasons are not aligned by effect");
      return {
        effect: reason.effect,
        current: { decision: reason.decision, ruleId: reason.ruleId },
        candidate: { decision: next.decision, ruleId: next.ruleId },
      };
    }),
  };
}

function previewPlan(
  item: PlanCase,
  catalog: CatalogTool[],
  current: PolicyV1,
  candidate: PolicyV1,
  digests: { current: Digest; candidate: Digest },
): { decision: PolicyPreviewDecision; plan: PolicyPreviewPlan } {
  const envelope = item.envelope as ActionEnvelopeV1;
  const planOf = (
    status: PlanStatus,
    reason?: PolicyPreviewReason,
  ): PolicyPreviewPlan => ({
    id: item.id,
    actionId: envelope.actionId,
    status,
    ...(reason === undefined ? {} : { reason }),
  });

  if (!verifyActionEnvelope(envelope))
    return {
      decision: undetermined(item.id, [], "envelope_digest_mismatch"),
      plan: planOf("undetermined", "envelope_digest_mismatch"),
    };
  const tools = [...toolsBoundBy(catalog, envelope)].sort((left, right) =>
    left.toolRef.localeCompare(right.toolRef),
  );
  const toolRefs = tools.map((tool) => tool.toolRef);
  if (tools.length === 0)
    return {
      decision: undetermined(item.id, [], "plan_tool_not_in_catalog"),
      plan: planOf("not_current", "plan_tool_not_in_catalog"),
    };

  // The tool's decision under each policy, whatever policy the plan bound.
  const before = combined(current, tools);
  const after = combined(candidate, tools);
  const side = (
    result: Decision | "ambiguous" | "disagree",
    which: "current" | "candidate",
  ): PolicyPreviewReason | undefined =>
    result === "ambiguous"
      ? `${which}_policy_ambiguous`
      : result === "disagree"
        ? `${which}_aliases_disagree`
        : undefined;
  const beforeProblem = side(before, "current");
  const afterProblem = side(after, "candidate");
  const asDecision = (result: Decision | "ambiguous" | "disagree") =>
    result === "ambiguous" || result === "disagree" ? null : result;
  const beforeDecision = asDecision(before);
  const afterDecision = asDecision(after);
  const decision: PolicyPreviewDecision =
    beforeDecision !== null && afterDecision !== null
      ? {
          id: item.id,
          toolRefs,
          current: beforeDecision,
          candidate: afterDecision,
          change: change(beforeDecision, afterDecision),
        }
      : undetermined(
          item.id,
          toolRefs,
          beforeProblem ?? afterProblem ?? "current_policy_ambiguous",
          beforeDecision,
          afterDecision,
        );

  // A plan binds the digest of the whole policy. The gateway honours it
  // only under that exact policy, with one decision for its aliases.
  const bound = envelope.authority.policyDigest;
  const refusedNow =
    bound !== digests.current ? "planned_under_other_policy" : beforeProblem;
  const refusedLater =
    bound !== digests.candidate ? "planned_under_other_policy" : afterProblem;
  const status: PlanStatus =
    refusedNow === undefined
      ? refusedLater === undefined
        ? "unchanged"
        : "stale"
      : refusedLater === undefined
        ? "restored"
        : "not_current";
  return { decision, plan: planOf(status, refusedNow) };
}

/**
 * Compare two policies over caller-supplied cases without planning,
 * approving or executing anything. Cases name a catalog tool, or carry the
 * envelope of a persisted plan, which holds only digests of its arguments.
 * Policy decisions depend on the tool, never on arguments.
 */
export function previewPolicyChange(
  input: PolicyPreviewInput,
): PolicyPreviewReport {
  const catalogList = parseOrThrow(
    z.array(catalogToolSchema).min(1),
    input.catalog,
    "Catalog",
  ) as CatalogTool[];
  const catalog = new Map<string, CatalogTool>();
  for (const tool of catalogList) {
    if (catalog.has(tool.toolRef))
      throw new Error(`Duplicate catalog toolRef: ${tool.toolRef}`);
    catalog.set(tool.toolRef, tool);
  }
  const current = parseOrThrow(
    policyV1Schema,
    input.current,
    "Current policy",
  ) as PolicyV1;
  const candidate = parseOrThrow(
    policyV1Schema,
    input.candidate,
    "Candidate policy",
  ) as PolicyV1;
  for (const [label, policy] of [
    ["Current policy", current],
    ["Candidate policy", candidate],
  ] as const)
    if (policy.rules.some((rule) => rule.id.length > MAX_RULE_ID_LENGTH))
      throw new Error(
        `${label} has a rule id longer than ${String(MAX_RULE_ID_LENGTH)} characters, which the preview does not report`,
      );
  const cases = parsePolicyPreviewCases(input.cases);
  const digests = {
    current: digestCanonical(current),
    candidate: digestCanonical(candidate),
  };

  const decisions: PolicyPreviewDecision[] = [];
  const plans: PolicyPreviewPlan[] = [];
  for (const item of cases) {
    if ("envelope" in item) {
      const result = previewPlan(
        item,
        catalogList,
        current,
        candidate,
        digests,
      );
      decisions.push(result.decision);
      plans.push(result.plan);
    } else decisions.push(previewTool(item, catalog, current, candidate));
  }

  const count = <T>(items: T[], test: (item: T) => boolean) =>
    items.filter(test).length;
  return {
    previewVersion: 1,
    policyDigest: {
      ...digests,
      changed: digests.current !== digests.candidate,
    },
    summary: {
      cases: cases.length,
      decisions: {
        same: count(decisions, (item) => item.change === "same"),
        widened: count(decisions, (item) => item.change === "widened"),
        narrowed: count(decisions, (item) => item.change === "narrowed"),
        undetermined: count(
          decisions,
          (item) => item.change === "undetermined",
        ),
        newDenials: count(
          decisions,
          (item) =>
            item.candidate === "deny" &&
            item.current !== null &&
            item.current !== "deny",
        ),
      },
      plans: {
        checked: plans.length,
        unchanged: count(plans, (item) => item.status === "unchanged"),
        stale: count(plans, (item) => item.status === "stale"),
        restored: count(plans, (item) => item.status === "restored"),
        not_current: count(plans, (item) => item.status === "not_current"),
        undetermined: count(plans, (item) => item.status === "undetermined"),
      },
    },
    decisions,
    plans,
  };
}
