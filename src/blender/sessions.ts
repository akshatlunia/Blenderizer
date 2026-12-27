// Finds running copies of Blender that have the bridge.
import { readFile, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Written by bridge/server.py when Blender starts. */
export interface Session {
  protocol: number;
  pid: number;
  port: number;
  token: string;
  blenderVersion: string;
  startedAt: number;
}

export function sessionsDir(): string {
  return join(process.env.BLENDERIZER_HOME || join(homedir(), ".blenderizer"), "sessions");
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Newest first. Removes files left behind by copies of Blender that crashed. */
export async function listSessions(dir = sessionsDir()): Promise<Session[]> {
  const names = await readdir(dir).catch(() => []);
  const sessions: Session[] = [];
  for (const name of names.filter((n) => /^\d+\.json$/.test(n))) {
    const file = join(dir, name);
    try {
      const session = JSON.parse(await readFile(file, "utf8")) as Session;
      if (isRunning(session.pid)) sessions.push(session);
      else await rm(file, { force: true });
    } catch {
      // Unreadable or just removed: not a usable session.
    }
  }
  return sessions.sort((a, b) => b.startedAt - a.startedAt);
}

export async function waitForSession(
  matches: (session: Session) => boolean,
  { timeoutMs = 60_000, dir = sessionsDir() } = {},
): Promise<Session> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = (await listSessions(dir)).find(matches);
    if (session) return session;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Blender did not start its bridge in time.");
}
