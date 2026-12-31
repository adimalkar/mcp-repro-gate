import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { isBlockedAddress } from "../src/research/address-policy.js";
import {
  CHARS_PER_TOKEN,
  distillHtml,
  distillPlain,
  selectRelevant,
} from "../src/research/distill.js";
import {
  ResearchError,
  checkUrl,
  decodeBody,
  fetchText,
  redirectAllowed,
  retryAfterSeconds,
} from "../src/research/fetch.js";
import {
  createResearchServer,
  fetchDistilledOutputSchema,
} from "../src/research/server.js";

const refused = (code: string) => (error: unknown) =>
  error instanceof ResearchError && error.code === code;

test("the address policy blocks private, special and embedded ranges", () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "172.20.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "198.18.0.1",
    "203.0.113.5",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "fec0::1",
    "ff02::1",
    "2001:db8::1",
    "2002:7f00:1::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::a9fe:a9fe",
    "not-an-ip",
  ])
    assert.equal(isBlockedAddress(address), true, address);
  for (const address of [
    "93.184.216.34",
    "8.8.8.8",
    "2606:4700::1111",
    "::ffff:8.8.8.8",
    "64:ff9b::808:808",
  ])
    assert.equal(isBlockedAddress(address), false, address);
});

test("URLs must be plain http(s) and inside the host allowlist", () => {
  for (const url of [
    "ftp://example.com/",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "http://user:pw@example.com/",
    "not a url",
  ])
    assert.throws(() => checkUrl(url), refused("bad_url"), url);
  const allow = ["docs.example.com", ".example.org"];
  checkUrl("https://docs.example.com/a", allow);
  checkUrl("https://example.org/", allow);
  checkUrl("https://api.example.org/", allow);
  for (const url of ["https://example.com/", "https://evilexample.org/"])
    assert.throws(() => checkUrl(url, allow), refused("blocked_host"), url);
});

async function serve(
  context: TestContext,
  handler: Parameters<typeof createServer>[1],
): Promise<string> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  );
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

test("the default policy refuses loopback by address and by name", async (context) => {
  const base = await serve(context, (_request, response) => {
    response.end("never");
  });
  await assert.rejects(fetchText(`${base}/`), refused("blocked_address"));
  const port = new URL(base).port;
  await assert.rejects(
    fetchText(`http://localhost:${port}/`),
    refused("blocked_address"),
  );
});

test("fetching follows checked redirects and enforces type, size, status and time", async (context) => {
  const base = await serve(context, (request, response) => {
    const path = request.url ?? "/";
    if (path === "/page") {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<title>Page</title><p>hello</p>");
    } else if (path === "/hop") {
      response.writeHead(302, { location: "/page" });
      response.end();
    } else if (path.startsWith("/loop")) {
      response.writeHead(302, {
        location: `/loop${path.length > 20 ? "" : "x"}`,
      });
      response.end();
    } else if (path === "/elsewhere") {
      response.writeHead(302, { location: "http://127.0.0.2:9/" });
      response.end();
    } else if (path === "/image") {
      response.setHeader("content-type", "image/png");
      response.end("png");
    } else if (path === "/big") {
      response.setHeader("content-type", "text/plain");
      response.write("x".repeat(600));
      response.end("x".repeat(600));
    } else if (path === "/declared") {
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-length": "999999",
      });
      response.end("short");
    } else if (path === "/slow") {
      setTimeout(() => response.end("late"), 2_000);
    } else {
      response.writeHead(404);
      response.end("missing");
    }
  });
  // Test seam: allow only this loopback address; the CLI cannot set it.
  const options = {
    isAllowedAddress: (address: string) => address === "127.0.0.1",
  };
  const page = await fetchText(`${base}/hop`, options);
  assert.equal(page.finalUrl, `${base}/page`);
  assert.equal(page.contentType, "text/html");
  assert.match(page.body, /hello/u);
  await assert.rejects(
    fetchText(`${base}/loop`, options),
    refused("http_status"),
  );
  await assert.rejects(
    fetchText(`${base}/elsewhere`, options),
    refused("blocked_address"),
  );
  await assert.rejects(
    fetchText(`${base}/image`, options),
    refused("unsupported_type"),
  );
  await assert.rejects(
    fetchText(`${base}/big`, { ...options, maxBytes: 1000 }),
    refused("too_large"),
  );
  await assert.rejects(
    fetchText(`${base}/declared`, { ...options, maxBytes: 1000 }),
    refused("too_large"),
  );
  await assert.rejects(
    fetchText(`${base}/nope`, options),
    refused("http_status"),
  );
  await assert.rejects(
    fetchText(`${base}/slow`, { ...options, timeoutMs: 200 }),
    refused("timeout"),
  );
});

