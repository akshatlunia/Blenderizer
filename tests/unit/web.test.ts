import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { WebAccess } from "../../src/web/access.ts";
import { isPublicIp, isPublicUrl } from "../../src/web/address.ts";
import { searchTavily } from "../../src/web/search.ts";

const { signal } = new AbortController();

test("tells public addresses from private ones", async () => {
  for (const ip of ["93.184.216.34", "172.32.0.1", "2606:4700::1111"]) assert.equal(isPublicIp(ip), true, ip);
  for (const ip of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "nonsense",
  ]) assert.equal(isPublicIp(ip), false, ip);

  const names: Record<string, string[]> = { "good.example": ["93.184.216.34"], "sneaky.example": ["93.184.216.34", "192.168.1.1"] };
  const allowed = (url: string) => isPublicUrl(url, async (host) => names[host] ?? Promise.reject(new Error("unknown")));
  assert.equal(await allowed("https://good.example/page"), true);
  for (const url of ["https://sneaky.example/", "https://missing.example/", "http://localhost:3000/", "http://2130706433/", "http://0x7f.1/", "http://[::1]/", "file:///c:/x", "not a url"]) {
    assert.equal(await allowed(url), false, url);
  }
});

test("opens only addresses that came from somewhere", async () => {
  const opened: string[] = [];
  const web = new WebAccess({
    search: async () => [{ title: "Mugs", url: "https://a.example/mugs#top", text: "" }],
    read: async (url) => (opened.push(url), { title: "", url, text: `See https://b.example/more. ${"x".repeat(20_000)}` }),
  });
  await assert.rejects(web.read("https://evil.example/?secret=1", signal), /did not come from/);
  await web.search("mugs", signal);
  const page = await web.read("https://a.example/mugs", signal);
  assert.match(page.text, /8\d{3} more characters not shown/);
  await web.read("https://b.example/more", signal);
  web.allowFrom("Look at (https://c.example/page_(1)) please");
  await web.read("https://c.example/page_(1", signal);
  assert.equal(opened.length, 3);
  assert.equal(new WebAccess({ search: null, read: async () => page, known: web.known }).canSearch, false);
});

test("searches with the user's key", async (t) => {
  let request: { key?: string | undefined; body?: any } = {};
  let status = 200;
  const server = createServer(async (incoming, response) => {
    let body = "";
    for await (const chunk of incoming) body += chunk;
    request = { key: incoming.headers.authorization, body: JSON.parse(body) };
    response.writeHead(status, { "content-type": "application/json", location: "http://127.0.0.1:9/" });
    response.end(JSON.stringify({ results: [{ title: "A", url: "https://a.example/", content: "Text", score: 1 }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const search = () => searchTavily("k", "mug size", signal, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  assert.deepEqual(await search(), [{ title: "A", url: "https://a.example/", text: "Text" }]);
  assert.equal(request.key, "Bearer k");
  assert.equal(request.body.query, "mug size");
  status = 401;
  await assert.rejects(search(), /did not accept the search key/);
  status = 302;
  await assert.rejects(search(), /Could not reach/);
});
