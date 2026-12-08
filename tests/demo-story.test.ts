import assert from "node:assert/strict";
import test from "node:test";

import { renderDemoStory, runDemoStory } from "../src/demo-story.js";

test("the demo refuses changed arguments and replays, and accepts the exact action once", () => {
  const steps = runDemoStory();
  assert.deepEqual(
    steps.map((step) => step.outcome),
    ["info", "info", "refused", "accepted", "refused", "accepted"],
  );
  assert.match(steps[0]?.result ?? "", /^approval_required: /u);
  assert.equal(
    steps[2]?.result,
    "Capability token is bound to a different action",
  );
  assert.equal(steps[4]?.result, "Capability token has already been consumed");
  const [planned, , swapped] = steps;
  assert.ok(planned && swapped);
  assert.notEqual(planned.detail[1], swapped.detail[1]);
});

test("the demo is deterministic and its plain rendering has no escape codes", () => {
  const first = renderDemoStory(runDemoStory(), { color: false });
  assert.equal(renderDemoStory(runDemoStory(), { color: false }), first);
  assert.ok(!first.includes("\u001b"));
  assert.match(first, /Nothing was executed\./u);
  assert.ok(
    renderDemoStory(runDemoStory(), { color: true }).includes("\u001b[31m✗"),
  );
});
