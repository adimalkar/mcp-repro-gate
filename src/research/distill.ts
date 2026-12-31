/** Characters per estimated token; real counts depend on the host tokenizer. */
export const CHARS_PER_TOKEN = 4;

export interface DistilledBlock {
  kind: "text" | "code";
  text: string;
}

export interface Distilled {
  title: string;
  blocks: DistilledBlock[];
}

// Pages are untrusted and up to 2 MiB, so every pass below is linear: tags
// are found with indexOf and an unterminated construct ends the scan instead
// of being retried. No backtracking regular expression sees page content.

// Whole elements that carry no reading content. A dependency-free heuristic:
// elements recognisable only by class names (ad containers) are kept.
const SKIPPED = new Set([
  "head",
  "title",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "form",
  "nav",
  "header",
  "footer",
  "aside",
  "button",
  "select",
]);
const BLOCK = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "li",
  "ul",
  "ol",
  "dl",
  "dt",
  "dd",
  "table",
  "tr",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "br",
  "hr",
  "blockquote",
  "figure",
  "figcaption",
  "summary",
  "details",
]);
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
};

/** Decode HTML entities; the bounded pattern cannot backtrack badly. */
export function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/giu,
    (whole, name: string) => {
      if (name.startsWith("#")) {
        const code =
          name[1] === "x" || name[1] === "X"
            ? Number.parseInt(name.slice(2), 16)
            : Number.parseInt(name.slice(1), 10);
        return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : "";
      }
      return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    },
  );
}

/** Cut to at most `length` UTF-16 units without splitting a surrogate pair. */
export function cutText(text: string, length: number): string {
  if (text.length <= length) return text;
  let end = Math.max(0, length);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end);
}

// Control, bidirectional and zero-width characters could rewrite what a
// terminal shows or reorder text a model reads; extracted text drops them.
export const INVISIBLE_TEXT = new RegExp(
  // eslint-disable-next-line no-control-regex -- Matching control characters is the purpose.
  "[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]",
  "gu",
);

function collapse(text: string): string {
  return text.replace(INVISIBLE_TEXT, " ").replace(/\s+/gu, " ").trim();
}

// ASCII-only lowering keeps every index aligned with the original string.
function asciiLower(text: string): string {
  return text.replace(/[A-Z]+/gu, (run) => run.toLowerCase());
}

function isNameStart(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

function isTagNameChar(code: number): boolean {
  return (
    isNameStart(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 ||
    code === 95 ||
    code === 46 ||
    code === 58
  );
}

function isTagDelimiter(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 12 ||
    code === 13 ||
    code === 47 ||
    code === 62
  );
}

interface Tag {
  name: string;
  closing: boolean;
  end: number;
}

// Read the tag at `start` ("<"). `end` is the index of its ">", or -1.
function readTag(html: string, start: number): Tag | undefined {
  let index = start + 1;
  const closing = html.charCodeAt(index) === 47;
  if (closing) index++;
  if (!isNameStart(html.charCodeAt(index))) return undefined;
  let finish = index;
  while (finish < html.length && isTagNameChar(html.charCodeAt(finish))) {
    finish++;
  }
  if (finish < html.length && !isTagDelimiter(html.charCodeAt(finish))) {
    return undefined;
  }
  return {
    name: html.slice(index, finish).toLowerCase(),
    closing,
    end: html.indexOf(">", finish),
  };
}

// Find the "<" index of a closing tag matching `name` at or after `from`.
function findClosingTag(lower: string, name: string, from: number): number {
  const needle = `</${name}`;
  let pos = from;
  while (pos < lower.length) {
    const found = lower.indexOf(needle, pos);
    if (found === -1) return -1;
    const after = found + needle.length;
    if (after >= lower.length || isTagDelimiter(lower.charCodeAt(after))) {
      return found;
    }
    pos = after;
  }
  return -1;
}

// Text of an HTML fragment with its tags removed, in one pass.
function textOf(fragment: string): string {
  let out = "";
  let index = 0;
  while (index < fragment.length) {
    const open = fragment.indexOf("<", index);
    if (open === -1) {
      out += fragment.slice(index);
      break;
    }
    out += fragment.slice(index, open);
    const code = fragment.charCodeAt(open + 1);
    if (!isNameStart(code) && code !== 47 && code !== 33) {
      out += "<";
      index = open + 1;
      continue;
    }
    const close = fragment.indexOf(">", open + 1);
    if (close === -1) break;
    index = close + 1;
  }
  return decodeEntities(out);
}

function trimCode(code: string): string {
  const text = code
    .replace(/\r\n?/gu, "\n")
    .replace(INVISIBLE_TEXT, "")
    .trimEnd();
  let start = 0;
  while (text.charCodeAt(start) === 10) start++;
  return text.slice(start);
}

const TITLE_SKIPPED = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
]);

