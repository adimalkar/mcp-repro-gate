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
const timestamp = z.iso.datetime({ offset: true });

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
        sensitivityLabels: uniqueStrings,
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

export interface PolicyPreviewPlan {
  id: string;
  actionId: Digest;
  status: "unchanged" | "invalidated" | "undetermined";
  reason?: PolicyPreviewReason;
}

export interface PolicyPreviewReport {
  previewVersion: 1;
  policyDigest: { current: Digest; candidate: Digest; changed: boolean };
  summary: {
    cases: number;
    decisions: Record<DecisionChange, number> & { newDenials: number };
    plans: {
      checked: number;
      unchanged: number;
      invalidated: number;
      undetermined: number;
    };
  };
  /** One entry per case: the decision under each policy. */
  decisions: PolicyPreviewDecision[];
  /** One entry per plan case: whether the candidate invalidates the plan. */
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

function issuesText(error: z.ZodError, prefix: (string | number)[] = []) {
  // Paths, codes and key names only: never an input value.
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const path = [...prefix, ...issue.path].join(".") || "(root)";
      return issue.code === "unrecognized_keys"
        ? `${path}: unrecognized keys ${issue.keys.join(", ")}`
        : `${path}: ${issue.code}`;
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
    status: PolicyPreviewPlan["status"],
    reason?: PolicyPreviewReason,
  ): PolicyPreviewPlan => ({
    id: item.id,
    actionId: envelope.actionId,
    status,
    ...(reason === undefined ? {} : { reason }),
  });
  const refuse = (reason: PolicyPreviewReason, toolRefs: string[] = []) => ({
    decision: undetermined(item.id, toolRefs, reason),
    plan: planOf("undetermined", reason),
  });

  if (!verifyActionEnvelope(envelope))
    return refuse("envelope_digest_mismatch");
  const tools = toolsBoundBy(catalog, envelope).sort((left, right) =>
    left.toolRef.localeCompare(right.toolRef),
  );
  const toolRefs = tools.map((tool) => tool.toolRef);
  if (tools.length === 0) return refuse("plan_tool_not_in_catalog");
  if (envelope.authority.policyDigest !== digests.current)
    return refuse("planned_under_other_policy", toolRefs);

  const before = combined(current, tools);
  if (before === "ambiguous")
    return refuse("current_policy_ambiguous", toolRefs);
  if (before === "disagree")
    return refuse("current_aliases_disagree", toolRefs);

  // The plan is current. Any change to the policy digest invalidates it,
  // and every approval bound to it, whatever the candidate decides.
  const plan = planOf(
    digests.candidate === digests.current ? "unchanged" : "invalidated",
  );
  const after = combined(candidate, tools);
  if (after === "ambiguous")
    return {
      decision: undetermined(
        item.id,
        toolRefs,
        "candidate_policy_ambiguous",
        before,
      ),
      plan,
    };
  if (after === "disagree")
    return {
      decision: undetermined(
        item.id,
        toolRefs,
        "candidate_aliases_disagree",
        before,
      ),
      plan,
    };
  return {
    decision: {
      id: item.id,
      toolRefs,
      current: before,
      candidate: after,
      change: change(before, after),
    },
    plan,
  };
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
        invalidated: count(plans, (item) => item.status === "invalidated"),
        undetermined: count(plans, (item) => item.status === "undetermined"),
      },
    },
    decisions,
    plans,
  };
}
