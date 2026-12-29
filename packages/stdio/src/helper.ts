import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);
const appName = "xTool MCP Helper.app";

export interface HelperLocation {
  socketPath: string;
  appPaths: string[];
  open: (appPath: string) => Promise<unknown>;
}

const defaultLocation: HelperLocation = {
  socketPath: join(homedir(), "Library/Application Support/xTool MCP Helper/helper.sock"),
  appPaths: [join("/Applications", appName), join(homedir(), "Applications", appName)],
  // It must be opened by macOS, not run as a child process. A child's Accessibility use would be
  // charged to the app running this server, which is what the helper exists to avoid.
  open: appPath => execute("/usr/bin/open", ["-g", appPath], { timeout: 8000 })
};

function notListening(error: unknown) {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ECONNREFUSED");
}

function exchange(socketPath: string, request: string, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => socket.destroy(new Error("Studio accessibility operation timed out on macOS.")), timeout);
    socket.on("connect", () => socket.write(request + "\n"));
    socket.on("data", chunk => chunks.push(chunk));
    socket.on("error", error => { clearTimeout(timer); reject(error); });
    socket.on("close", () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString("utf8")); });
  });
}

/**
 * Sends one command to xTool MCP Helper, opening it first if it is installed but not running.
 * Returns null only when there is no helper. A refusal is an error, so callers cannot fall back past it.
 */
export async function runWithHelper(action: string, parameters: Record<string, unknown>, timeout: number,
  location: HelperLocation = defaultLocation): Promise<{ result: any } | null> {
  const timeoutMs = Math.min(20000, Math.max(500, Math.round(timeout)));
  const request = JSON.stringify({ ...parameters, version: 1, action, timeoutMs });
  const send = () => exchange(location.socketPath, request, timeoutMs + 1000);
  let reply: string;
  try {
    reply = await send();
  } catch (error) {
    if (!notListening(error)) throw error;
    let appPath: string | undefined;
    for (const path of location.appPaths) {
      if (await stat(path).catch(() => null)) { appPath = path; break; }
    }
    if (!appPath) return null;
    await location.open(appPath);
    const deadline = performance.now() + 6000;
    while (true) {
      await delay(200);
      try {
        reply = await send();
        break;
      } catch (failure) {
        if (!notListening(failure)) throw failure;
        if (performance.now() >= deadline) throw new Error("xTool MCP Helper did not start. Open it from the Applications folder.");
      }
    }
  }
  let answer: { ok?: boolean; result?: unknown; message?: string };
  try {
    answer = JSON.parse(reply);
  } catch {
    throw new Error("xTool MCP Helper closed the connection without an answer.");
  }
  if (answer.ok !== true) throw new Error(answer.message || "xTool MCP Helper refused the command.");
  return { result: answer.result };
}
