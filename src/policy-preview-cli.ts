import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

import { canonicalJson } from "./canonical-json.js";
import { previewPolicyChange } from "./policy-preview.js";
import { readRuntimeConfigPolicy } from "./runtime-config.js";
import { parseUniqueJson } from "./unique-json.js";

export interface PolicyPreviewIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const POLICY_PREVIEW_USAGE =
  "Usage: reprogate policy preview --config <absolute-path> (--candidate-config|--candidate-policy) <absolute-path> --cases <absolute-path>";

const MAX_DOCUMENT_BYTES = 1024 * 1024;

class UsageError extends Error {}

// Duplicate keys are refused: a reader that kept a different one than the
// writer intended would preview something other than the file on disk.
function readJsonDocument(path: string, label: string): unknown {
  const descriptor = openSync(path, "r");
  let bytes: Buffer;
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`${label} must be a regular file`);
    if (stat.size > MAX_DOCUMENT_BYTES)
      throw new Error(`${label} exceeds the 1 MiB limit`);
    bytes = readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  if (bytes.byteLength > MAX_DOCUMENT_BYTES)
    throw new Error(`${label} exceeds the 1 MiB limit`);
  try {
    return parseUniqueJson(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    throw new Error(`${label} is not valid UTF-8 JSON without duplicate keys`);
  }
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
  const option = (name: string) => options.get(name);
  try {
    const configPath = option("--config");
    const casesPath = option("--cases");
    if (configPath === undefined || casesPath === undefined)
      throw new Error("Unreachable: checked options");
    const { catalog, policy } = readRuntimeConfigPolicy(configPath);
    const candidateConfigPath = option("--candidate-config");
    const candidatePolicyPath = option("--candidate-policy");
    let candidate: unknown;
    if (candidateConfigPath !== undefined) {
      const next = readRuntimeConfigPolicy(candidateConfigPath);
      // A catalog change moves decisions for reasons the preview does not
      // attribute. Compare policies over one catalog.
      const byRef = (tools: typeof catalog) =>
        canonicalJson(
          [...tools].sort((left, right) =>
            left.toolRef < right.toolRef ? -1 : 1,
          ),
        );
      if (byRef(next.catalog) !== byRef(catalog))
        throw new Error(
          "The candidate config has a different catalog; the preview compares policies over one catalog",
        );
      candidate = next.policy;
    } else if (candidatePolicyPath !== undefined)
      candidate = readJsonDocument(candidatePolicyPath, "Candidate policy");
    const report = previewPolicyChange({
      catalog,
      current: policy,
      candidate,
      cases: readJsonDocument(casesPath, "Cases file"),
    });
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    io.stderr(
      `${error instanceof Error ? error.message : "Policy preview failed"}\n`,
    );
    return 1;
  }
}
