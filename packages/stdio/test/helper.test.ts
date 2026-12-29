import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runWithHelper, type HelperLocation } from "../src/helper.js";

const skip = process.platform === "win32";

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "xh-"));
  const requests: any[] = [];
  let server: Server | undefined;
  const listen = (reply: string) => new Promise<void>(resolve => {
    server = createServer(socket => socket.once("data", data => {
      requests.push(JSON.parse(data.toString()));
      socket.end(reply);
    })).listen(location.socketPath, () => resolve());
  });
  const location: HelperLocation = {
    socketPath: join(directory, "s"), appPaths: [], open: async () => { throw new Error("unexpected open"); }
  };
  const cleanup = async () => { server?.close(); await rm(directory, { recursive: true, force: true }); };
  return { directory, requests, listen, location, cleanup };
}

test("without a helper the caller is told to use its own method", { skip }, async () => {
  const { location, cleanup } = await setup();
  try {
    assert.equal(await runWithHelper("snapshot", {}, 1000, location), null);
  } finally { await cleanup(); }
});

test("an installed helper is opened and then used", { skip }, async () => {
  const { directory, requests, listen, location, cleanup } = await setup();
  try {
    location.appPaths = [join(directory, "missing.app"), directory];
    location.open = async path => { assert.equal(path, directory); await listen('{"ok":true,"result":"invoked"}\n'); };
    assert.deepEqual(await runWithHelper("preview", { path: "/a/b.xs" }, 1000, location), { result: "invoked" });
    assert.deepEqual(requests, [{ path: "/a/b.xs", version: 1, action: "preview", timeoutMs: 1000 }]);
  } finally { await cleanup(); }
});

test("a refusal is an error, not a reason to fall back", { skip }, async () => {
  const { listen, location, cleanup } = await setup();
  try {
    await listen('{"ok":false,"error":"not_allowed","message":"The user did not allow this."}\n');
    await assert.rejects(runWithHelper("snapshot", {}, 1000, location), /did not allow/);
  } finally { await cleanup(); }
});

test("a helper that hangs up is an error", { skip }, async () => {
  const { listen, location, cleanup } = await setup();
  try {
    await listen("");
    await assert.rejects(runWithHelper("snapshot", {}, 1000, location), /without an answer/);
  } finally { await cleanup(); }
});
