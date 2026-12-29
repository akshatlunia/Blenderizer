// The tools the model can use. All of them act on the connected Blender.
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { z } from "zod";
import type { BlenderClient } from "../blender/client.ts";
import type { Exported } from "../blender/files.ts";
import type { Picture, ToolSpec } from "../llm/types.ts";
import type { WebAccess } from "../web/access.ts";
import { checkScript } from "./approval.ts";

export interface ToolContext {
  blender: BlenderClient;
  /** A path for a new picture file. */
  picturePath(extension: "jpg" | "png"): string;
  /** Asks the user. Resolves to false if they decline or stop the request. */
  approve(reasons: string[], code: string): Promise<boolean>;
  /** Lets the user choose where to save, then exports. Resolves to null if they cancel. */
  exportModel(suggestedName: string, objects?: string[]): Promise<(Exported & { path: string }) | null>;
  /** Null when the provider searches by itself, or the user turned it off. */
  web: WebAccess | null;
  signal: AbortSignal;
}

export interface ToolOutput {
  text: string;
  pictures?: Picture[];
  failed?: boolean;
}

export interface Tool<Schema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: Schema;
  /** What the model or chat must have for this tool to be offered. */
  needs?: "sight" | "web" | "search";
  /** What the chat shows the user. */
  label(input: z.infer<Schema>): string;
  code?(input: z.infer<Schema>): string;
  run(input: z.infer<Schema>, context: ToolContext): Promise<ToolOutput>;
}

const tool = <Schema extends z.ZodType>(definition: Tool<Schema>): Tool => definition as unknown as Tool;

const SCRIPT_TIMEOUT = 5 * 60_000;

/** [azimuth, elevation] in degrees. Azimuth 0 looks at the front. */
const ANGLES = {
  perspective: [35, 25],
  perspective_back: [215, 25],
  perspective_above: [35, 60],
  perspective_below: [35, -30],
  front: [0, 0],
  back: [180, 0],
  left: [-90, 0],
  right: [90, 0],
  top: [0, 90],
  bottom: [0, -90],
} satisfies Record<string, [number, number]>;
type Angle = keyof typeof ANGLES;

async function readPictures(paths: string[]): Promise<Picture[]> {
  return Promise.all(
    paths.map(async (path) => ({
      mediaType: extname(path) === ".png" ? ("image/png" as const) : ("image/jpeg" as const),
      data: await readFile(path, "base64"),
      file: basename(path),
    })),
  );
}