// Advance past an HTML comment at `open` ("<!--"), handling HTML5 abruptly
// closed empty comments ("<!-->", "<!--->") and bang-closed comments ("--!>").
function skipCommentAt(html: string, open: number): number {
  if (html.charCodeAt(open + 4) === 62) return open + 5;
  if (html.charCodeAt(open + 4) === 45 && html.charCodeAt(open + 5) === 62) {
    return open + 6;
  }
  let pos = open + 4;
  while (pos < html.length) {
    const dash = html.indexOf("--", pos);
    if (dash === -1) return html.length;
    const after = html.charCodeAt(dash + 2);
    if (after === 62) return dash + 3;
    if (after === 33 && html.charCodeAt(dash + 3) === 62) return dash + 4;
    pos = after === 45 ? dash + 1 : dash + 2;
  }
  return html.length;
}

// Advance past an HTML comment, declaration, or processing instruction at `open`.
function skipMarkupAt(html: string, open: number): number | undefined {
  if (html.startsWith("<!--", open)) return skipCommentAt(html, open);
  // Declarations (<!DOCTYPE>), CDATA and processing instructions (<?xml?>)
  // carry no reading content.
  const next = html.charCodeAt(open + 1);
  if (next === 33 || next === 63) {
    const close = html.indexOf(">", open + 2);
    return close === -1 ? html.length : close + 1;
  }
  return undefined;
}

function extractTitle(html: string, lower: string): string {
  let index = 0;
  while (index < html.length) {
    const open = html.indexOf("<", index);
    if (open === -1) return "";
    const skipped = skipMarkupAt(html, open);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    const tag = readTag(html, open);
    if (tag === undefined) {
      index = open + 1;
      continue;
    }
    if (tag.end === -1) return "";
    index = tag.end + 1;
    if (tag.closing) continue;
    if (tag.name === "title") {
      const close = findClosingTag(lower, "title", index);
      if (close === -1) return "";
      return cutText(collapse(textOf(html.slice(index, close))), 300);
    }
    if (TITLE_SKIPPED.has(tag.name)) {
      const close = findClosingTag(lower, tag.name, index);
      if (close === -1) return "";
      const after = html.indexOf(">", close);
      if (after === -1) return "";
      index = after + 1;
    }
  }
  return "";
}

/** Reduce an HTML page to its title, readable paragraphs and code blocks. */
export function distillHtml(html: string): Distilled {
  const lower = asciiLower(html);
  const title = extractTitle(html, lower);
  const blocks: DistilledBlock[] = [];
  let paragraph = "";
  const flush = () => {
    const text = collapse(decodeEntities(paragraph));
    if (text.length > 0) blocks.push({ kind: "text", text });
    paragraph = "";
  };
  let index = 0;
  while (index < html.length) {
    const open = html.indexOf("<", index);
    if (open === -1) {
      paragraph += html.slice(index);
      break;
    }
    paragraph += html.slice(index, open);
    const skipped = skipMarkupAt(html, open);
    if (skipped !== undefined) {
      index = skipped;
      continue;
    }
    const tag = readTag(html, open);
    if (tag === undefined) {
      // Not a tag ("a < b"): keep the character as text.
      paragraph += "<";
      index = open + 1;
      continue;
    }
    // An unterminated tag ends the readable page.
    if (tag.end === -1) break;
    index = tag.end + 1;
    if (tag.closing) {
      if (BLOCK.has(tag.name) || tag.name === "pre") flush();
      continue;
    }
    if (tag.name === "pre" || SKIPPED.has(tag.name)) {
      flush();
      const close = findClosingTag(lower, tag.name, index);
      const inner = close === -1 ? html.length : close;
      if (tag.name === "pre") {
        const code = trimCode(textOf(html.slice(index, inner)));
        if (code.length > 0) blocks.push({ kind: "code", text: code });
      }
      const after = close === -1 ? -1 : html.indexOf(">", close);
      index = after === -1 ? html.length : after + 1;
      continue;
    }
    if (BLOCK.has(tag.name)) flush();
  }
  flush();
  return { title, blocks };
}