test("pages are decoded in the encoding they declare, not always as UTF-8", async (context) => {
  const pages: Record<string, [string, Buffer]> = {
    "/latin1": [
      "text/html; charset=ISO-8859-1",
      Buffer.from("<p>café crème</p>", "latin1"),
    ],
    // Windows-1252 curly quotes, declared only in the page's meta tag.
    "/meta": [
      "text/html",
      Buffer.concat([
        Buffer.from('<html><head><meta charset="windows-1252"></head><p>'),
        Buffer.from([0x93, 0x68, 0x69, 0x94]),
        Buffer.from("</p>"),
      ]),
    ],
    "/http-equiv": [
      "text/html",
      Buffer.concat([
        Buffer.from(
          '<meta http-equiv="Content-Type" content="text/html; charset=shift_jis"><p>',
        ),
        Buffer.from([0x93, 0xfa, 0x96, 0x7b]),
      ]),
    ],
    "/sjis": [
      'text/plain; charset="Shift_JIS"',
      Buffer.from([0x93, 0xfa, 0x96, 0x7b]),
    ],
    "/bom": [
      "text/plain; charset=iso-8859-1",
      Buffer.from([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]),
    ],
    "/unknown": ["text/plain; charset=x-made-up", Buffer.from("naïve")],
    "/replacement": ["text/plain; charset=iso-2022-kr", Buffer.from("plain")],
    "/utf8": ["text/plain", Buffer.from("日本 naïve")],
  };
  const base = await serve(context, (request, response) => {
    const page = pages[request.url ?? ""];
    if (page === undefined) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.setHeader("content-type", page[0]);
    response.end(page[1]);
  });
  const options = {
    isAllowedAddress: (address: string) => address === "127.0.0.1",
  };
  const body = async (path: string) =>
    (await fetchText(`${base}${path}`, options)).body;
  assert.match(await body("/latin1"), /café crème/u);
  assert.match(await body("/meta"), /\u201chi\u201d/u);
  assert.match(await body("/http-equiv"), /日本/u);
  assert.equal(await body("/sjis"), "日本");
  assert.equal(await body("/bom"), "hi");
  assert.equal(await body("/unknown"), "naïve");
  assert.equal(await body("/replacement"), "plain");
  assert.equal(await body("/utf8"), "日本 naïve");
  // A meta tag past the first 1024 bytes is not used, as in browsers.
  const late = Buffer.concat([
    Buffer.from(`<p>${"x".repeat(1100)}</p><meta charset="windows-1252">`),
    Buffer.from([0x93]),
  ]);
  assert.match(decodeBody(late, "text/html", true), /\ufffd$/u);
  // Plain text never reads a meta tag.
  assert.equal(
    decodeBody(
      Buffer.from([
        0x3c, 0x6d, 0x65, 0x74, 0x61, 0x20, 0x63, 0x68, 0x61, 0x72, 0x73, 0x65,
        0x74, 0x3d, 0x6c, 0x61, 0x74, 0x69, 0x6e, 0x31, 0x3e, 0xe9,
      ]),
      "text/plain",
      false,
    ),
    "<meta charset=latin1>\ufffd",
  );
});

test("meta sniffing follows the HTML prescan, not any charset-looking text", () => {
  const page = (head: string, body = "<p>caf\u00e9</p>") =>
    Buffer.concat([Buffer.from(head, "latin1"), Buffer.from(body)]);
  const utf8 = "<p>caf\u00e9</p>";
  // UTF-16 cannot be declared in ASCII bytes; such pages are UTF-8.
  for (const label of ["utf-16", "UTF-16LE", "unicode", "ucs-2"])
    assert.match(
      decodeBody(page(`<meta charset="${label}">`), "text/html", true),
      /café/u,
      label,
    );
  // Only the charset attribute, or content with http-equiv, counts.
  for (const head of [
    '<meta name="keywords" content="charset=utf-16 howto">',
    '<meta data-charset="utf-16">',
    "<meta-foo charset=windows-1252>",
    '<!-- <meta charset="windows-1252"> -->',
    '<me<!-- -->ta charset="windows-1252">',
    '<meta content="text/html; charset=windows-1252">',
  ])
    assert.equal(
      decodeBody(page(head), "text/html", true).slice(head.length),
      utf8,
      head,
    );
  const windows = (head: string) =>
    decodeBody(
      Buffer.concat([Buffer.from(head), Buffer.from([0x93, 0x94])]),
      "text/html",
      true,
    ).slice(head.length);
  assert.equal(windows("<meta charset=' windows-1252 '>"), "\u201c\u201d");
  assert.equal(windows('<meta charset="x-user-defined">'), "\u201c\u201d");
  // Short comments close at once, so a declaration after them counts.
  assert.equal(windows('<!--><meta charset="windows-1252">'), "\u201c\u201d");
  assert.equal(windows('<!---><meta charset="windows-1252">'), "\u201c\u201d");
  // An unsupported label moves on to the next declaration.
  assert.equal(
    windows('<meta charset="bogus"><meta charset="windows-1252">'),
    "\u201c\u201d",
  );
  // The first supported declaration wins.
  assert.equal(
    windows('<meta charset="windows-1252"><meta charset="utf-8">'),
    "\u201c\u201d",
  );
  // An unsupported header label falls through to the meta declaration.
  assert.equal(
    decodeBody(
      Buffer.concat([
        Buffer.from('<meta charset="windows-1252">'),
        Buffer.from([0x93]),
      ]),
      "text/html; charset=bogus",
      true,
    ).slice(-1),
    "\u201c",
  );
  // A byte order mark beats any declaration.
  assert.equal(
    decodeBody(
      Buffer.from([0xef, 0xbb, 0xbf, 0xc3, 0xa9]),
      "text/plain; charset=utf-16le",
      false,
    ),
    "\u00e9",
  );
  assert.equal(
    decodeBody(
      Buffer.from([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69]),
      "text/plain; charset=utf-8",
      false,
    ),
    "hi",
  );
});

