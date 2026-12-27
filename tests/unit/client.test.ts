// The client against a stand-in bridge. No Blender needed.
import assert from "node:assert/strict";
import { type AddressInfo, type Socket, createServer } from "node:net";
import { type TestContext, test } from "node:test";
import { BlenderClient } from "../../src/blender/client.ts";

type Request = { id: number; method: string; params: Record<string, unknown> };

/** A bridge that accepts any "hello" and passes other requests to `handle`. */
async function fakeBridge(t: TestContext, handle: (request: Request, socket: Socket) => void) {
  const server = createServer((socket) => {
    let text = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      text += chunk;
      const lines = text.split("\n");
      text = lines.pop()!;
      for (const line of lines) {
        const request = JSON.parse(line) as Request;
        if (request.method === "hello") socket.write(`{"id":${request.id},"result":{}}\n`);
        else handle(request, socket);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = await BlenderClient.connect({ port: (server.address() as AddressInfo).port, token: "t" });
  t.after(() => (client.close(), server.close()));
  return client;
}

test("matches replies to requests when they arrive out of order", async (t) => {
  const waiting: Request[] = [];
  const client = await fakeBridge(t, (request, socket) => {
    waiting.push(request);
    if (waiting.length < 2) return;
    for (const { id, method } of waiting.reverse()) socket.write(`${JSON.stringify({ id, result: method })}\n`);
  });
  assert.deepEqual(await Promise.all([client.request("a"), client.request("b")]), ["a", "b"]);
});

test("reads a reply split in the middle of a character", async (t) => {
  const client = await fakeBridge(t, ({ id }, socket) => {
    const bytes = Buffer.from(`${JSON.stringify({ id, result: "Würfel" })}\n`);
    const split = bytes.indexOf(0xc3) + 1;
    socket.write(bytes.subarray(0, split));
    setTimeout(() => socket.write(bytes.subarray(split)), 30);
  });
  assert.equal(await client.request("name"), "Würfel");
});

test("reports bridge errors with their code", async (t) => {
  const client = await fakeBridge(t, ({ id }, socket) => {
    socket.write(`${JSON.stringify({ id, error: { code: "not_found", message: "no such object" } })}\n`);
  });
  await assert.rejects(client.request("x"), { name: "BridgeError", code: "not_found", message: "no such object" });
});

test("a timeout leaves the connection usable", async (t) => {
  const client = await fakeBridge(t, ({ id, method }, socket) => {
    const reply = () => socket.write(`${JSON.stringify({ id, result: method })}\n`);
    if (method === "slow") setTimeout(reply, 80);
    else reply();
  });
  await assert.rejects(client.request("slow", {}, 20), { code: "timeout" });
  await new Promise((resolve) => setTimeout(resolve, 100)); // the late reply arrives and is ignored
  assert.equal(await client.request("quick"), "quick");
});

test("fails waiting requests when Blender goes away", async (t) => {
  const client = await fakeBridge(t, (_request, socket) => socket.destroy());
  let closes = 0;
  client.on("close", () => closes++);
  await assert.rejects(client.request("x"), { code: "closed" });
  await assert.rejects(client.request("y"), { code: "closed" });
  client.close();
  assert.equal(closes, 1);
});
