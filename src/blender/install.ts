// Finds Blender, installs the bridge into it and starts it.
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const BRIDGE_ID = "blenderizer_bridge";
export const MINIMUM_VERSION = "4.5";

export interface Blender {
  path: string;
  /** Major and minor, such as "5.3". */
  version: string;
}

export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((v) => v.split(".").map(Number)) as [number[], number[]];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/** The program Windows opens .blend files with. Covers unusual install folders. */
async function blendFileProgram(): Promise<string[]> {
  try {
    const { stdout } = await run("reg", ["query", "HKCR\\blendfile\\shell\\open\\command", "/ve"], { windowsHide: true });
    const launcher = stdout.match(/"([^"]+\.exe)"/i)?.[1];
    return launcher ? [join(dirname(launcher), "blender.exe")] : [];
  } catch {
    return [];
  }
}

async function standardInstalls(): Promise<string[]> {
  const roots = new Set([process.env.ProgramW6432, process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]);
  const found: string[] = [];
  for (const root of roots) {
    if (!root) continue;
    const base = join(root, "Blender Foundation");
    for (const name of await readdir(base).catch(() => [])) found.push(join(base, name, "blender.exe"));
    found.push(join(root, "Steam", "steamapps", "common", "Blender", "blender.exe"));
  }
  return found;
}

export async function readVersion(path: string): Promise<string | null> {
  try {
    const { stdout } = await run(path, ["--version"], { windowsHide: true, timeout: 30_000 });
    return stdout.match(/^Blender (\d+\.\d+)/m)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The newest Blender that is new enough for the bridge. */
export async function findBlender(): Promise<Blender | null> {
  const override = process.env.BLENDERIZER_BLENDER;
  const candidates = override ? [override] : [...(await standardInstalls()), ...(await blendFileProgram())];
  const paths = [...new Map(candidates.filter((path) => existsSync(path)).map((p) => [p.toLowerCase(), p])).values()];
  const versions = await Promise.all(paths.map(async (path) => ({ path, version: await readVersion(path) })));
  const usable = versions.filter((b): b is Blender => !!b.version && compareVersions(b.version, MINIMUM_VERSION) >= 0);
  return usable.sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
}

/** Version of the bridge in the user's Blender profile, or null. */
export async function installedBridgeVersion(blender: Blender, env = process.env): Promise<string | null> {
  const profile =
    env.BLENDER_USER_RESOURCES || join(env.APPDATA ?? "", "Blender Foundation", "Blender", blender.version);
  const manifest = join(profile, "extensions", "user_default", BRIDGE_ID, "blender_manifest.toml");
  const text = await readFile(manifest, "utf8").catch(() => "");
  return text.match(/^version = "([^"]+)"/m)?.[1] ?? null;
}

/** Installs and enables the bridge. Takes effect the next time Blender starts. */
export async function installBridge(blender: Blender, zip: string, env = process.env): Promise<void> {
  const args = ["--command", "extension", "install-file", "--repo", "user_default", "--enable", zip];
  try {
    await run(blender.path, args, { env, windowsHide: true, timeout: 120_000 });
  } catch (error) {
    const { stdout = "", stderr = "" } = error as { stdout?: string; stderr?: string };
    throw new Error(`Blender could not install the bridge. ${(stderr || stdout).trim()}`, { cause: error });
  }
}

/** Opens Blender for the user, without the console window of blender.exe. */
export function startBlender(blender: Blender): void {
  const launcher = join(dirname(blender.path), "blender-launcher.exe");
  const child = spawn(existsSync(launcher) ? launcher : blender.path, [], { detached: true, stdio: "ignore" });
  child.on("error", () => {}); // shows up as Blender never connecting
  child.unref();
}

export async function isBlenderRunning(): Promise<boolean> {
  const { stdout } = await run("tasklist", ["/FI", "IMAGENAME eq blender.exe", "/NH", "/FO", "CSV"], { windowsHide: true });
  return stdout.toLowerCase().includes('"blender.exe"');
}