test("an HTTP refusal says which status, and how long a rate-limited server asked to wait", async (context) => {
  const base = await serve(context, (request, response) => {
    if (request.url === "/limited") {
      response.writeHead(429, { "retry-after": "120" });
      response.end();
    } else if (request.url === "/busy") {
      response.writeHead(503, {
        "retry-after": new Date(Date.now() + 30_000).toUTCString(),
      });
      response.end();
    } else if (request.url === "/no-location") {
      response.writeHead(302);
      response.end();
    } else if (request.url === "/gone") {
      response.writeHead(410, { "retry-after": "5" });
      response.end();
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  const options = {
    isAllowedAddress: (address: string) => address === "127.0.0.1",
  };
  const details = async (path: string) => {
    try {
      await fetchText(`${base}${path}`, options);
    } catch (error) {
      assert.ok(error instanceof ResearchError);
      assert.equal(error.code, "http_status");
      return error.details;
    }
    assert.fail("expected a refusal");
  };
  assert.deepEqual(await details("/limited"), {
    status: 429,
    retryAfterSeconds: 120,
  });
  const busy = await details("/busy");
  assert.equal(busy.status, 503);
  assert.ok(
    (busy.retryAfterSeconds ?? -1) >= 28 &&
      (busy.retryAfterSeconds ?? 99) <= 31,
  );
  // Retry-After matters only for rate limiting and unavailability.
  assert.deepEqual(await details("/gone"), { status: 410 });
  assert.deepEqual(await details("/no-location"), { status: 302 });
  assert.deepEqual(await details("/missing"), { status: 404 });

  const now = Date.parse("2026-10-25T10:00:00Z");
  assert.equal(retryAfterSeconds(undefined, now), undefined);
  assert.equal(retryAfterSeconds("soon", now), undefined);
  assert.equal(retryAfterSeconds(" 7 ", now), 7);
  assert.equal(retryAfterSeconds("Sun, 25 Oct 2026 09:00:00 GMT", now), 0);
  assert.equal(retryAfterSeconds("99999999", now), 86_400);
  assert.equal(retryAfterSeconds("99999999999999999999999", now), 86_400);
  assert.equal(retryAfterSeconds("-5", now), undefined);
  // Only the HTTP date format, in GMT, is accepted.
  for (const value of [
    "foo 2099",
    "abc 1",
    "Sun, 25 Oct 2026 10:00:30",
    "Sunday, 25-Oct-26 10:00:30 GMT",
    "1e9",
    "0x10",
    "5.5",
  ])
    assert.equal(retryAfterSeconds(value, now), undefined, value);
  // Dates give whole seconds, rounded up.
  assert.equal(
    retryAfterSeconds("Sun, 25 Oct 2026 10:00:30 GMT", now + 400),
    30,
  );

  // The MCP refusal carries the numbers, never response content.
  const client = await connect(
    context,
    createResearchServer({
      fetchPage: () =>
        Promise.reject(
          new ResearchError("http_status", {
            status: 429,
            retryAfterSeconds: 9,
          }),
        ),
    }),
  );
  const result = await client.callTool({
    name: "fetch_distilled",
    arguments: { url: "https://example.com/", query: "x" },
  });
  assert.equal(result.isError, true);
  assert.deepEqual(
    JSON.parse((result.content as { text: string }[])[0]?.text ?? ""),
    { error: "http_status", status: 429, retryAfterSeconds: 9 },
  );
});

test("distillation removes page chrome, keeps code and decodes entities", () => {
  const distilled = distillHtml(
    `<html><head><title>Fix &amp; trace</title><script>evil()</script></head>
     <body><nav>Home | About</nav><header>Site</header>
     <article><h1>Fixing ECONNRESET</h1><p>Company history.</p>
     <p>ECONNRESET happens when the socket hangs up; set keepAlive.</p>
     <pre><code>const agent = new http.Agent({ keepAlive: true });</code></pre>
     <p>Quote &lt;b&gt; &#x27;x&#39; &#128512;</p></article>
     <aside>ads</aside><footer>(c) 2026</footer><!-- hidden --></body></html>`,
  );
  assert.equal(distilled.title, "Fix & trace");
  const texts = distilled.blocks.map((block) => block.text).join("\n");
  for (const gone of [
    "evil()",
    "Home | About",
    "Site",
    "ads",
    "(c) 2026",
    "hidden",
  ])
    assert.equal(texts.includes(gone), false, gone);
  assert.deepEqual(
    distilled.blocks.find((block) => block.kind === "code"),
    {
      kind: "code",
      text: "const agent = new http.Agent({ keepAlive: true });",
    },
  );
  assert.ok(texts.includes("Quote <b> 'x' \u{1F600}"));

  const selected = selectRelevant(
    distilled,
    "ECONNRESET keepAlive socket",
    4000,
  );
  assert.equal(selected.text.includes("Company history"), false);
  assert.ok(
    selected.text.indexOf("Fixing ECONNRESET") <
      selected.text.indexOf("keepAlive: true"),
  );
  const unmatched = selectRelevant(distilled, "zebra", 4000);
  assert.ok(unmatched.text.startsWith("Fixing ECONNRESET"));

  const plain = distillPlain(
    "Intro text\n\n```js\nconsole.log(1)\n```\n\nOutro",
  );
  assert.deepEqual(plain.blocks, [
    { kind: "text", text: "Intro text" },
    { kind: "code", text: "console.log(1)" },
    { kind: "text", text: "Outro" },
  ]);
});

test("selection never exceeds its character budget", () => {
  const html = Array.from(
    { length: 60 },
    (_, index) =>
      `<p>${"socket keepAlive retry ".repeat(index % 7)}paragraph ${String(index)} ${"filler ".repeat(40)}</p><pre>code ${String(index)} socket</pre>`,
  ).join("");
  const distilled = distillHtml(html);
  for (const budget of [0, 50, 199, 400, 1000, 2400, 4000]) {
    const { text, truncated } = selectRelevant(
      distilled,
      "socket keepAlive",
      budget,
    );
    assert.ok(
      text.length <= budget,
      `budget ${String(budget)}: ${String(text.length)}`,
    );
    assert.equal(truncated, true);
  }
});

async function connect(context: TestContext, server = createResearchServer()) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "research-test", version: "1.0.0" });
  context.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

test("fetch_distilled returns a bounded, relevant view and stable errors", async (context) => {
  const body = `<title>Guide</title>${"<p>unrelated filler text here</p>".repeat(200)}<p>The retry budget controls socket reuse.</p><pre>setRetryBudget(3)</pre>`;
  const client = await connect(
    context,
    createResearchServer({
      fetchPage: (url) =>
        url.includes("fail")
          ? Promise.reject(new ResearchError("too_large"))
          : Promise.resolve({
              url,
              finalUrl: `${url}#final`,
              contentType: "text/html",
              body,
            }),
    }),
  );
  const tool = (await client.listTools()).tools.find(
    (item) => item.name === "fetch_distilled",
  );
  assert.equal(tool?.annotations?.readOnlyHint, true);
  assert.equal(tool.annotations.openWorldHint, true);
  const result = await client.callTool({
    name: "fetch_distilled",
    arguments: {
      url: "https://example.com/guide",
      query: "retry budget",
      maxTokens: 100,
    },
  });
  assert.equal(result.isError, undefined);
  const parsed = fetchDistilledOutputSchema.parse(result.structuredContent);
  assert.equal(parsed.title, "Guide");
  assert.equal(parsed.finalUrl, "https://example.com/guide#final");
  assert.ok(parsed.text.length <= 100 * CHARS_PER_TOKEN);
  assert.ok(parsed.estimatedTokens <= 100);
  assert.match(parsed.text, /retry budget controls/u);
  assert.match(parsed.text, /setRetryBudget\(3\)/u);
  assert.equal(parsed.text.includes("unrelated filler"), false);
  assert.deepEqual(
    (result.content as { text: string }[]).map((item) => item.text),
    [parsed.text],
  );

  const failed = await client.callTool({
    name: "fetch_distilled",
    arguments: { url: "https://example.com/fail", query: "x" },
  });
  assert.equal(failed.isError, true);
  assert.deepEqual(
    JSON.parse((failed.content as { text: string }[])[0]?.text ?? ""),
    { error: "too_large" },
  );
  for (const maxTokens of [50, 1001])
    assert.equal(
      (
        await client.callTool({
          name: "fetch_distilled",
          arguments: { url: "https://example.com/", query: "x", maxTokens },
        })
      ).isError,
      true,
      String(maxTokens),
    );
});

test("the research-server CLI refuses loopback URLs and bad flags", async (context) => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const client = new Client({ name: "research-cli", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "research-server"],
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const names = (await client.listTools()).tools.map((item) => item.name);
    assert.deepEqual(names, ["fetch_distilled"]);
    const result = await client.callTool({
      name: "fetch_distilled",
      arguments: { url: "http://127.0.0.1:9/", query: "x" },
    });
    assert.equal(result.isError, true);
    assert.deepEqual(
      JSON.parse((result.content as { text: string }[])[0]?.text ?? ""),
      { error: "blocked_address" },
    );
  } finally {
    await client.close();
  }
  context.diagnostic("CLI closed");
  const { spawnSync } = await import("node:child_process");
  const bad = spawnSync(
    process.execPath,
    [cli, "research-server", "--allow", "x"],
    {
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Usage: reprogate research-server/u);
});

test("hostnames fetch through the all-addresses lookup and new embedded forms are blocked", async (context) => {
  for (const address of [
    "::127.0.0.1",
    "::7f00:1",
    "::a9fe:a9fe",
    "64:ff9b:1::7f00:1",
    "64:ff9b:1::808:808",
  ])
    assert.equal(isBlockedAddress(address), true, address);
  const base = await serve(context, (_request, response) => {
    response.setHeader("content-type", "text/plain");
    response.end("named host works");
  });
  const port = new URL(base).port;
  // Test seam: allow loopback so a real name resolves and connects.
  const page = await fetchText(`http://localhost:${port}/`, {
    isAllowedAddress: (address) => address === "127.0.0.1" || address === "::1",
  });
  assert.equal(page.body, "named host works");
});

test("refused responses are cut off instead of drained", async (context) => {
  let written = 0;
  let closed = false;
  const base = await serve(context, (request, response) => {
    const chunk = Buffer.alloc(64 * 1024, 120);
    response.writeHead(request.url === "/missing" ? 404 : 200, {
      "content-type": request.url === "/image" ? "image/png" : "text/plain",
    });
    const pump = () => {
      while (!closed && response.write(chunk)) written += chunk.length;
      if (!closed) response.once("drain", pump);
    };
    response.once("close", () => {
      closed = true;
    });
    pump();
  });
  const options = {
    isAllowedAddress: (address: string) => address === "127.0.0.1",
  };
  for (const path of ["/missing", "/image"]) {
    written = 0;
    closed = false;
    await assert.rejects(fetchText(`${base}${path}`, options));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(closed, true, path);
    assert.ok(written < 4 * 1024 * 1024, `${path}: ${String(written)} bytes`);
  }
});

test("redirects never downgrade from https to http", () => {
  const https = new URL("https://example.com/");
  const http = new URL("http://example.com/");
  assert.equal(redirectAllowed(https, http), false);
  assert.equal(redirectAllowed(http, https), true);
  assert.equal(redirectAllowed(https, new URL("https://example.org/")), true);
});

// An issue thread: the error everywhere, comments that hit "read" only as
// a substring, and a fix that names the error twice.
function stuckThreadBlocks() {
  return [
    { kind: "text" as const, text: "ECONNRESET on every deploy" },
    ...Array.from({ length: 8 }, () => ({
      kind: "text" as const,
      text: "+1 ECONNRESET",
    })),
    ...Array.from({ length: 5 }, (_, index) => ({
      kind: "text" as const,
      text: `We already tried restarting the service and pinning node ${String(index)}; ${"the logs show nothing else useful at all. ".repeat(6)}`,
    })),
    {
      kind: "text" as const,
      text: "Fix: ECONNRESET is the server closing idle sockets; ECONNRESET stops once keepAliveTimeout is below the server timeout.",
    },
    { kind: "text" as const, text: "thanks" },
  ];
}

test("ranking weights terms by rarity and keeps one copy of repeats", () => {
  const filler = Array.from({ length: 30 }, (_, index) => ({
    kind: "text" as const,
    text: `socket note ${String(index)}`,
  }));
  const blocks = [
    ...filler,
    { kind: "text" as const, text: "socket.setKeepAlive([options])" },
    { kind: "text" as const, text: `On Unix ${"socket ".repeat(40)}` },
    { kind: "text" as const, text: "socket.setKeepAlive([options]) #" },
    {
      kind: "text" as const,
      text: "Set initialDelay to delay the first probe.",
    },
  ];
  // Under budget pressure, the short rare-term passage beats the long block
  // that only repeats the common term.
  const tight = selectRelevant(
    { title: "", blocks },
    "socket setKeepAlive initialDelay",
    120,
  );
  assert.ok(tight.text.includes("initialDelay"), tight.text);
  assert.equal(tight.text.includes("On Unix"), false);
  assert.equal(tight.truncated, true);

  // With room to spare, the rare-term passages fill more than half the
  // budget, so common-only blocks are left out. The section heading (the
  // later copy) is kept over its contents entry.
  const roomy = selectRelevant(
    { title: "", blocks },
    "socket setKeepAlive initialDelay",
    150,
  );
  assert.deepEqual(roomy.text.split("\n\n"), [
    "socket.setKeepAlive([options]) #",
    "Set initialDelay to delay the first probe.",
  ]);
  assert.equal(roomy.truncated, true);

  // Sphinx puts its contents after the article: the heading still wins,
  // and other repeats keep their first copy.
  const sphinx = selectRelevant(
    {
      title: "",
      blocks: [
        { kind: "text", text: "Awaitables¶" },
        { kind: "text", text: "Changed in version 3.10: awaitables loop." },
        { kind: "text", text: "Other section" },
        { kind: "text", text: "Changed in version 3.10: awaitables loop." },
        { kind: "text", text: "Awaitables" },
      ],
    },
    "awaitables",
    4000,
  );
  assert.equal(
    sphinx.text,
    "Awaitables¶\n\nChanged in version 3.10: awaitables loop.",
  );

  // Code blocks are never treated as repeats.
  const code = selectRelevant(
    {
      title: "",
      blocks: [
        { kind: "code", text: "socket.end()" },
        { kind: "code", text: "socket.end()" },
      ],
    },
    "socket",
    4000,
  );
  assert.equal(code.text.split("```").length - 1, 4);
});

test("blocks matching only common terms fill in when the rest is thin", () => {
  // One incidental rare hit ("method" in a heading) must not hide the
  // passages about the query's subject.
  const page = {
    title: "",
    blocks: [
      { kind: "text" as const, text: "AbortController" },
      { kind: "text" as const, text: "Instance methods" },
      { kind: "text" as const, text: "AbortController.abort()" },
      {
        kind: "text" as const,
        text: "Aborts an asynchronous operation before it has completed.",
      },
      { kind: "text" as const, text: "AbortController.signal" },
      { kind: "text" as const, text: "Browser compatibility" },
    ],
  };
  const mdn = selectRelevant(page, "AbortController abort method", 3600);
  assert.ok(mdn.text.includes("AbortController.abort()"), mdn.text);
  assert.ok(mdn.text.includes("Aborts an asynchronous operation"));
  assert.equal(mdn.text.includes("Browser compatibility"), false);
  assert.equal(mdn.truncated, true);

  // An issue thread where the error term is everywhere and "read" occurs
  // only in the title: the fix is still returned.
  const thread = selectRelevant(
    {
      title: "",
      blocks: [
        { kind: "text", text: "Error: read ECONNRESET in production" },
        ...Array.from({ length: 8 }, () => ({
          kind: "text" as const,
          text: "+1 same ECONNRESET here",
        })),
        { kind: "text", text: "We run it in Docker." },
        {
          kind: "text",
          text: "Fix for ECONNRESET: set keepAlive false or lower keepAliveTimeout.",
        },
        { kind: "text", text: "Thanks!" },
      ],
    },
    "read ECONNRESET",
    3600,
  );
  assert.ok(thread.text.includes("lower keepAliveTimeout"), thread.text);

  // On a page about an error, the error term is common, so rarity ranks
  // comments with an incidental substring hit ("read" in "already") above
  // a fix that only names the error. The resolver ranks with every term
  // counting the same, which keeps the fix.
  const resolverShare = selectRelevant(
    { title: "", blocks: stuckThreadBlocks() },
    "Error: read ECONNRESET",
    1200,
  );
  assert.equal(resolverShare.text.includes("ECONNRESET stops"), false);
  const flat = selectRelevant(
    { title: "", blocks: stuckThreadBlocks() },
    "Error: read ECONNRESET",
    1200,
    { rarity: false },
  );
  assert.ok(flat.text.includes("ECONNRESET stops"), flat.text);

  // A small page whose terms all occur in one or two blocks.
  const small = selectRelevant(
    {
      title: "",
      blocks: [
        { kind: "text", text: "ECONNRESET means the peer closed the socket." },
        { kind: "text", text: "Fix ECONNRESET by lowering keepAliveTimeout." },
        { kind: "text", text: "See also: retry docs." },
        { kind: "text", text: "Unrelated footer." },
      ],
    },
    "ECONNRESET retry",
    3600,
  );
  assert.ok(small.text.includes("lowering keepAliveTimeout"), small.text);

  // With no match at all, the opening blocks are kept, repeats removed.
  const none = selectRelevant(
    {
      title: "",
      blocks: [
        { kind: "text", text: "Intro" },
        { kind: "text", text: "Intro#" },
        { kind: "text", text: "Body" },
      ],
    },
    "absent",
    4000,
  );
  assert.equal(none.text, "Intro#\n\nBody");
  assert.equal(none.truncated, false);
});

test("ranking stays fast on many tiny blocks and long queries", () => {
  const blocks = Array.from({ length: 200_000 }, (_, index) => ({
    kind: "text" as const,
    text: index % 3 === 0 ? "ab socket" : "ab",
  }));
  const query = Array.from(
    { length: 400 },
    (_, index) => `t${index.toString(36)}x`,
  ).join(" ");
  const started = performance.now();
  const selected = selectRelevant(
    { title: "", blocks },
    `socket ${query}`,
    4000,
  );
  const elapsed = performance.now() - started;
  assert.ok(selected.text.startsWith("ab socket"));
  assert.ok(elapsed < 3000, `${elapsed.toFixed(0)} ms`);
});

test("hostile pages distill in linear time", () => {
  const size = 1024 * 1024;
  const fence = String.fromCharCode(96).repeat(3);
  const inputs: [string, () => unknown][] = [
    ["many <", () => distillHtml("<".repeat(size))],
    ["unclosed pre", () => distillHtml(`<pre>${" ".repeat(size)}x</pre`)],
    ["unclosed tags", () => distillHtml("<p ".repeat(size / 3))],
    ["unclosed script", () => distillHtml("<script".repeat(size / 7))],
    ["unclosed comments", () => distillHtml("<!--".repeat(size / 4))],
    ["fence whitespace", () => distillPlain(`${fence}\n${" ".repeat(size)}x`)],
  ];
  for (const [name, run] of inputs) {
    const started = performance.now();
    const distilled = run() as ReturnType<typeof distillHtml>;
    selectRelevant(distilled, "socket keepAlive", 4000);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 3000, `${name}: ${elapsed.toFixed(0)} ms`);
  }
});