export const tools: Tool[] = [
  tool({
    name: "get_scene",
    description:
      "List what is in the open Blender scene: every object with its type, position, size, materials, modifiers and face count, plus the selection, mode and units. " +
      "Call this at the start of a request, and again whenever the user may have changed something.",
    schema: z.object({}),
    label: () => "Looking at what's in the scene",
    async run(_input, { blender }) {
      const scene = await blender.getScene({ limit: 100 });
      const hidden = scene.objectCount - scene.objects.length;
      return { text: JSON.stringify(scene) + (hidden > 0 ? `\n${hidden} more objects not listed.` : "") };
    },
  }),
  tool({
    name: "run_python",
    description:
      "Run a Python script inside the open Blender. This is how you build and change everything. " +
      "`bpy` is already imported; import other modules yourself. Each script is one undo step, and a script that fails is undone completely, so nothing it did remains. " +
      "Variables do not carry over between scripts: find objects again by name. Use print() to see values. " +
      "Scripts that touch files, the network or other programs make the user stop and approve them, so avoid those unless the request needs them.",
    schema: z.object({
      explanation: z
        .string()
        .describe("One short sentence telling the user what this step does and why, in everyday words. They see it while the step runs."),
      code: z.string().min(1).describe("The Python script."),
      read_only: z
        .boolean()
        .optional()
        .describe("Set to true if the script only reads or prints and changes nothing. It then adds no undo step."),
    }),
    label: (input) => input.explanation,
    code: (input) => input.code,
    async run({ code, explanation, read_only }, { blender, approve }) {
      const { reasons, unknownModules } = checkScript(code);
      if (unknownModules.length) {
        // Models sometimes invent modules. Do not trouble the user with those.
        const find = `import importlib.util\nresult = [n for n in ${JSON.stringify(unknownModules)} if not importlib.util.find_spec(n)]`;
        const missing = (await blender.runPython(find, { readOnly: true })).result as string[];
        if (missing.length) {
          return { text: `Nothing ran, because Blender has no Python module called ${missing.join(", ")}.`, failed: true };
        }
        reasons.push(...unknownModules.map((name) => `uses the Python module "${name}"`));
      }
      if (reasons.length && !(await approve(reasons, code))) {
        return { text: "The user did not allow this script, so it did not run. Find another way, or ask them.", failed: true };
      }
      const label = `Blenderizer: ${explanation.slice(0, 60)}`;
      const { ok, output, result, error, rolledBack } = await blender.runPython(
        code,
        { label, readOnly: read_only },
        SCRIPT_TIMEOUT,
      );
      const parts = [
        ok ? "The script finished." : `The script failed.${rolledBack ? " Everything it changed was undone." : ""}`,
        error && `Error:\n${error}`,
        output && `Printed:\n${output}`,
        result !== undefined && result !== null && `result = ${JSON.stringify(result)}`,
      ];
      return { text: parts.filter(Boolean).join("\n\n"), failed: !ok };
    },
  }),
  tool({
    name: "view_model",
    description:
      "See the model. Returns one picture for each angle, framed to fit, without moving the user's own view. " +
      "Call this after each meaningful change to check the shape, and before you say you are finished. Ask for two or three angles that would show a mistake.",
    schema: z.object({
      angles: z.array(z.enum(Object.keys(ANGLES) as [Angle, ...Angle[]])).min(1).max(4),
      objects: z.array(z.string()).optional().describe("Frame only these objects. Leave out to frame everything visible."),
      shading: z
        .enum(["solid", "material"])
        .optional()
        .describe('"solid" (default) is fast and best for shape. "material" shows colours and materials.'),
    }),
    needs: "sight",
    label: ({ shading }) => (shading === "material" ? "Checking the colours and materials" : "Checking how it looks"),
    async run({ angles, objects, shading }, { blender, picturePath }) {
      const shots = angles.map((angle: Angle) => ({ angle: ANGLES[angle] as [number, number], path: picturePath("jpg") }));
      const { files } = await blender.viewModel({
        shots,
        shading: shading ?? "solid",
        ...(objects?.length && { objects }),
      });
      return { text: `Angles: ${angles.join(", ")}`, pictures: await readPictures(files) };
    },
  }),
  tool({
    name: "screenshot_editor",
    description:
      "See the whole Blender window exactly as the user sees it, with its panels and menus. " +
      "Use it to answer questions about Blender's interface or what is on the user's screen. To check the model, use view_model.",
    schema: z.object({}),
    needs: "sight",
    label: () => "Looking at your Blender window",
    async run(_input, { blender, picturePath }) {
      const { file } = await blender.screenshotEditor(picturePath("png"));
      return { text: "The Blender window:", pictures: await readPictures([file]) };
    },
  }),
  tool({
    name: "undo",
    description:
      "Undo the latest changes in Blender, one step per run_python script (read-only ones excluded). It can also undo the user's own latest changes, so count carefully.",
    schema: z.object({ steps: z.number().int().min(1).max(50) }),
    label: ({ steps }) => (steps === 1 ? "Undoing the last step" : `Undoing the last ${steps} steps`),
    async run({ steps }, { blender }) {
      const { undone } = await blender.undo(steps);
      return { text: `Undid ${undone} of ${steps} steps.`, failed: undone === 0 };
    },
  }),
  tool({
    name: "export_model",
    description:
      "Export the model as a glTF file (.glb) for game engines and other programs. The user picks the place and name in a Save window, so do not ask for them. " +
      "Modifiers are applied. Cameras and lights are left out. Call this only when the user asks for a file.",
    schema: z.object({
      name: z.string().describe("Suggested file name, without the extension."),
      objects: z.array(z.string()).optional().describe("Export only these objects and their children. Leave out to export everything visible."),
    }),
    label: () => "Exporting the model",
    async run({ name, objects }, { exportModel }) {
      const saved = await exportModel(name, objects?.length ? objects : undefined);
      if (!saved) return { text: "The user closed the Save window, so nothing was exported.", failed: true };
      return { text: `Saved ${basename(saved.path)}: ${saved.objects} objects, ${saved.faces} faces, ${Math.ceil(saved.bytes / 1000)} kB.` };
    },
  }),
  tool({
    name: "web_search",
    description:
      "Search the web. Use it to check how a real thing looks or how big it is, or to look up a Blender function you are unsure of. Returns the best few pages with a short extract from each.",
    schema: z.object({ query: z.string().min(1) }),
    needs: "search",
    label: ({ query }) => `Searching the web for "${query}"`,
    async run({ query }, { web, signal }) {
      const results = await web!.search(query, signal);
      return { text: results.map(({ title, url, text }) => `${title}\n${url}\n${text}`).join("\n\n") || "Nothing found." };
    },
  }),
  tool({
    name: "web_fetch",
    description: "Read the text of one web page. Its address must come from the user, a search or a page you have read.",
    schema: z.object({ url: z.string() }),
    needs: "web",
    label: ({ url }) => `Reading ${url}`,
    async run({ url }, { web, signal }) {
      const page = await web!.read(url, signal);
      return { text: `${page.title}\n${page.url}\n\n${page.text}` };
    },
  }),
];

/** The tools this model can use in this chat. */
export function usableTools({ sight, web }: { sight: boolean; web: WebAccess | null }): Tool[] {
  const has = { sight, web: !!web, search: !!web?.canSearch };
  return tools.filter(({ needs }) => !needs || has[needs]);
}

export function toolSpec({ name, description, schema }: Tool): ToolSpec {
  const { $schema: _, ...json } = z.toJSONSchema(schema, { io: "input" });
  return { name, description, schema: json };
}
