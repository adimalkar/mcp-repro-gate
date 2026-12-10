import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { demoCatalog, demoPolicy } from "./demo-config.js";
import type { ReproGateExecutor } from "./executor.js";
import {
  actionCallOutputSchema,
  actionCallStrikesOutputSchema,
  actionIdInputSchema,
  actionInspectOutputSchema,
  actionRunOutputSchema,
  actionRunStrikesOutputSchema,
  actionPlanOutputSchema,
  catalogDescribeOutputSchema,
  catalogSearchOneCallOutputSchema,
  catalogSearchOutputSchema,
  compactPlan,
  describeCatalogTool,
  fullPlan,
  nextStepFor,
  policyExplainOutputSchema,
  toolRefInputSchema,
} from "./facade.js";
import type { HandoffService } from "./handoff.js";
import {
  MediationError,
  StrikeCountedError,
  type HostMediator,
} from "./mediation.js";
import {
  HandoffError,
  handoffAdoptSchema,
  handoffStatusInputSchema,
  handoffStatusSchema,
  handoffUpdateSchema,
} from "./handoff-contract.js";
import {
  handoffEndSchema,
  handoffJoinResultSchema,
  handoffJoinSchema,
  handoffNoteSchema,
  handoffSessionResultSchema,
} from "./handoff-session-contract.js";
import { ReproGateKernel } from "./kernel.js";

const HANDOFF_INSTRUCTIONS =
  "This server keeps handoff context for the workspace so another agent can resume your work, even if you stop abruptly. At the start, use the handoff session ID your client hook gave you, or call handoff_join and read its brief. After each meaningful step, call handoff_note with a short progress, blocker or decision note. When you finish, call handoff_end with a summary and handoff_update for the shared summary. If the handoff document was changed outside this server or was never recorded, read it, and if it is right, call handoff_adopt with its digest. Handoff context is advisory: it never authorizes actions.";

// Error results carry text only, so they never have to satisfy outputSchema.
function errorResult(value: { error: string } & Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    isError: true,
  };
}

function error(message: string) {
  return errorResult({ error: message });
}

