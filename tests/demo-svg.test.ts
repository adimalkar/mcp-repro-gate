import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { renderDemoSvg } from "../scripts/demo-svg.js";
import { runDemoStory } from "../src/demo-story.js";

test("the README demo image matches what reprogate demo prints", () => {
  const committed = readFileSync(
    new URL("../../docs/assets/demo.svg", import.meta.url),
    "utf8",
  );
  assert.equal(
    committed,
    renderDemoSvg(runDemoStory()),
    "docs/assets/demo.svg is stale: run npm run demo:svg",
  );
});
