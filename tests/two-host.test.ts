import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { mediationConfigSchema } from "../src/mediation.js";
import {
  createReportWriter,
  measure,
  mediationFor,
  pinnedDefinition,
  runTrials,
  trialSchedule,
  type Trial,
} from "../benchmarks/two-host.js";
import {
  SURFACES,
  wireCallFailed,
  wireSampleSchema,
} from "../benchmarks/two-host-wire.js";

function scratch(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "reprogate-two-host-test-"));
  t.after(() => {
    rmSync(path, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  return path;
}
const source = [
  "export function canonicalJson(input: unknown) {",
  "  if (input) {",
  "    const keys = Object.keys(record).sort();",
  "    return keys;",
  "  }",
  "  return [];",
  "}",
].join("\n");
const privateMarker = "discard-this-host-output";
const stubHost = `
const fs = require("node:fs");
const env=process.env;
const json = JSON.stringify({path: "src/canonical-json.ts", source: env.FIXTURE_SOURCE});
const answer = ({
  fenced: "\\n\`\`\`json\\n" + json + "\\n\`\`\`\\n",
  "fenced-plain": "\`\`\`\\n" + json + "\\n\`\`\`",
  "fenced-crlf": "\\x60\\x60\\x60json \\r\\n" + json + "\\r\\n\\x60\\x60\\x60",
  prose: "Here it is: " + json,
  "two-fences": "\`\`\`json\\n" + json + "\\n\`\`\`\\n\`\`\`json\\n" + json + "\\n\`\`\`",
})[env.FIXTURE_MODE] ?? json;
const answerEvent = {type: "item.completed", item: {type: "agent_message", text: answer}};
const calls = ["search_graph", "get_code_snippet"].map(name => ({
  method:"tools/call", bytes:37, error:false,
  ...(env.FIXTURE_SURFACE==="direct" ? {tool:name} : {tool:env.FIXTURE_SURFACE==="one-call" ? "action.call" : "action.run",graphTool:name}),
}));
fs.appendFileSync("wire.jsonl", calls.map(x=>JSON.stringify(x)).join("\\n")+"\\n");
if (env.FIXTURE_HOST === "codex") {
  console.log(JSON.stringify(answerEvent));
  console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:7}}));
} else {
  console.log(JSON.stringify({type:"result",is_error:false,result:answer,usage:{input_tokens:9}}));
}
if(env.FIXTURE_MODE==="truncated") process.stdout.write('{"incomplete":"'+env.FIXTURE_PRIVATE);
if(env.FIXTURE_MODE==="exit") { console.error(env.FIXTURE_PRIVATE); process.exitCode=17; }
if(env.FIXTURE_MODE==="wire") fs.appendFileSync("wire.jsonl", JSON.stringify({...calls[0], tool:env.FIXTURE_PRIVATE})+"\\n" + '{"bytes"');
`;
function fixtureRun(cwd: string, trial: Trial, answer: string, mode = "ok") {
  return measure(
    trial,
    source,
    cwd,
    [],
    {
      ...process.env,
      FIXTURE_HOST: trial.host,
      FIXTURE_SURFACE: trial.surface,
      FIXTURE_SOURCE: answer,
      FIXTURE_MODE: mode,
      FIXTURE_PRIVATE: privateMarker,
    },
    (_host, _args, options) =>
      spawnSync(process.execPath, ["-e", stubHost], options),
  );
}
test("rubric v3 uses exactly one complete exported function from the fixture", (t) => {
  const dir = scratch(t);
  const [trial] = trialSchedule(1, "a", "b");
  assert.ok(trial);
  const file = join(dir, trial.task.file);
  mkdirSync(join(dir, "src"));
  writeFileSync(
    file,
    "/* leading documentation */\r\n" +
      source.replaceAll("\n", "\r\n") +
      "\r\nexport const neighbor = 1;\r\n",
  );
  assert.equal(pinnedDefinition(dir, trial.task), source);
  for (const [answer, correct] of [
    [source.replaceAll("\n", "\r\n") + "\r\n", true],
    [source.slice(0, source.indexOf("  return [];")), false],
    [source.replace("return keys;", "return record;"), false],
    [source + "\nexport const neighbor = 1;", false],
  ] as const) {
    const run = fixtureRun(mkdtempSync(join(dir, "run-")), trial, answer);
    assert.equal(run.answerCorrect, correct);
    assert.equal(run.pass, correct);
    assert.equal(run.answerFenced, false);
  }
  // One fence around the whole answer passes and is recorded; anything
  // else around the JSON still fails.
  for (const [mode, correct, fenced] of [
    ["fenced", true, true],
    ["fenced-plain", true, true],
    ["fenced-crlf", true, true],
    ["prose", false, false],
    ["two-fences", false, false],
  ] as const) {
    const run = fixtureRun(mkdtempSync(join(dir, "run-")), trial, source, mode);
    assert.equal(run.answerCorrect, correct, mode);
    assert.equal(run.answerFenced, fenced, mode);
  }
  writeFileSync(file, source + "\n" + source);
  assert.throws(() => pinnedDefinition(dir, trial.task), /ambiguous/u);
});
test("the matrix checkpoints attempts, keeps sanitized failure rows and continues through the next host", (t) => {
  const dir = scratch(t);
  const plan = trialSchedule(1, "a", "b");
  const snapshots: string[][] = [];
  const modes = ["truncated", "exit", "wire", "ok"];
  let number = 0;
  const result = runTrials(
    plan,
    (trial) => {
      const mode = modes[number++];
      return fixtureRun(mkdtempSync(join(dir, "run-")), trial, source, mode);
    },
    () => {
      /* This fixture has no shared corpus. */
    },
    (rows) => {
      snapshots.push(rows.map((row) => row.state));
    },
  );
  assert.deepEqual(snapshots[0], Array(4).fill("unattempted"));
  assert.deepEqual(snapshots[1], [
    "started",
    "unattempted",
    "unattempted",
    "unattempted",
  ]);
  assert.deepEqual(snapshots.at(-1), ["failed", "failed", "failed", "passed"]);
  assert.deepEqual(
    result.map((r) => "failure" in r && r.failure),
    ["invalid_host_stream", "host_exit", "invalid_wire_stream", null],
  );
  assert.deepEqual(
    result.map((r) => ("status" in r ? r.status : null)),
    [0, 17, 0, 0],
  );
  assert.deepEqual(
    result.map((r) => "toolCallResponses" in r && r.toolCallResponses),
    [2, 2, 2, 2],
  );
  assert.ok(!JSON.stringify(result).includes(privateMarker));
  assert.ok(!JSON.stringify(result).includes("Object.keys"));
});
test("a changed corpus invalidates the current trial and leaves later trials unattempted", (t) => {
  const dir = scratch(t);
  let snapshot = "";
  assert.throws(
    () =>
      runTrials(
        trialSchedule(1, "a", "b"),
        (trial) => fixtureRun(dir, trial, source),
        () => {
          throw new Error(privateMarker);
        },
        (rows) => {
          snapshot = JSON.stringify(rows);
        },
      ),
    /Corpus verification failed/u,
  );
  assert.ok(!snapshot.includes(privateMarker));
  assert.deepEqual(
    (JSON.parse(snapshot) as { state: string }[]).map((r) => r.state),
    ["failed", "unattempted", "unattempted", "unattempted"],
  );
  const [invalid] = JSON.parse(snapshot) as {
    pass: boolean;
    failure: string;
    toolResultBytes: number;
    usage: { input_tokens: number };
  }[];
  assert.equal(invalid?.failure, "corpus_changed");
  assert.equal(invalid.pass, false);
  assert.equal(invalid.toolResultBytes, 74);
  assert.equal(invalid.usage.input_tokens, 7);
});

test("a timed-out host records a bounded failure", (t) => {
  const [trial] = trialSchedule(1, "a", "b");
  assert.ok(trial);
  const row = measure(
    trial,
    source,
    scratch(t),
    [],
    process.env,
    (_host, _args, options) => {
      assert.equal(options.killSignal, "SIGKILL");
      return spawnSync(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 2000)"],
        { ...options, timeout: 200 },
      );
    },
  );
  assert.equal(row.failure, "host_timeout");
  assert.equal(row.completed, false);
  assert.equal(row.pass, false);
});

test("the first benchmark checkpoint claims a fresh report and keeps concurrent writers out", (t) => {
  const path = join(scratch(t), "report.json");
  const owner = createReportWriter(path);
  const other = createReportWriter(path);
  owner({ state: "unattempted" });
  assert.throws(
    () => {
      other({ state: "started" });
    },
    { code: "EEXIST" },
  );
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    state: "unattempted",
  });
  writeFileSync(path + ".tmp", "unrelated");
  owner({ state: "passed" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { state: "passed" });
  assert.equal(readFileSync(path + ".tmp", "utf8"), "unrelated");
});

