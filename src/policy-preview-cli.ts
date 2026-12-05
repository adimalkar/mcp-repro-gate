import { isAbsolute } from "node:path";

import type * as z from "zod/v4";

import { readBoundedRegularFile } from "./bounded-file.js";
import { canonicalJson } from "./canonical-json.js";
import { issuesText, previewPolicyChange } from "./policy-preview.js";
import { runtimeConfigSchema } from "./runtime-config.js";
import { parseUniqueJson } from "./unique-json.js";

export interface PolicyPreviewIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const POLICY_PREVIEW_USAGE =
  "Usage: reprogate policy preview --config <absolute-path> (--candidate-config|--candidate-policy) <absolute-path> --cases <absolute-path>";

const MAX_DOCUMENT_BYTES = 1024 * 1024;

class UsageError extends Error {}

// Every input goes through one reader, stricter than `serve`: duplicate
// keys, malformed UTF-8 and a byte-order mark are refused, so the preview
// never evaluates a different document than the one on disk.
function readJsonDocument(path: string, label: string): unknown {
  const bytes = readBoundedRegularFile(path, label, MAX_DOCUMENT_BYTES);
  try {
    return parseUniqueJson(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    );
  } catch {
    throw new Error(`${label} is not valid UTF-8 JSON without duplicate keys`);
  }
}

type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

function readConfig(path: string, label: string): RuntimeConfig {
  const result = runtimeConfigSchema.safeParse(readJsonDocument(path, label));
  if (!result.success)
    throw new Error(
      `${label} is not a Runtime Configuration v1 document: ${issuesText(result.error)}`,
    );
  return result.data;
}

// The parts of a config other than its policy, in a comparable form.
function withoutPolicy(config: RuntimeConfig): Record<string, string> {
  const sections: Record<string, string> = {};
  for (const [key, value] of Object.entries(config)) {
    if (key === "policy") continue;
    sections[key] = canonicalJson(
      key === "catalog"
        ? [...config.catalog].sort((left, right) =>
            left.toolRef < right.toolRef ? -1 : 1,
          )
        : value,
    );
  }
  return sections;
}

function parseOptions(args: readonly string[]): Map<string, string> {
  const allowed = new Set([
    "--config",
    "--candidate-config",
    "--candidate-policy",
    "--cases",
  ]);
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index];
    const value = args[index + 1];
    if (
      option === undefined ||
      !allowed.has(option) ||
      options.has(option) ||
      value === undefined ||
      !isAbsolute(value)
    )
      throw new UsageError();
    options.set(option, value);
  }
  if (
    !options.has("--config") ||
    !options.has("--cases") ||
    options.has("--candidate-config") === options.has("--candidate-policy")
  )
    throw new UsageError();
  return options;
}

/**
 * `reprogate policy preview`: compare the policy of a runtime config with a
 * candidate over a cases file. Reads three files and writes one report; it
 * opens no database, starts no backend and needs no secret.
 */
export function runPolicyPreviewCli(
  args: readonly string[],
  io: PolicyPreviewIo,
): number {
  let options: Map<string, string>;
  try {
    if (args[0] !== "preview") throw new UsageError();
    options = parseOptions(args.slice(1));
  } catch {
    io.stderr(`${POLICY_PREVIEW_USAGE}\n`);
    return 2;
  }
  try {
    const configPath = options.get("--config");
    const casesPath = options.get("--cases");
    if (configPath === undefined || casesPath === undefined)
      throw new Error("Unreachable: checked options");
    const config = readConfig(configPath, "Config");
    const candidateConfigPath = options.get("--candidate-config");
    const candidatePolicyPath = options.get("--candidate-policy");
    let candidate: unknown;
    if (candidateConfigPath !== undefined) {
      const next = readConfig(candidateConfigPath, "Candidate config");
      // The catalog, mediation and every other section also decide what
      // runs. The preview attributes changes to the policy alone.
      const before = withoutPolicy(config);
      const after = withoutPolicy(next);
      const changed = [
        ...new Set([...Object.keys(before), ...Object.keys(after)]),
      ]
        .filter((key) => before[key] !== after[key])
        .sort();
      if (changed.length > 0)
        throw new Error(
          `The candidate config also changes ${changed.join(", ")}; the preview compares policies only`,
        );
      candidate = next.policy;
    } else if (candidatePolicyPath !== undefined)
      candidate = readJsonDocument(candidatePolicyPath, "Candidate policy");
    const report = previewPolicyChange({
      catalog: config.catalog,
      current: config.policy,
      candidate,
      cases: readJsonDocument(casesPath, "Cases file"),
    });
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    // Filesystem errors name the path the caller gave; nothing else from
    // the inputs is echoed.
    io.stderr(
      `${error instanceof Error ? error.message : "Policy preview failed"}\n`,
    );
    return 1;
  }
}
