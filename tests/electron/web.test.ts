// Reads pages with the app's hidden browser. Set BLENDERIZER_TEST_PAGE to also
// read a real page from the internet.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const electron = createRequire(import.meta.url)("electron") as unknown as string;
const PAGES: Record<string, string> = {
  "/article": `<title>Mugs</title><nav>MENU</nav><main><h1>All about mugs</h1><p id=late></p><aside>ADVERT</aside><p>${"A mug holds tea. ".repeat(20)}</p></main>
    <img src="http://127.0.0.1:1/router"><iframe src="/secret-frame"></iframe>
    <script>document.cookie = "seen=1"; localStorage.seen = 1; window.open("/popup"); setTimeout(() => (late.textContent = "Written later."), 300)</script>`,
  "/cookies": `<title>C</title><body><script>document.body.textContent = "Cookies: [" + document.cookie + "] stored: " + localStorage.seen</script>`,
  "/empty": "<title>Nothing</title><body></body>",
};

test("reads pages without keeping anything", async (t) => {
  const visited: string[] = [];
  const agents = new Set<string | undefined>();
  const server = createServer((request, response) => {
    visited.push(request.url!);
    agents.add(request.headers["user-agent"]);
    if (request.url === "/slow") return; // never answers
    if (request.url === "/file.zip") return void response.writeHead(200, { "content-type": "application/zip" }).end("PK");
    const page = PAGES[request.url!];
    response.writeHead(page ? 200 : 404, { "content-type": "text/html" }).end(page ?? "Not here");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const folder = await mkdtemp(join(tmpdir(), "blenderizer-web-"));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const main = join(folder, "reader.cjs");
  await build({ entryPoints: [join(import.meta.dirname, "reader.ts")], outfile: main, bundle: true, platform: "node", format: "cjs", external: ["electron"] });
  // Electron does not start with a web address among its arguments.
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_SITE: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [main, `--user-data-dir=${join(folder, "profile")}`], { env });
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  const timer = setTimeout(() => child.kill(), 50_000);
  await once(child, "exit");
  clearTimeout(timer);
  const report = JSON.parse(output.match(/^REPORT(.*)$/m)?.[1] ?? assert.fail(`no report: ${output}`));

  assert.equal(report.article.title, "Mugs");
  assert.match(report.article.text, /All about mugs[^]*Written later\.[^]*A mug holds tea/);
  assert.doesNotMatch(report.article.text, /MENU|ADVERT/);
  assert.equal(report.cookies.text, "Cookies: [] stored: undefined", "nothing is left from the page before");
  assert.match(report.missing.error, /error 404/);
  assert.match(report.zip.error, /not a web page/);
  assert.match(report.empty.error, /no readable text/);
  assert.match(report.stopped.error, /abort/i);
  assert.match(report.private.error, /cannot be opened/);
  assert.ok(!visited.includes("/popup"));
  for (const agent of agents) assert.match(agent!, /^Mozilla\/5\.0 \(Windows[^)]*\) AppleWebKit\/[\d.]+ \(KHTML, like Gecko\) Chrome\/[\d.]+ Safari\/[\d.]+$/);
  if (report.publicPage) {
    console.log(report.publicPage.text?.slice(0, 300) ?? report.publicPage);
    assert.ok(report.publicPage.text?.length > 200);
  }
});