test("a graph setup failure leaves the report name available", (t) => {
  const dir = scratch(t);
  const report = join(dir, "result.json");
  const runner = fileURLToPath(
    new URL("../benchmarks/two-host.js", import.meta.url),
  );
  const result = spawnSync(process.execPath, [
    runner,
    join(dir, "missing-graph"),
    report,
    "a",
    "b",
    "1",
  ]);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(report), false);
});

test("repetitions rotate the surface order so each takes every position", (t) => {
  // Within each host, every surface takes every position equally often
  // whenever tasks × repetitions is a multiple of the surface count.
  for (const [surfaces, repetitions] of [
    [SURFACES, 4],
    [["facade", "views", "one-call"], 3],
    [["direct", "facade"], 2],
  ] as const) {
    const plan = trialSchedule(3, "a", "b", surfaces, repetitions);
    const n = surfaces.length;
    assert.equal(plan.length, 3 * 2 * n * repetitions);
    const blocks = Array.from({ length: plan.length / n }, (_, i) =>
      plan.slice(i * n, (i + 1) * n),
    );
    for (const block of blocks) {
      assert.deepEqual(
        block.map((trial) => trial.surface).sort(),
        [...surfaces].sort(),
      );
      assert.equal(new Set(block.map((trial) => trial.host)).size, 1);
    }
    for (const host of ["codex", "claude"])
      for (const surface of surfaces)
        for (let position = 0; position < n; position++)
          assert.equal(
            blocks.filter(
              (block) =>
                block[0]?.host === host && block[position]?.surface === surface,
            ).length,
            (3 * repetitions) / n,
            `${host} ${surface} ${String(position)}`,
          );
    assert.deepEqual(
      [...new Set(plan.map((trial) => trial.repetition))],
      Array.from({ length: repetitions }, (_, i) => i + 1),
    );
  }
  // Every façade surface is a valid mediation configuration.
  for (const surface of ["facade", "views", "one-call"] as const)
    assert.ok(mediationConfigSchema.safeParse(mediationFor(surface)).success);
  assert.deepEqual(mediationFor("one-call").oneCall, [
    "graph.search_graph",
    "graph.get_code_snippet",
  ]);
  assert.equal("oneCall" in mediationFor("views"), false);
  assert.equal("result" in mediationFor("facade"), false);
  // action.call results count as graph calls for a one-call trial.
  const [oneCall] = trialSchedule(1, "a", "b", SURFACES).filter(
    (trial) => trial.surface === "one-call",
  );
  assert.ok(oneCall);
  assert.equal(fixtureRun(scratch(t), oneCall, source).pass, true);
});