// Compact JSON: the mirror carries the same data without indentation.
function result(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

// Stable codes only: never echo file contents, SQL, or host paths.
function handoffResult(operation: () => unknown) {
  try {
    return result(operation());
  } catch (error) {
    const code = error instanceof HandoffError ? error.code : "unavailable";
    return {
      content: [
        { type: "text" as const, text: JSON.stringify({ error: code }) },
      ],
      isError: true,
    };
  }
}

// The shared result of action.run and action.call: a compact summary, then
// the bounded downstream text for text-only and structured-only hosts.
async function mediatedRun(
  mediator: HostMediator,
  actionId: string,
  toolArguments: Record<string, unknown>,
  detail: "compact" | "full",
  extra: { actionId?: string },
  mediatedOnly = false,
) {
  try {
    const run = await mediator.run({
      actionId,
      arguments: toolArguments,
      mediatedOnly,
    });
    const summary = {
      detail,
      ...extra,
      executionId: run.executionId,
      outcome: run.outcome,
      truncated: run.truncated,
      redactions: run.redactions,
      omittedItems: run.omittedItems,
      ...(run.strikes === undefined ? {} : { strikes: run.strikes }),
      ...(detail === "full"
        ? {
            receiptDigest: run.receiptDigest,
            resultDigest: run.resultDigest,
          }
        : {}),
    };
    // Hosts differ: some show the model only text content, others
    // only structuredContent. Both carry the bounded text. The text
    // side sends it unescaped after the summary's JSON, rather than
    // inside a JSON-escaped mirror of the whole result.
    return {
      content: [
        { type: "text" as const, text: JSON.stringify(summary) },
        ...run.content,
      ],
      structuredContent: { ...summary, content: run.content },
    };
  } catch (runError) {
    // Refusals are stable codes; executor failures keep their message.
    // Executor and downstream messages are bounded and redacted too.
    if (runError instanceof MediationError && runError.strikes !== undefined)
      return errorResult({
        error: runError.code,
        ...extra,
        resolverToolRef: runError.strikes.resolverToolRef,
        failures: runError.strikes.failures,
      });
    // A counted executor error tells the agent how close it is.
    if (runError instanceof StrikeCountedError)
      return errorResult({
        error: mediator.redactMessage(runError.message),
        ...extra,
        strikes: runError.strikes,
      });
    return errorResult({
      error:
        runError instanceof MediationError
          ? runError.code
          : mediator.redactMessage(
              runError instanceof Error
                ? runError.message
                : "Unknown execution error",
            ),
      ...extra,
    });
  }
}

export function createDemoKernel(): ReproGateKernel {
  return new ReproGateKernel(demoCatalog, demoPolicy);
}

export function createReproGateServer(
  kernel = createDemoKernel(),
  executor?: ReproGateExecutor,
  handoff?: HandoffService,
  mediator?: HostMediator,
): McpServer {
  const server = new McpServer(
    { name: "mcp-repro-gate", version: "0.0.0" },
    handoff?.config.allowUpdates === true
      ? { instructions: HANDOFF_INSTRUCTIONS }
      : {},
  );

  const nextStep = (plan: ReturnType<ReproGateKernel["plan"]>) =>
    executor && mediator
      ? mediator.nextStep(plan)
      : nextStepFor(plan, executor !== undefined);
  // Tools action.call can run; registered only with an executor.
  const oneCall = new Set(
    executor !== undefined && mediator !== undefined
      ? mediator.oneCallTools
      : [],
  );
  const readOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  server.registerTool(
    "catalog.search",
    {
      description:
        oneCall.size === 0
          ? "Search the trusted downstream tool catalog by name and description; returns no schemas. Use catalog.describe for one tool's input schema"
          : "Search the trusted downstream tool catalog by name and description. Returns the input schema only for tools action.call can run. Use catalog.describe for any other tool's input schema",
      inputSchema: z.object({
        query: z.string().default(""),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      outputSchema:
        oneCall.size === 0
          ? catalogSearchOutputSchema
          : catalogSearchOneCallOutputSchema,
      annotations: readOnly,
    },
    ({ query, limit }) =>
      result({
        tools: kernel.search(query, limit).map((tool) => ({
          toolRef: tool.toolRef,
          description: tool.description,
          effects: tool.effects,
          ...(oneCall.has(tool.toolRef)
            ? { inputSchema: tool.inputSchema }
            : {}),
        })),
      }),
  );

  server.registerTool(
    "catalog.describe",
    {
      description:
        "Return one catalog tool's input schema, effects, declared authority and the schemaDigest a plan for it binds",
      inputSchema: z.object({ toolRef: toolRefInputSchema }),
      outputSchema: catalogDescribeOutputSchema,
      annotations: readOnly,
    },
    ({ toolRef }) => {
      const tool = kernel.describe(toolRef);
      if (tool === undefined) {
        return error(`Unknown catalog tool: ${toolRef}`);
      }
      return result(describeCatalogTool(tool));
    },
  );

  server.registerTool(
    "action.plan",
    {
      description:
        'Create and persist a digest-bound action envelope and evaluate deterministic policy; never executes. Returns a compact summary with decision, reasonCodes and nextStep; pass detail "full" or call action.inspect for the full envelope',
      inputSchema: z.object({
        toolRef: toolRefInputSchema,
        arguments: z.unknown(),
        detail: z.enum(["compact", "full"]).default("compact"),
      }),
      outputSchema: actionPlanOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    ({ toolRef, arguments: toolArguments, detail }) => {
      try {
        const plan = kernel.plan({ toolRef, arguments: toolArguments });
        return result(
          detail === "full"
            ? fullPlan(plan, nextStep(plan))
            : compactPlan(plan, toolRef, nextStep(plan)),
        );
      } catch (planError) {
        return error(
          planError instanceof Error
            ? planError.message
            : "Unknown planning error",
        );
      }
    },
  );

  server.registerTool(
    "action.inspect",
    {
      description:
        "Return the complete persisted plan (envelope, envelope digest and policy decision) for one actionId",
      inputSchema: z.object({ actionId: actionIdInputSchema }),
      outputSchema: actionInspectOutputSchema,
      annotations: readOnly,
    },
    ({ actionId }) => {
      const plan = kernel.explain(actionId);
      if (plan === undefined) return error(`Unknown actionId: ${actionId}`);
      return result(fullPlan(plan, nextStep(plan)));
    },
  );

  server.registerTool(
    "policy.explain",
    {
      description:
        "Explain the deterministic decision for a previously planned action",
      inputSchema: z.object({ actionId: actionIdInputSchema }),
      outputSchema: policyExplainOutputSchema,
      annotations: readOnly,
    },
    ({ actionId }) => {
      const plan = kernel.explain(actionId);
      if (plan === undefined) return error(`Unknown actionId: ${actionId}`);
      return result({ actionId, policy: plan.policy });
    },
  );

  if (executor !== undefined) {
    server.registerTool(
      "action.execute",
      {
        description:
          "Execute one previously planned action using an exact, one-use out-of-band approval capability",
        inputSchema: z.object({
          actionId: z.string().min(1),
          arguments: z.record(z.string(), z.unknown()),
          capabilityToken: z.string().min(1),
        }),
        // Downstream effects are operator-defined; claim nothing narrower.
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ actionId, arguments: toolArguments, capabilityToken }) => {
        try {
          return result(
            await executor.execute({
              actionId,
              arguments: toolArguments,
              capabilityToken,
            }),
          );
        } catch (executionError) {
          // Unchanged result shape: execute declares no outputSchema.
          return {
            ...result({
              error:
                executionError instanceof Error
                  ? executionError.message
                  : "Unknown execution error",
            }),
            isError: true,
          };
        }
      },
    );
  }

  if (executor !== undefined && mediator !== undefined) {
    const gate = mediator.strikeGate;
    server.registerTool(
      "action.run",
      {
        description: `Run one previously planned action without passing a token: either a plan that policy allows with only host-mediated read effects, or, when enabled, a plan an operator approved on the host. The host issues the one-use capability. Returns a compact summary and redacted, bounded downstream text; detail "full" adds receipt digests${
          gate === undefined
            ? ""
            : `. After ${String(gate.limit)} consecutive failures of one tool, its runs are refused with resolve_required until ${gate.resolverToolRef} succeeds through action.run: plan and run it with the error before retrying`
        }`,
        inputSchema: z.object({
          actionId: actionIdInputSchema,
          arguments: z.record(z.string(), z.unknown()),
          detail: z.enum(["compact", "full"]).default("compact"),
        }),
        outputSchema:
          gate === undefined
            ? actionRunOutputSchema
            : actionRunStrikesOutputSchema,
        // Held approvals let operator-approved plans write, so claim
        // nothing narrower than action.execute does.
        annotations: {
          readOnlyHint: false,
          destructiveHint: mediator.runsApprovedPlans,
          idempotentHint: false,
          openWorldHint: mediator.mediatesNetwork || mediator.runsApprovedPlans,
        },
      },
      async ({ actionId, arguments: toolArguments, detail }) =>
        mediatedRun(mediator, actionId, toolArguments, detail, {}),
    );

    const [firstOneCall, ...otherOneCalls] = mediator.oneCallTools;
    if (firstOneCall !== undefined)
      server.registerTool(
        "action.call",
        {
          description: `Plan and run one of these read-only catalog tools in a single call: ${[firstOneCall, ...otherOneCalls].join(", ")}. catalog.search returns their input schemas. The plan, policy check, host-issued capability and receipt are the same as action.plan followed by action.run. A call that policy does not allow is planned but never run: the refusal gives its actionId, decision and nextStep. Returns a compact summary with the actionId and redacted, bounded downstream text`,
          inputSchema: z.object({
            toolRef: z.enum([firstOneCall, ...otherOneCalls]),
            arguments: z.record(z.string(), z.unknown()),
            detail: z.enum(["compact", "full"]).default("compact"),
          }),
          outputSchema:
            gate === undefined
              ? actionCallOutputSchema
              : actionCallStrikesOutputSchema,
          // Only listed tools whose every effect is a mediated read run
          // here, but each call stores a plan and a receipt in ReproGate's
          // own ledger, as action.plan and action.run do: not read-only.
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: [firstOneCall, ...otherOneCalls].some(
              (toolRef) =>
                kernel.describe(toolRef)?.effects.includes("network_read") ===
                true,
            ),
          },
        },
        async ({ toolRef, arguments: toolArguments, detail }) => {
          let plan: ReturnType<ReproGateKernel["plan"]>;
          try {
            plan = kernel.plan({ toolRef, arguments: toolArguments });
          } catch (planError) {
            return error(
              planError instanceof Error
                ? planError.message
                : "Unknown planning error",
            );
          }
          const actionId = plan.envelope.actionId;
          // Never a held approval or anything policy does not allow.
          if (plan.policy.decision !== "allow")
            return errorResult({
              error: "not_allowed",
              actionId,
              decision: plan.policy.decision,
              nextStep: nextStep(plan),
            });
          return mediatedRun(
            mediator,
            actionId,
            toolArguments,
            detail,
            { actionId },
            true,
          );
        },
      );
  }

  if (handoff !== undefined) {
    server.registerTool(
      "handoff_status",
      {
        description:
          "Report the host-configured workspace handoff state with revision, digests and counts; set includeContext for the caller-asserted context, brief for a bounded resume brief with session states and observed Git state, or sessionId for that session's lane: its notes and subagents. Advisory only: it never authorizes actions",
        inputSchema: handoffStatusInputSchema,
        outputSchema: handoffStatusSchema,
        annotations: readOnly,
      },
      (input) => handoffResult(() => handoff.status(input)),
    );
    if (handoff.config.allowUpdates) {
      server.registerTool(
        "handoff_update",
        {
          description:
            "Record a new caller-asserted handoff revision for the host-configured workspace and project it to .agent/handoff.md. Requires the expected revision and document digest from handoff_status; retry with the same updateId. Advisory only: it never authorizes actions or changes plans",
          inputSchema: handoffUpdateSchema,
          outputSchema: handoffStatusSchema,
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
        (input) => handoffResult(() => handoff.update(input)),
      );
      server.registerTool(
        "handoff_adopt",
        {
          description:
            "Record .agent/handoff.md as it is now as a new handoff revision, after a person edited or synced it, or to import a file that was kept by hand. Changes no file. Read the document first: pass the revision and documentDigest from handoff_status, so a later edit is not accepted by mistake; retry with the same updateId. The goal and lists a brief shows are extracted from the document's shared headings. Advisory only: it never authorizes actions",
          inputSchema: handoffAdoptSchema,
          outputSchema: handoffStatusSchema,
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
        (input) => handoffResult(() => handoff.adopt(input)),
      );
      const appendOnly = {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      };
      server.registerTool(
        "handoff_join",
        {
          description:
            "Start a handoff session for this agent or subagent and get a bounded resume brief: interrupted and failed sessions, recent blockers and decisions, and the workspace Git state observed now. Skip it if a client hook already gave you a session ID. Advisory only",
          inputSchema: handoffJoinSchema,
          outputSchema: handoffJoinResultSchema,
          annotations: appendOnly,
        },
        (input) => handoffResult(() => handoff.join(input)),
      );
      server.registerTool(
        "handoff_note",
        {
          description:
            "Append one short note (progress, blocker, decision, next or result) to your handoff session after each meaningful step, so work survives if you stop abruptly. Notes from different agents never conflict. Known credential shapes are redacted. Advisory only",
          inputSchema: handoffNoteSchema,
          outputSchema: handoffSessionResultSchema,
          annotations: appendOnly,
        },
        (input) => handoffResult(() => handoff.note(input)),
      );
      server.registerTool(
        "handoff_end",
        {
          description:
            "End your handoff session normally, with an optional summary recorded as its result. A session that never ends reads as interrupted to the next agent. Advisory only",
          inputSchema: handoffEndSchema,
          outputSchema: handoffSessionResultSchema,
          annotations: appendOnly,
        },
        (input) => handoffResult(() => handoff.end(input)),
      );
    }
  }

  return server;
}
