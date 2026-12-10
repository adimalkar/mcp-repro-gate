import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { DemoStep } from "../src/demo-story.js";
import { runDemoStory } from "../src/demo-story.js";

/**
 * Renders `reprogate demo` as an animated terminal SVG for the README.
 * tests/demo-svg.test.ts fails if docs/assets/demo.svg drifts from this output;
 * regenerate it with `npm run demo:svg`.
 */

type Tone = "prompt" | "title" | "dim" | "info" | "ok" | "no" | "plain";
type Line = [tone: Tone, text: string, indented: boolean];

const LINE = 20;
const TOP = 58;
const LEFT = 24;
const INDENT = 26;
const WIDTH = 760;

const escapeXml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function storyLines(steps: readonly DemoStep[]): Line[] {
  const lines: Line[] = [["prompt", "$ npx mcp-repro-gate demo", false]];
  steps.forEach((step, index) => {
    lines.push(["plain", "", false]);
    lines.push(["title", `${String(index + 1)}. ${step.title}`, false]);
    for (const detail of step.detail) lines.push(["dim", detail, true]);
    const tone: Tone =
      step.outcome === "accepted"
        ? "ok"
        : step.outcome === "refused"
          ? "no"
          : "info";
    const mark = tone === "ok" ? "✓" : tone === "no" ? "✗" : "→";
    lines.push([tone, `${mark} ${step.result}`, true]);
  });
  lines.push(["plain", "", false], ["dim", "Nothing was executed.", false]);
  return lines;
}

export function renderDemoSvg(steps: readonly DemoStep[]): string {
  const lines = storyLines(steps);
  const height = TOP + lines.length * LINE + 14;
  let delay = 0.2;
  const rows = lines.map(([tone, text, indented], index) => {
    if (tone === "title") delay += 0.55;
    else if (tone !== "plain") delay += 0.12;
    const y = TOP + index * LINE;
    return `<text class="${tone}" x="${String(indented ? LEFT + INDENT : LEFT)}" y="${String(y)}" style="animation-delay:${delay.toFixed(2)}s">${escapeXml(text)}</text>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(WIDTH)} ${String(height)}" width="${String(WIDTH)}" height="${String(height)}" role="img" aria-label="reprogate demo: an approval for one exact action is refused when the agent changes the arguments, accepted once for the approved action, and refused on replay">
<style>
text{font:13.5px ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;fill:#d6dde4;animation:in .25s ease-out backwards}
.prompt{fill:#ffffff;font-weight:600}.title{fill:#ffffff;font-weight:600}.dim{fill:#8b96a1}.info{fill:#7cc7e8}.ok{fill:#5fd38d}.no{fill:#ff6b6b;font-weight:600}
@keyframes in{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){text{animation:none}}
</style>
<rect width="${String(WIDTH)}" height="${String(height)}" rx="10" fill="#14181d"/>
<circle cx="22" cy="20" r="6" fill="#ff5f57"/><circle cx="42" cy="20" r="6" fill="#febc2e"/><circle cx="62" cy="20" r="6" fill="#28c840"/>
${rows.join("\n")}
</svg>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = new URL("../../docs/assets/demo.svg", import.meta.url);
  writeFileSync(target, renderDemoSvg(runDemoStory()));
  process.stdout.write(`Wrote ${fileURLToPath(target)}\n`);
}
