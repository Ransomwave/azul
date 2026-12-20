import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BuildCommand } from "../build.js";
import { config } from "../config.js";

config.port = 0;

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