test("large relevant code is cut, and cuts never split a character", async (context) => {
  const code = `socket.setKeepAlive(true);\n${"line();\n".repeat(400)}`;
  const selected = selectRelevant(
    { title: "", blocks: [{ kind: "code", text: code }] },
    "socket keepAlive",
    600,
  );
  assert.ok(selected.text.length <= 600);
  assert.ok(selected.text.startsWith("```\nsocket.setKeepAlive"));
  assert.ok(selected.text.endsWith("\n```"));
  assert.equal(selected.truncated, true);

  const emoji = String.fromCodePoint(0x1f600);
  const cut = selectRelevant(
    {
      title: "",
      blocks: [{ kind: "text", text: `socket ${emoji.repeat(400)}` }],
    },
    "socket",
    301,
  );
  for (let index = 0; index < cut.text.length; index++) {
    const code = cut.text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = cut.text.charCodeAt(index + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, "lone high surrogate");
    }
  }

  const longUrl = `https://example.com/${"a".repeat(5000)}`;
  const client = await connect(
    context,
    createResearchServer({
      fetchPage: (url) =>
        Promise.resolve({
          url,
          finalUrl: longUrl,
          contentType: "text/plain",
          body: "The socket keepAlive passage.",
        }),
    }),
  );
  const result = await client.callTool({
    name: "fetch_distilled",
    arguments: { url: "https://example.com/", query: "socket", maxTokens: 300 },
  });
  const parsed = fetchDistilledOutputSchema.parse(result.structuredContent);
  assert.equal(parsed.finalUrl, longUrl);
  assert.match(parsed.text, /socket keepAlive passage/u);
  assert.ok((parsed.text.split("\n")[0] ?? "").length <= 310);
});