/** Plain text and Markdown keep their paragraphs and fenced code. */
export function distillPlain(text: string): Distilled {
  const blocks: DistilledBlock[] = [];
  let paragraph: string[] = [];
  let code: string[] | undefined;
  const flush = () => {
    const joined = collapse(paragraph.join(" "));
    if (joined.length > 0) blocks.push({ kind: "text", text: joined });
    paragraph = [];
  };
  for (const line of text.replace(/\r\n?/gu, "\n").split("\n")) {
    if (line.trimStart().startsWith("```")) {
      if (code === undefined) {
        flush();
        code = [];
      } else {
        const body = trimCode(code.join("\n"));
        if (body.length > 0) blocks.push({ kind: "code", text: body });
        code = undefined;
      }
      continue;
    }
    if (code !== undefined) code.push(line);
    else if (line.trim() === "") flush();
    else paragraph.push(line);
  }
  // An unterminated fence still counts as code.
  if (code !== undefined) {
    const body = trimCode(code.join("\n"));
    if (body.length > 0) blocks.push({ kind: "code", text: body });
  }
  flush();
  return { title: "", blocks };
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "how",
  "what",
  "why",
  "are",
  "was",
  "not",
  "but",
  "you",
  "your",
  "can",
  "use",
  "into",
  "when",
  "does",
  "doesnt",
  "error",
]);

export function queryTerms(query: string): string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^\p{L}\p{N}_]+/u)
        .filter((term) => term.length >= 2 && !STOP_WORDS.has(term)),
    ),
  ];
}

/** Long queries (error text plus context) keep their first terms. */
const MAX_TERMS = 64;
/**
 * A term weighing less than this share of the rarest matched term is common
 * on the page.
 */
const COMMON_TERM = 0.5;
/**
 * Blocks matching only common terms are used when the other matches fill
 * less than this share of the budget.
 */
const BACKFILL_SHARE = 0.5;

/** Term index and hits (up to 5) for each query term a block contains. */
type Hits = readonly (readonly [term: number, count: number])[];
const NO_HITS: Hits = [];

function hits(block: DistilledBlock, terms: readonly string[]): Hits {
  const text = block.text.toLowerCase();
  const pairs: [number, number][] = [];
  terms.forEach((term, position) => {
    let count = 0;
    for (
      let index = text.indexOf(term);
      index !== -1 && count < 5;
      index = text.indexOf(term, index + term.length)
    )
      count++;
    if (count > 0) pairs.push([position, count]);
  });
  return pairs.length === 0 ? NO_HITS : pairs;
}

function permalinked(block: DistilledBlock): boolean {
  return block.text.endsWith("#") || block.text.endsWith("¶");
}

// Repeated text blocks, such as a heading and its contents entry, which
// differ only by the heading's trailing permalink character. Code blocks
// are never treated as repeats.
function repeatKey(block: DistilledBlock, index: number): string {
  if (block.kind === "code") return `code:${String(index)}`;
  // No regex: a trailing \s* would backtrack quadratically on long runs.
  const text = permalinked(block)
    ? block.text.slice(0, -1).trimEnd()
    : block.text;
  return `text:${text}`;
}

function render(block: DistilledBlock): string {
  return block.kind === "code" ? `\`\`\`\n${block.text}\n\`\`\`` : block.text;
}

