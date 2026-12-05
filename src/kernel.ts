import { randomUUID } from "node:crypto";

import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";

import { digestCanonical } from "./digest.js";
import { createActionEnvelope, envelopeDigest } from "./envelope.js";
import { evaluatePolicy } from "./policy.js";
import type {
  ActionEnvelopeV1,
  CatalogTool,
  Decision,
  PolicyDecision,
  PolicyV1,
  Principal,
} from "./types.js";

export interface PlannedAction {
  envelope: ActionEnvelopeV1;
  envelopeDigest: ReturnType<typeof envelopeDigest>;
  policy: PolicyDecision;
}

export interface PlanInput {
  toolRef: string;
  arguments: unknown;
  principal?: Principal;
  runId?: string;
  now?: Date;
  ttlMs?: number;
}

export interface PlanStore {
  save(plan: PlannedAction): void;
  get(actionId: string): PlannedAction | undefined;
}

export class InMemoryPlanStore implements PlanStore {
  readonly #plans = new Map<string, PlannedAction>();

  save(plan: PlannedAction): void {
    this.#plans.set(plan.envelope.actionId, plan);
  }

  get(actionId: string): PlannedAction | undefined {
    return this.#plans.get(actionId);
  }
}

/**
 * Catalog tools whose identity, schema and authority still match what the
 * envelope bound. V1 envelopes omit the catalog alias, so several aliases
 * of one backend tool can match. Lazy, in catalog order, so a caller that
 * stops early never examines later tools.
 */
export function* toolsBoundBy(
  catalog: Iterable<CatalogTool>,
  envelope: ActionEnvelopeV1,
): Generator<CatalogTool, void, undefined> {
  const sameSet = (listed: string[] | undefined, bound: string[]) =>
    JSON.stringify([...new Set(listed ?? [])].sort()) ===
    JSON.stringify([...new Set(bound)].sort());
  for (const tool of catalog)
    if (
      tool.serverRef === envelope.tool.serverRef &&
      tool.toolName === envelope.tool.toolName &&
      tool.artifactDigest === envelope.tool.artifactDigest &&
      digestCanonical(tool.inputSchema) === envelope.tool.schemaDigest &&
      sameSet(tool.effects, envelope.authority.effects) &&
      sameSet(tool.scopes, envelope.authority.scopes) &&
      sameSet(tool.filesystemRoots, envelope.authority.filesystemRoots) &&
      sameSet(
        tool.networkDestinations,
        envelope.authority.networkDestinations,
      ) &&
      sameSet(tool.secretHandles, envelope.authority.secretHandles) &&
      sameSet(tool.sensitivityLabels, envelope.input.sensitivityLabels)
    )
      yield tool;
}

export class ReproGateKernel {
  readonly #catalog: Map<string, CatalogTool>;
  readonly #policy: PolicyV1;
  readonly #plans: PlanStore;

  constructor(
    tools: CatalogTool[],
    policy: PolicyV1,
    plans: PlanStore = new InMemoryPlanStore(),
  ) {
    this.#catalog = new Map(tools.map((tool) => [tool.toolRef, tool]));
    if (this.#catalog.size !== tools.length) {
      throw new Error("Catalog contains duplicate toolRef values");
    }
    this.#policy = policy;
    this.#plans = plans;
  }

