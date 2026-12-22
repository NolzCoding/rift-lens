// The League client and replay API readers (lib/lcu.ts, lib/replay-api.ts) against a local server that misbehaves.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/lcu.test.ts
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const server = http.createServer((request, response) => {
  if (request.url === "/cut-off") {
    response.writeHead(200, { "Content-Length": "1000" });
    response.write('{"half":');
    setTimeout(() => response.destroy(), 30);
    return;
  }
  // "é" is two bytes: the first ends one chunk, the second starts the next.
  const body = Buffer.from(JSON.stringify({ name: "Bébé" }));
  const split = body.indexOf(0xc3) + 1;
  response.write(body.subarray(0, split));
  setTimeout(() => response.end(body.subarray(split)), 30);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as AddressInfo;
const original = https.request;
// The client's https with its self-signed certificate, answered by the plain server above.
https.request = ((options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => http.request({ ...options, port }, callback)) as typeof https.request;
syncBuiltinESMExports();
const folder = await mkdtemp(path.join(os.tmpdir(), "rift-lens-lcu-"));
await writeFile(path.join(folder, "lockfile"), `LeagueClient:1:${port}:test:https`);
process.env.RIFT_LENS_LOL_DIR = folder;
after(() => { https.request = original; syncBuiltinESMExports(); server.close(); });

const settles = <T,>(work: Promise<T>) => Promise.race([work, new Promise<"never">((resolve) => setTimeout(() => resolve("never"), 2000))]);

test("an answer cut off half way settles: the poll that waits for it is not stuck for good", async () => {
  const { lcuJson } = await import("@/lib/lcu");
  const { replayApi } = await import("@/lib/replay-api");
  assert.equal(await settles(lcuJson("/cut-off")), null);
  await assert.rejects(settles(replayApi("/cut-off")), /closed the connection/);
});

test("letters split over two chunks stay whole", async () => {
  const { lcuJson } = await import("@/lib/lcu");
  const { replayApi } = await import("@/lib/replay-api");
  assert.deepEqual(await lcuJson("/name"), { name: "Bébé" });
  assert.deepEqual(await replayApi("/name"), { name: "Bébé" });
});
