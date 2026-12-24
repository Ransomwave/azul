import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BuildCommand } from "../build.js";
import { config } from "../config.js";
import type { InstanceData } from "../ipc/messages.js";

config.port = 0;

/** Runs a build against a Studio that connects immediately, and returns what it was sent. */
async function runWithFakeStudio(
  command: BuildCommand,
): Promise<{ built: boolean; sent: InstanceData[] }> {
  const internal = command as unknown as {
    ipc: {
      close(): Promise<void>;
      onConnection(handler: () => void): void;
      onHandshake(handler: () => void): void;
      send(message: { data: InstanceData[] }): void;
    };
  };
  await internal.ipc.close();

  let sent: InstanceData[] = [];
  internal.ipc = {
    close: async () => {},
    onConnection: () => {},
    onHandshake: (handler) => handler(),
    send: (message) => {
      sent = message.data;
    },
  };

  const built = await command.run();
  return { built, sent };
}

test("build from an unparsable sourcemap is cancelled instead of falling back to the filesystem", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "azul-build-test-"));
  const sourcemapPath = path.join(tmp, "game.sourcemap.json");
  fs.writeFileSync(
    sourcemapPath,
    '{\n<<<<<<< HEAD\n  "name": "Game"\n=======\n  "name": "Other"\n>>>>>>> branch\n}\n',
  );
  fs.mkdirSync(path.join(tmp, "sync", "ServerScriptService"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(tmp, "sync", "ServerScriptService", "Main.server.luau"),
    "print('hi')\n",
  );

  const command = new BuildCommand({
    syncDir: path.join(tmp, "sync"),
    useSourcemapAsSource: true,
    sourcemapPath,
    destructive: true,
  });
  try {
    assert.equal(await command.run(), false);
  } finally {
    await (
      command as unknown as { ipc: { close(): Promise<void> } }
    ).ipc.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("build from a sourcemap adds new script files and drops deleted ones", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "azul-build-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const serviceDir = path.join(tmp, "sync", "ServerScriptService");
  fs.mkdirSync(serviceDir, { recursive: true });
  fs.writeFileSync(path.join(serviceDir, "Main.server.luau"), "print(1)\n");
  fs.writeFileSync(path.join(serviceDir, "New.luau"), "return {}\n");

  const sourcemapPath = path.join(tmp, "game.sourcemap.json");
  const scriptNode = (name: string, className: string, fileName: string) => ({
    name,
    className,
    guid: `${name}-guid`,
    filePaths: [path.join(serviceDir, fileName)],
  });
  fs.writeFileSync(
    sourcemapPath,
    JSON.stringify({
      name: "Game",
      className: "DataModel",
      children: [
        {
          name: "ServerScriptService",
          className: "ServerScriptService",
          guid: "sss-guid",
          children: [
            scriptNode("Main", "Script", "Main.server.luau"),
            scriptNode("Deleted", "ModuleScript", "Deleted.luau"),
          ],
        },
      ],
    }),
  );

  const command = new BuildCommand({
    syncDir: path.join(tmp, "sync"),
    useSourcemapAsSource: true,
    sourcemapPath,
  });
  const { built, sent } = await runWithFakeStudio(command);
  assert.equal(built, true);
  assert.deepEqual(
    sent.map((i) => `${i.path.join("/")}:${i.className}`).sort(),
    [
      "ServerScriptService/Main:Script",
      "ServerScriptService/New:ModuleScript",
      "ServerScriptService:ServerScriptService",
    ],
  );
  const created = sent.find((i) => i.name === "New")!;
  assert.equal(created.parentGuid, "sss-guid");
});

test("build from a sourcemap only needs the sync folder when the sourcemap has scripts", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "azul-build-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sourcemapPath = path.join(tmp, "map.sourcemap.json");
  const buildWith = (child: object) => {
    fs.writeFileSync(
      sourcemapPath,
      JSON.stringify({
        name: "Game",
        className: "DataModel",
        children: [
          { name: "Workspace", className: "Workspace", children: [child] },
        ],
      }),
    );
    return runWithFakeStudio(
      new BuildCommand({
        syncDir: path.join(tmp, "sync"),
        useSourcemapAsSource: true,
        sourcemapPath,
      }),
    );
  };

  const withoutScripts = await buildWith({ name: "Part", className: "Part" });
  assert.equal(withoutScripts.built, true);
  assert.deepEqual(
    withoutScripts.sent.map((instance) => instance.name),
    ["Workspace", "Part"],
  );

  const withScripts = await buildWith({
    name: "Main",
    className: "Script",
    filePaths: [path.join(tmp, "sync", "Workspace", "Main.server.luau")],
  });
  assert.equal(withScripts.built, false);
  assert.deepEqual(withScripts.sent, []);
});