// Fit a block into `room` characters, marking the cut; code stays fenced.
function cutBlock(block: DistilledBlock, room: number): string {
  if (block.kind === "text") return `${cutText(block.text, room - 1)}…`;
  const fenceCost = "```\n".length + "\n…\n```".length;
  return `\`\`\`\n${cutText(block.text, room - fenceCost)}\n…\n\`\`\``;
}

/**
 * Keep the blocks most relevant to the query, in document order, within a
 * character budget. Unless `rarity` is false, query terms are weighted by
 * their rarity on the page, and blocks that match only terms common on the
 * page rank after all others and are used only when the others fill less
 * than half the budget; with `rarity: false` every term counts the same.
 * Repeated text blocks are kept once: the copy with a trailing permalink
 * character (a section heading rather than its contents entry), otherwise
 * the first. Blocks that match no term are dropped whenever any block
 * matches; with no match at all, the opening blocks are kept. A block too
 * large for the remaining room is cut when at least 200 characters remain.
 */
export function selectRelevant(
  distilled: Distilled,
  query: string,
  maxChars: number,
  options: { rarity?: boolean } = {},
): { text: string; truncated: boolean } {
  const rarity = options.rarity ?? true;
  const terms = queryTerms(query).slice(0, MAX_TERMS);
  const blocks = distilled.blocks;
  const df = new Array<number>(terms.length).fill(0);
  const blockHits = blocks.map((block) => {
    const list = hits(block, terms);
    for (const [term] of list) df[term] = (df[term] ?? 0) + 1;
    return list;
  });
  // A term found in most blocks says little about any one of them; weight
  // each term by its rarity on this page.
  const weights = df.map((count) =>
    rarity ? Math.log(1 + (blocks.length - count + 0.5) / (count + 0.5)) : 1,
  );
  const rarestWeight = weights.reduce(
    (top, weight, term) => ((df[term] ?? 0) > 0 ? Math.max(top, weight) : top),
    0,
  );
  const scored = blocks.map((block, index) => {
    let score = 0;
    let distinctive = false;
    for (const [term, count] of blockHits[index] ?? NO_HITS) {
      const weight = weights[term] ?? 0;
      score += weight * (10 + count);
      if (weight >= rarestWeight * COMMON_TERM) distinctive = true;
    }
    // Code that matches gets a small bonus.
    if (score > 0 && block.kind === "code") score += 3;
    return { block, index, score, distinctive };
  });
  const matching = scored.filter((item) => item.score > 0);
  const pool = matching.length > 0 ? matching : scored;
  // One copy of each repeat: the heading (with its permalink character)
  // wherever the contents entry sits, otherwise the first.
  const kept = new Map<string, (typeof pool)[number]>();
  for (const item of pool) {
    const key = repeatKey(item.block, item.index);
    const other = kept.get(key);
    if (
      other === undefined ||
      (permalinked(item.block) && !permalinked(other.block))
    )
      kept.set(key, item);
  }
  const ranked = [...kept.values()].sort(
    (a, b) => b.score - a.score || a.index - b.index,
  );
  let truncated = matching.length > 0 && matching.length < scored.length;
  const chosen: { index: number; text: string }[] = [];
  let used = 0;
  const fill = (items: typeof ranked) => {
    for (const { block, index } of items) {
      const text = render(block);
      const cost = text.length + 2;
      if (used + cost > maxChars) {
        truncated = true;
        const room = maxChars - used - 2;
        if (room >= 200) {
          chosen.push({ index, text: cutBlock(block, room) });
          used = maxChars;
        }
        continue;
      }
      chosen.push({ index, text });
      used += cost;
    }
  };
  if (matching.length === 0 || !rarity) fill(ranked);
  else {
    // A block matching only common terms, such as "socket" on a socket API
    // page, would pad the result; it fills in only when the rest is thin.
    fill(ranked.filter((item) => item.distinctive));
    const common = ranked.filter((item) => !item.distinctive);
    if (used < maxChars * BACKFILL_SHARE) fill(common);
    else if (common.length > 0) truncated = true;
  }
  chosen.sort((a, b) => a.index - b.index);
  return { text: chosen.map((item) => item.text).join("\n\n"), truncated };
}
