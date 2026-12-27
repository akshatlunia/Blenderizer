// Bundles the app and packs the bridge into build/.
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";
import { zipSync } from "fflate";

const root = join(import.meta.dirname, "..");
const out = join(root, "build");

async function buildBridge(): Promise<void> {
  const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const manifest = await readFile(join(root, "bridge", "blender_manifest.toml"), "utf8");
  if (!manifest.includes(`\nversion = "${version}"\n`)) {
    throw new Error(`bridge/blender_manifest.toml must have the same version as package.json (${version}).`);
  }
  const files: Record<string, Uint8Array> = { LICENSE: await readFile(join(root, "LICENSE")) };
  for (const name of await readdir(join(root, "bridge"))) {
    if (/\.(py|toml)$/.test(name)) files[name] = await readFile(join(root, "bridge", name));
  }
  await writeFile(join(out, "blenderizer_bridge.zip"), zipSync(files));
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const shared = { bundle: true, absWorkingDir: root, logLevel: "warning" } as const;
await Promise.all([
  build({
    ...shared,
    entryPoints: { main: "src/main/main.ts", preload: "src/main/preload.ts" },
    outdir: "build",
    outExtension: { ".js": ".cjs" },
    platform: "node",
    format: "cjs",
    external: ["electron"],
  }),
  build({ ...shared, entryPoints: ["src/renderer/renderer.ts"], outdir: "build", platform: "browser", format: "iife" }),
  cp(join(root, "src/renderer/index.html"), join(out, "index.html")),
  cp(join(root, "src/renderer/style.css"), join(out, "style.css")),
  buildBridge(),
]);
