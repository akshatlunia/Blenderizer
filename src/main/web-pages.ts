// Web pages: read in a hidden window for local models, or shown to the user in
// a window of the app. Neither can reach the app, its keys or the home network.
import { BrowserWindow, type Session, session } from "electron";
import type { Page } from "../web/access.ts";
import { isPublicUrl } from "../web/address.ts";

const LOAD_TIME = 20_000;
const SETTLE_TIME = 4_000;

export type IsAllowed = (url: string, session: Session) => Promise<boolean>;

const isPublic: IsAllowed = (url, web) =>
  isPublicUrl(url, async (host) => (await web.resolveHost(host)).endpoints.map(({ address }) => address));

const prepared = new WeakSet<Session>();

/** A browser profile that is kept in memory only and refuses everything but pages. */
function webSession(name: string, isAllowed: IsAllowed): Session {
  const web = session.fromPartition(name);
  web.webRequest.onBeforeRequest(({ url }, answer) => {
    if (/^(data|blob|about):/.test(url)) return answer({});
    isAllowed(url, web).then((allowed) => answer({ cancel: !allowed }), () => answer({ cancel: true }));
  });
  if (prepared.has(web)) return web;
  prepared.add(web);
  web.setUserAgent(web.getUserAgent().replace(/ (?!Mozilla|AppleWebKit|Chrome|Safari)[\w.-]+\/[\d.]+/g, ""));
  web.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  web.setPermissionCheckHandler(() => false);
  web.on("will-download", (event) => event.preventDefault());
  return web;
}

function webWindow(web: Session, show: boolean): BrowserWindow {
  const window = new BrowserWindow({
    show,
    width: 1100,
    height: 800,
    autoHideMenuBar: true,
    webPreferences: { session: web, sandbox: true, contextIsolation: true, backgroundThrottling: false },
  });
  window.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  return window;
}

/** Runs in the page, apart from the page's own scripts. Prefers the main text to menus and adverts. */
const EXTRACT = `(() => {
  const length = (element) => element?.innerText.trim().length ?? 0;
  const candidates = [...document.querySelectorAll("main, article, [role=main]")].sort((a, b) => length(b) - length(a));
  const root = length(candidates[0]) > 200 ? candidates[0] : document.body;
  if (!root) return { title: document.title, text: "" };
  for (const extra of root.querySelectorAll("nav, aside, footer, dialog, form, [role=navigation], [aria-hidden=true]")) extra.remove();
  return { title: document.title, text: root.innerText.replace(/[ \\t]+/g, " ").replace(/\\s*\\n\\s*\\n\\s*/g, "\\n\\n").trim() };
})()`;
const LENGTH = "document.body?.innerText.length ?? 0";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Loads a page in a hidden window and returns its text. */
export async function readPage(url: string, signal: AbortSignal, isAllowed = isPublic): Promise<Page> {
  signal.throwIfAborted();
  const web = webSession("read", isAllowed);
  if (!(await isAllowed(url, web))) throw new Error("That address cannot be opened. It does not exist, or it is not on the public internet.");
  const window = webWindow(web, false);
  const { webContents } = window;
  webContents.setAudioMuted(true);
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const stop = () => window.destroy();
  signal.addEventListener("abort", stop, { once: true });
  const inPage = (code: string) => webContents.executeJavaScriptInIsolatedWorld(999, [{ code }]);
  try {
    let status = 0;
    let type = "";
    webContents.on("did-navigate", (_event, _url, code) => (status = code));
    web.webRequest.onHeadersReceived(({ resourceType, responseHeaders = {} }, answer) => {
      if (resourceType === "mainFrame") {
        const name = Object.keys(responseHeaders).find((header) => header.toLowerCase() === "content-type");
        type = (name && responseHeaders[name]?.[0]) || "";
      }
      answer({});
    });
    const failure = await Promise.race([
      webContents.loadURL(url).then(() => null, (error: Error & { code?: string }) => error),
      pause(LOAD_TIME).then(() => null), // slow adverts, usually: the text may be there already
    ]);
    signal.throwIfAborted();
    if (type && !/html|text\/|json|xml/i.test(type)) throw new Error("This is not a web page but a file, which cannot be read.");
    if (failure && !/ERR_ABORTED/.test(failure.message)) throw new Error(`The page did not load (${failure.code ?? failure.message}).`);
    if (status >= 400) throw new Error(`The site refused to show this page (error ${status}).`);

    // Many pages write their text after loading. Wait until it stops growing.
    let length = -1;
    for (const end = Date.now() + SETTLE_TIME; Date.now() < end; await pause(400)) {
      const now = (await Promise.race([inPage(LENGTH), pause(1_000)])) as number | undefined;
      if (now && now === length) break;
      length = now ?? -1;
    }
    const page = (await Promise.race([inPage(EXTRACT), pause(5_000)])) as { title: string; text: string } | undefined;
    if (!page?.text) throw new Error("The page has no readable text. It may need a login or a check that you are human.");
    return { ...page, url: webContents.getURL() };
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    if (!window.isDestroyed()) window.destroy();
    await Promise.all([web.clearStorageData(), web.clearCache()]);
  }
}

/** Opens a source in a window of the app. The user's own browser is never used. */
export function showPage(url: string, isAllowed = isPublic): void {
  if (!/^https?:\/\//.test(url)) return;
  const window = webWindow(webSession("show", isAllowed), true);
  const open = (address: string) =>
    window.webContents.loadURL(address).catch((error: Error & { code?: string }) => {
      if (error.code !== "ERR_ABORTED" && !window.isDestroyed()) window.setTitle(`Could not open ${address}`);
    });
  window.webContents.setWindowOpenHandler(({ url: next }) => {
    if (/^https?:\/\//.test(next)) void open(next);
    return { action: "deny" };
  });
  void open(url);
}