test("research-server rejects allow-host values that are not hostnames", async () => {
  const { spawnSync } = await import("node:child_process");
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  for (const value of [".", "..", "-", "a..b", "-a.com", "a b"]) {
    const result = spawnSync(
      process.execPath,
      [cli, "research-server", "--allow-host", value],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.notEqual(result.status, 0, value);
    assert.match(result.stderr, /Usage: reprogate research-server/u, value);
  }
});

test("declarations and reserved IPv6 space are handled", () => {
  const distilled = distillHtml(
    '<?xml version="1.0"?><!DOCTYPE html><html><body><![CDATA[x]]><p>hi</p></body></html>',
  );
  assert.deepEqual(distilled.blocks, [{ kind: "text", text: "hi" }]);
  for (const address of ["::1:0:0:1", "::ffff:0:a00:1"])
    assert.equal(isBlockedAddress(address), true, address);
  for (const address of ["::ffff:8.8.8.8", "64:ff9b::808:808"])
    assert.equal(isBlockedAddress(address), false, address);
});

test("distillHtml distinguishes custom hyphenated tags and ignores non-document titles", () => {
  const html = [
    "<!DOCTYPE html><html><head>",
    "<!-- <title>Comment title</title> -->",
    "<script>const s = '<title>Script title</title>';</script>",
    "<svg><title>Icon title</title></svg>",
    "<title-bar>Not the document title</title-bar>",
    "<title>Real &amp; </title-bar>Title</title>",
    "</head><body>",
    "<header-menu><p>Menu item</p></header-menu>",
    "<nav-bar>Section link</nav-bar> ",
    "<script-loader>Loader note</script-loader> ",
    "<pre-wrap>Wrapped paragraph</pre-wrap>",
    "<pre>a</pre-wrap>b\nreturn tag;</pre>",
    "</body></html>",
  ].join("");

  const distilled = distillHtml(html);
  assert.equal(distilled.title, "Real & Title");
  assert.deepEqual(distilled.blocks, [
    { kind: "text", text: "Menu item" },
    { kind: "text", text: "Section link Loader note Wrapped paragraph" },
    { kind: "code", text: "ab\nreturn tag;" },
  ]);
});

test("distillHtml stays linear with repeated near-matching closing tags", () => {
  const size = 200_000;
  const repeats = Math.floor((size - 64) / "</pre-wrap>".length);
  const preBody = "</pre-wrap>".repeat(repeats);
  const html = `<title>${"</title-x>".repeat(2000)}Ok</title><pre>${preBody}end</pre>`;
  const start = performance.now();
  const distilled = distillHtml(html);
  const elapsed = performance.now() - start;
  assert.equal(distilled.title, "Ok");
  assert.equal(distilled.blocks.length, 1);
  const [block] = distilled.blocks;
  assert.ok(block);
  assert.equal(block.kind, "code");
  assert.ok(block.text.endsWith("end"));
  assert.ok(
    elapsed < 1000,
    `expected linear distillation, took ${elapsed.toFixed(1)}ms`,
  );
});

test("distillHtml handles abruptly-closed and bang-closed HTML comments", () => {
  const cases: [
    string,
    { title: string; blocks: { kind: string; text: string }[] },
  ][] = [
    [
      "<!--><title>Empty Abrupt</title><p>Kept</p><!-- later --><p>After</p>",
      {
        title: "Empty Abrupt",
        blocks: [
          { kind: "text", text: "Kept" },
          { kind: "text", text: "After" },
        ],
      },
    ],
    [
      "<!---><title>Dash Abrupt</title><p>Kept</p><!-- later --><p>After</p>",
      {
        title: "Dash Abrupt",
        blocks: [
          { kind: "text", text: "Kept" },
          { kind: "text", text: "After" },
        ],
      },
    ],
    [
      "<!----><title>Normal Empty</title><p>Kept</p>",
      { title: "Normal Empty", blocks: [{ kind: "text", text: "Kept" }] },
    ],
    [
      "<!-- note --!><title>Bang Closed</title><p>After bang</p><!-- end -->",
      { title: "Bang Closed", blocks: [{ kind: "text", text: "After bang" }] },
    ],
    [
      "<!-- a --!b <p>Hidden</p> --><p>Visible</p>",
      { title: "", blocks: [{ kind: "text", text: "Visible" }] },
    ],
    [
      "<!-- a ---><p>Triple dash</p><!-- b ---!><p>Triple bang</p>",
      {
        title: "",
        blocks: [
          { kind: "text", text: "Triple dash" },
          { kind: "text", text: "Triple bang" },
        ],
      },
    ],
    [
      "<!---!><p>Still commented</p>--><p>After real end</p>",
      { title: "", blocks: [{ kind: "text", text: "After real end" }] },
    ],
    [
      "<!-- a --!---><p>After bang-dash</p><!-- b --",
      { title: "", blocks: [{ kind: "text", text: "After bang-dash" }] },
    ],
  ];
  for (const [html, expected] of cases) {
    assert.deepEqual(distillHtml(html), expected, html);
  }
});

test("distillHtml scans mixed and dash-heavy HTML comments in linear time", () => {
  const inputs: [string, string][] = [
    ["many normal comments", "<!--a-->".repeat(50_000) + "<p>end</p>"],
    ["many bang comments", "<!--a--!>".repeat(50_000) + "<p>end</p>"],
    ["many abrupt comments", "<!-->".repeat(50_000) + "<p>end</p>"],
    ["long dash run", `<!--${"-".repeat(200_000)}><p>end</p>`],
  ];
  for (const [name, html] of inputs) {
    const start = performance.now();
    const distilled = distillHtml(html);
    const elapsed = performance.now() - start;
    assert.deepEqual(distilled.blocks, [{ kind: "text", text: "end" }], name);
    assert.ok(elapsed < 1000, `${name}: took ${elapsed.toFixed(1)}ms`);
  }
});