  // Same validator settings as the executor, so a plan that passes here
  // cannot be refused at execution for its arguments' shape alone.
  readonly #validator = new Ajv2020({
    allErrors: true,
    strict: true,
    addUsedSchema: false,
  });
  readonly #validators = new Map<string, ValidateFunction>();

  #validate(tool: CatalogTool): ValidateFunction {
    let validate = this.#validators.get(tool.toolRef);
    if (validate === undefined) {
      try {
        validate = this.#validator.compile(
          tool.inputSchema as object | boolean,
        );
      } catch {
        throw new Error(
          `Catalog input schema for ${tool.toolRef} cannot be compiled`,
        );
      }
      this.#validators.set(tool.toolRef, validate);
    }
    return validate;
  }

  search(query: string, limit = 10): CatalogTool[] {
    const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
    return [...this.#catalog.values()]
      .map((tool) => {
        const haystack = `${tool.toolRef} ${tool.description}`.toLowerCase();
        return {
          tool,
          score: terms.reduce(
            (score, term) => score + (haystack.includes(term) ? 1 : 0),
            0,
          ),
        };
      })
      .filter(({ score }) => terms.length === 0 || score > 0)
      .sort(
        (left, right) =>
          right.score - left.score ||
          left.tool.toolRef.localeCompare(right.tool.toolRef),
      )
      .slice(0, Math.max(0, Math.min(limit, 50)))
      .map(({ tool }) => tool);
  }

  describe(toolRef: string): CatalogTool | undefined {
    return this.#catalog.get(toolRef);
  }

  plan(input: PlanInput): PlannedAction {
    const tool = this.#catalog.get(input.toolRef);
    if (tool === undefined) {
      throw new Error(`Unknown catalog tool: ${input.toolRef}`);
    }

    // Refuse arguments the tool can never accept before anything is bound,
    // persisted or shown to an approver. Messages name schema paths only.
    const validate = this.#validate(tool);
    if (!validate(input.arguments)) {
      throw new Error(
        `Arguments fail the input schema of ${tool.toolRef}: ${this.#validator.errorsText(
          validate.errors,
        )}`,
      );
    }

    const now = input.now ?? new Date();
    const ttlMs = input.ttlMs ?? 5 * 60 * 1000;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new Error("ttlMs must be a positive safe integer");
    }
    const policy = evaluatePolicy(this.#policy, tool.toolRef, tool.effects);
    const envelope = createActionEnvelope({
      envelopeVersion: 1,
      runId: input.runId ?? randomUUID(),
      principal: input.principal ?? {
        host: "unknown-mcp-host",
        source: "unknown",
      },
      tool: {
        serverRef: tool.serverRef,
        toolName: tool.toolName,
        schemaDigest: digestCanonical(tool.inputSchema),
        trustSource: "operator_catalog",
        ...(tool.artifactDigest === undefined
          ? {}
          : { artifactDigest: tool.artifactDigest }),
      },
      input: {
        argumentsDigest: digestCanonical(input.arguments),
        // Unique, as the envelope schema requires. Bindings compare sets,
        // so plans saved with repeated labels stay current.
        sensitivityLabels: [...new Set(tool.sensitivityLabels ?? [])].sort(),
      },
      authority: {
        policyDigest: policy.policyDigest,
        effects: [...new Set(tool.effects)].sort(),
        scopes: [...new Set(tool.scopes ?? [])].sort(),
        filesystemRoots: [...new Set(tool.filesystemRoots ?? [])].sort(),
        networkDestinations: [
          ...new Set(tool.networkDestinations ?? []),
        ].sort(),
        secretHandles: [...new Set(tool.secretHandles ?? [])].sort(),
      },
      plannedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    });
    const plan = { envelope, envelopeDigest: envelopeDigest(envelope), policy };
    this.#plans.save(plan);
    return plan;
  }

  /**
   * The decision the live catalog and policy would give this envelope now,
   * or undefined if its tool, schema, authority or policy has changed.
   */
  currentDecision(envelope: ActionEnvelopeV1): Decision | undefined {
    let decision: Decision | undefined;
    for (const tool of toolsBoundBy(this.#catalog.values(), envelope)) {
      const policy = evaluatePolicy(this.#policy, tool.toolRef, tool.effects);
      // V1 envelopes omit the catalog alias. Conflicting decisions for the
      // same bound identity cannot be attributed to the original plan.
      if (
        policy.policyDigest !== envelope.authority.policyDigest ||
        (decision !== undefined && policy.decision !== decision)
      )
        return undefined;
      decision = policy.decision;
    }
    return decision;
  }

  explain(actionId: string): PlannedAction | undefined {
    return this.#plans.get(actionId);
  }
}
