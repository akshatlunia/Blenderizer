// Decides whether a script needs the user's permission.
//
// This catches ordinary scripts that reach outside the model. It cannot stop
// one written to get around it: Python inside Blender cannot be sandboxed.

/** Modules for modelling and maths. Importing anything else asks first. */
const SAFE_MODULES = new Set(
  ("bpy bmesh mathutils math random numpy collections itertools functools operator dataclasses enum typing " +
    "time datetime re string json copy statistics colorsys bisect heapq fractions decimal textwrap traceback __future__").split(" "),
);

const NETWORK_MODULES = /^(urllib|http|socket|ssl|requests|ftplib|smtplib|asyncio|xmlrpc|webbrowser|telnetlib)$/;
const PROGRAM_MODULES = /^(subprocess|multiprocessing|ctypes|signal|winreg)$/;

const FILES = "reads or writes files";
const NETWORK = "uses the network";
const PROGRAMS = "can start other programs";
const REPLACES = "opens another file in place of your scene";
const SETTINGS = "changes Blender's settings or add-ons";
const HIDDEN = "builds code while it runs, which cannot be checked";

const PATTERNS: [RegExp, string][] = [
  [/\bread_homefile\b|\bopen_mainfile\b|\brevert_mainfile\b|\brecover_\w+/, REPLACES],
  [/(?<![.\w])open\s*\(/, FILES],
  [/\bfilepath\b|\bdirectory\s*=|\bwrite_still\b/, FILES],
  [/\bsave\w*\s*\(|\btofile\b|\bfromfile\b|\bloadtxt\b|\bgenfromtxt\b|\bmemmap\b|\bnp\.load\b|\bnumpy\.load\b/, FILES],
  [/\bbpy\.ops\.(export|import)_\w+|\bbpy\.ops\.wm\.\w*(export|import|append|link|save)\w*/, FILES],
  [/\bbpy\.data\.libraries\b|\bbpy\.ops\.(file|sound|clip|cachefile)\b|\bbpy\.\w+\.\w+\.(load|unpack\w*|pack\w*)\s*\(/, FILES],
  [/\burl_open\w*|\bonline_access\b/, NETWORK],
  [/\bpath_open\b|\bbpy\.ops\.script\b/, PROGRAMS],
  [/\bbpy\.ops\.(preferences|extensions)\b|\bcontext\.preferences\b|\baddon_utils\b|\bsave_userpref\b/, SETTINGS],
  [/(?<![.\w])(exec|eval|compile|__import__|globals|vars)\s*\(|\bimportlib\b|__(builtins|subclasses|globals|class)__|\bsys\.modules\b/, HIDDEN],
  [/\bbpy\.(app\.(handlers|timers)|utils\.(register|execfile|load_scripts))\w*|\bas_module\b|\bdriver_namespace\b/, HIDDEN],
];

export interface Check {
  /** Plain-language reasons to ask the user, or none. */
  reasons: string[];
  /** Modules this app knows nothing about. Ask about them too, if they exist. */
  unknownModules: string[];
}

export function checkScript(code: string): Check {
  const reasons = new Set<string>();
  const unknown = new Set<string>();
  // Lines joined with a backslash or semicolon still count as imports.
  const text = code.replace(/\\\r?\n/g, " ");
  const modules = [
    ...[...text.matchAll(/(?:^|[;:])[ \t]*from[ \t]+([\w.]+)[ \t]+import\b/gm)].map((m) => m[1]!),
    ...[...text.matchAll(/(?:^|[;:])[ \t]*import[ \t]+([^\n;#]+)/gm)].flatMap((m) =>
      m[1]!.split(",").map((part) => part.trim().split(/\s/)[0]!),
    ),
  ];
  for (const module of modules) {
    const name = module.split(".")[0]!;
    if (SAFE_MODULES.has(name)) continue;
    if (NETWORK_MODULES.test(name)) reasons.add(NETWORK);
    else if (PROGRAM_MODULES.test(name)) reasons.add(PROGRAMS);
    else if (/^(os|shutil|pathlib|glob|tempfile|io|zipfile|tarfile|pickle|shelve|sqlite3|csv)$/.test(name)) {
      reasons.add(FILES);
      if (name === "os") reasons.add(PROGRAMS);
    } else unknown.add(name);
  }
  for (const [pattern, reason] of PATTERNS) if (pattern.test(text)) reasons.add(reason);
  return { reasons: [...reasons], unknownModules: [...unknown] };
}
