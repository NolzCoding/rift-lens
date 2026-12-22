// Who may call the local API (lib/local-request.ts), and that every route asks.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/local-request.test.ts
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { foreignReason, refuseForeign } from "@/lib/local-request";

const reason = (headers: Record<string, string>) => foreignReason(new Headers(headers));

test("the app's own pages, the address bar, other programs and a phone on the Wi-Fi are let in", () => {
  assert.equal(reason({ host: "localhost:3000", "sec-fetch-site": "same-origin", origin: "http://localhost:3000" }), null);
  assert.equal(reason({ host: "127.0.0.1:3000", "sec-fetch-site": "none" }), null);
  assert.equal(reason({ host: "[::1]:3000" }), null);
  assert.equal(reason({ host: "192.168.1.20:3000", origin: "http://192.168.1.20:3000" }), null, "plain http on the LAN: no Sec-Fetch-Site");
  assert.equal(reason({ host: `${os.hostname()}:3000` }), null);
});

test("another site's page cannot call the API, with or without a preflight", () => {
  assert.ok(reason({ host: "localhost:3000", "sec-fetch-site": "cross-site", origin: "https://evil.example", "content-type": "text/plain" }));
  assert.ok(reason({ host: "localhost:3000", "sec-fetch-site": "cross-site" }), "an <img> GET: no Origin");
  assert.ok(reason({ host: "localhost:3000", "sec-fetch-site": "same-site", origin: "http://localhost:5173" }), "another local server's page");
  assert.ok(reason({ host: "192.168.1.20:3000", origin: "https://evil.example" }));
  assert.ok(reason({ host: "localhost:3000", origin: "null" }));
});

test("DNS rebinding: a request under a foreign host name is refused even as same-origin", () => {
  assert.ok(reason({ host: "evil.example:3000", "sec-fetch-site": "same-origin", origin: "http://evil.example:3000" }));
  assert.ok(reason({ host: "localhost.evil.example" }));
  assert.ok(reason({ host: "127.0.0.1.nip.io:3000" }));
  assert.equal(refuseForeign(new Request("http://localhost:3000/", { headers: { host: "evil.example" } }))?.status, 403);
});

test("every API route checks each of its handlers", async () => {
  const root = path.join(process.cwd(), "app", "api");
  const routes = (await readdir(root, { recursive: true })).filter((name) => name.endsWith("route.ts"));
  assert.ok(routes.length >= 12);
  for (const name of routes) {
    const source = await readFile(path.join(root, name), "utf8");
    const handlers = source.match(/export async function (GET|POST|PUT|PATCH|DELETE)\b/g) || [];
    assert.equal((source.match(/refuseForeign\(request\)/g) || []).length, handlers.length, name);
  }
});