test("the wire recorder counts graph application errors on both surfaces", () => {
  const direct = { tool: "search_graph" } as const;
  const facade = { tool: "action.run", graphTool: "search_graph" } as const;
  const issue = { error: "index unavailable" };
  const text = [{ type: "text", text: JSON.stringify(issue) }];
  assert.equal(
    wireCallFailed(direct, { result: { structuredContent: issue } }),
    true,
  );
  assert.equal(wireCallFailed(direct, { result: { content: text } }), true);
  assert.equal(
    wireCallFailed(facade, {
      result: { structuredContent: { outcome: "succeeded", content: text } },
    }),
    true,
  );
  assert.equal(
    wireCallFailed(direct, {
      result: { content: [{ type: "text", text: '{"results":[]}' }] },
    }),
    false,
  );
  const oneCall = { tool: "action.call", graphTool: "search_graph" } as const;
  assert.equal(
    wireCallFailed(oneCall, {
      result: { structuredContent: { outcome: "succeeded", content: text } },
    }),
    true,
  );
  assert.equal(
    wireCallFailed(oneCall, {
      result: { structuredContent: { outcome: "failed", content: [] } },
    }),
    true,
  );
  assert.equal(
    wireCallFailed(oneCall, {
      result: { structuredContent: { outcome: "succeeded", content: [] } },
    }),
    false,
  );
});

