// Runs inside Electron for web.test.ts: reads pages and prints what came out.
import { app } from "electron";
import { readPage } from "../../src/main/web-pages.ts";

const base = process.env.TEST_SITE!;
const publicUrl = process.env.BLENDERIZER_TEST_PAGE;
const { signal } = new AbortController();
const attempt = (work: Promise<unknown>) => work.catch((error: Error) => ({ error: error.message }));

app.on("window-all-closed", () => {}); // hidden windows come and go
void app.whenReady().then(async () => {
  // The stand-in site is on this computer, so the test allows exactly that one.
  const allowTest = async (url: string) => url.startsWith(base);
  const read = (path: string) => attempt(readPage(base + path, signal, allowTest));
  const report: Record<string, unknown> = {};
  report.article = await read("/article");
  report.cookies = await read("/cookies");
  report.missing = await read("/missing");
  report.zip = await read("/file.zip");
  report.empty = await read("/empty");
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 300);
  report.stopped = await attempt(readPage(`${base}/slow`, stop.signal, allowTest));
  report.private = await attempt(readPage(`${base}/article`, signal)); // with the real rule
  report.publicPage = publicUrl ? await attempt(readPage(publicUrl, signal)) : null;
  console.log(`REPORT${JSON.stringify(report)}`);
  app.exit(0);
});