test(
  "the stdio relay attributes interleaved full and compact plans and preserves failed executions",
  { timeout: 30_000 },
  async (t) => {
    const dir = scratch(t),
      log = join(dir, "wire.jsonl");
    const relay = fileURLToPath(
      new URL("../benchmarks/two-host-wire.js", import.meta.url),
    );
    const backend = `
const rl=require("node:readline").createInterface({input:process.stdin});
let first;
const send=(msg)=>console.log(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:msg.params.arguments.response}));
rl.on("line",line=>{const msg=JSON.parse(line);if(msg.id===1){first=msg;return;}send(msg);if(msg.id===2)send(first);});
`;
    const child = spawn(
      process.execPath,
      [relay, log, "facade", process.execPath, "-e", backend],
      { stdio: ["pipe", "pipe", "inherit"], signal: t.signal },
    );
    const closed = once(child, "close");
    const replies = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    const call = (id: number, name: string, args: Record<string, unknown>) =>
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        }) + "\n",
      );
    const reply = async () => {
      const next = await replies.next();
      assert.equal(next.done, false);
      return (JSON.parse(next.value) as { id: number }).id;
    };
    try {
      call(1, "action.plan", {
        response: {
          structuredContent: {
            detail: "compact",
            actionId: "a",
            toolRef: "graph.search_graph",
          },
        },
      });
      call(2, "action.plan", {
        response: {
          structuredContent: {
            detail: "full",
            envelope: {
              actionId: "b",
              tool: { serverRef: "graph", toolName: "get_code_snippet" },
            },
          },
        },
      });
      assert.deepEqual([await reply(), await reply()], [2, 1]);
      call(3, "action.plan", {
        response: {
          isError: true,
          structuredContent: {
            detail: "compact",
            actionId: "c",
            toolRef: "graph.search_graph",
          },
        },
      });
      await reply();
      for (const [id, actionId, outcome] of [
        [4, "b", "failed"],
        [5, "a", "succeeded"],
        [6, "c", "succeeded"],
      ] as const) {
        call(id, "action.run", {
          actionId,
          response: { structuredContent: { outcome } },
        });
        await reply();
      }
      // action.call names the tool itself; no plan precedes it.
      for (const [id, toolRef] of [
        [7, "graph.get_code_snippet"],
        [8, "other.search_graph"],
      ] as const) {
        call(id, "action.call", {
          toolRef,
          response: { structuredContent: { outcome: "succeeded" } },
        });
        await reply();
      }
      // A failed action.call still names its plan; a retry through
      // action.run is attributed to the same graph tool.
      call(9, "action.call", {
        toolRef: "graph.search_graph",
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "x", actionId: "d" }),
            },
          ],
        },
      });
      await reply();
      call(10, "action.run", {
        actionId: "d",
        response: { structuredContent: { outcome: "succeeded" } },
      });
      await reply();
    } finally {
      child.stdin.end();
      await closed;
    }
    const samples = readFileSync(log, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => wireSampleSchema.parse(JSON.parse(line)));
    assert.deepEqual(
      samples
        .filter((s) => s.tool === "action.run")
        .map((s) => [s.graphTool, s.error]),
      [
        ["get_code_snippet", true],
        ["search_graph", false],
        [undefined, false],
        ["search_graph", false],
      ],
    );
    assert.deepEqual(
      samples
        .filter((s) => s.tool === "action.call")
        .map((s) => [s.graphTool, s.error]),
      [
        ["get_code_snippet", false],
        [undefined, false],
        ["search_graph", true],
      ],
    );
  },
);
