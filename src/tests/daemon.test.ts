import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SyncDaemon } from "../index.js";
import { config } from "../config.js";
import { FileWatcher } from "../fs/watcher.js";
import { isVersionCompatible } from "../util/versionUtils.js";

function makeTempDir(prefix = "azul-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Walk a generated sourcemap tree by exact DataModel path (from the root). */
function findInSourcemap(root: any, pathSegments: string[]): any {
  let current = root;
  for (const segment of pathSegments) {
    if (!current || !Array.isArray(current.children)) return undefined;
    current = current.children.find((c: any) => c.name === segment);
  }
  return current;
}

function readSourcemap(): any {
  return JSON.parse(fs.readFileSync(config.sourcemapPath, "utf8"));
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Read the sourcemap once the daemon's coalesced write has landed. */
async function readSettledSourcemap(): Promise<any> {
  await wait(250);
  return readSourcemap();
}

test("fullSnapshot writes scripts, generates sourcemap, and removes orphans", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevDeleteOrphansOnConnect = config.deleteOrphansOnConnect;
  let daemon: SyncDaemon | undefined;
  try {
    // Configure daemon to use our temp dir and an ephemeral port
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.deleteOrphansOnConnect = true;

    // Create an orphan file that should be removed on snapshot
    const orphanDir = path.join(tmp, "extra");
    fs.mkdirSync(orphanDir, { recursive: true });
    const orphanPath = path.join(orphanDir, "orphan.luau");
    fs.writeFileSync(orphanPath, "print('i am orphan')", "utf8");
    assert.ok(fs.existsSync(orphanPath), "orphan created");

    daemon = new SyncDaemon();

    const instances = [
      {
        guid: "r1",
        className: "Folder",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
      {
        guid: "m1",
        className: "Folder",
        name: "Modules",
        path: ["ReplicatedStorage", "Modules"],
      },
      {
        guid: "s1",
        className: "ModuleScript",
        name: "Foo",
        path: ["ReplicatedStorage", "Modules", "Foo"],
        source: "print('hello')",
      },
    ];

    // Send full snapshot
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: instances,
    });

    const expectedFile = path.join(
      tmp,
      "ReplicatedStorage",
      "Modules",
      "Foo.luau",
    );
    assert.ok(fs.existsSync(expectedFile), "script file was written");

    assert.ok(fs.existsSync(config.sourcemapPath), "sourcemap was generated");
    const sourcemap = JSON.parse(fs.readFileSync(config.sourcemapPath, "utf8"));
    assert.strictEqual(sourcemap.name, "Game");

    // Orphan file should have been removed
    assert.strictEqual(fs.existsSync(orphanPath), false, "orphan file removed");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.deleteOrphansOnConnect = prevDeleteOrphansOnConnect;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scriptChanged creates file when node missing", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();

    const msg = {
      type: "scriptChanged",
      data: {
        guid: "new1",
        path: ["ReplicatedStorage", "Modules", "Bar"],
        className: "ModuleScript",
        source: "print('bar')",
      },
    } as any;

    (daemon as any).handleStudioMessage(msg);

    const expected = path.join(tmp, "ReplicatedStorage", "Modules", "Bar.luau");
    assert.ok(fs.existsSync(expected), "scriptChanged created file");

    // Resending identical source leaves the file untouched
    const mtimeBefore = fs.statSync(expected).mtimeMs;
    await wait(20);
    (daemon as any).handleStudioMessage(msg);
    assert.equal(fs.statSync(expected).mtimeMs, mtimeBefore);

    // Changed source is still written
    (daemon as any).handleStudioMessage({
      ...msg,
      data: { ...msg.data, source: "print('baz')" },
    });
    assert.equal(fs.readFileSync(expected, "utf8"), "print('baz')");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scriptChanged ignores and keeps a file's CRLF line endings", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    const scriptPath = path.join(tmp, "ReplicatedStorage", "Foo.luau");
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, "local a = 1\r\nreturn a\r\n");
    const mtimeBefore = fs.statSync(scriptPath).mtimeMs;

    daemon = new SyncDaemon();
    const msg = {
      type: "scriptChanged",
      data: {
        guid: "crlf1",
        path: ["ReplicatedStorage", "Foo"],
        className: "ModuleScript",
        source: "local a = 1\nreturn a\n",
      },
    } as any;

    await wait(20);
    (daemon as any).handleStudioMessage(msg);
    assert.equal(
      fs.statSync(scriptPath).mtimeMs,
      mtimeBefore,
      "a file that only differs in line endings is left untouched",
    );

    (daemon as any).handleStudioMessage({
      ...msg,
      data: { ...msg.data, source: "local a = 2\nreturn a\n" },
    });
    assert.equal(
      fs.readFileSync(scriptPath, "utf8"),
      "local a = 2\r\nreturn a\r\n",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("deleted removes files and updates sourcemap", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();

    // Create snapshot with one script
    const instances = [
      {
        guid: "r1",
        className: "Folder",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
      {
        guid: "m1",
        className: "Folder",
        name: "Modules",
        path: ["ReplicatedStorage", "Modules"],
      },
      {
        guid: "sdel",
        className: "ModuleScript",
        name: "ToDelete",
        path: ["ReplicatedStorage", "Modules", "ToDelete"],
        source: "print('bye')",
      },
    ];

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: instances,
    });
    const filePath = path.join(
      tmp,
      "ReplicatedStorage",
      "Modules",
      "ToDelete.luau",
    );
    assert.ok(fs.existsSync(filePath), "initial file exists");
    assert.ok(fs.existsSync(config.sourcemapPath), "sourcemap exists");

    // Send delete
    (daemon as any).handleStudioMessage({
      type: "deleted",
      data: { guid: "sdel" },
    });

    // File should be removed
    assert.strictEqual(fs.existsSync(filePath), false, "file was deleted");

    // Sourcemap should also be pruned for the deleted node/path
    await wait(250);
    const sourcemapRaw = fs.readFileSync(config.sourcemapPath, "utf8");
    const sourcemap = JSON.parse(sourcemapRaw);
    assert.notStrictEqual(sourcemapRaw.includes('"guid": "sdel"'), true);
    assert.notStrictEqual(sourcemapRaw.includes('"name": "ToDelete"'), true);
    const hasDeletedPath = (node: any, pathSegments: string[]): boolean => {
      if (!node || !Array.isArray(node.children)) return false;
      for (const child of node.children) {
        if (child.name === pathSegments[0]) {
          if (pathSegments.length === 1) return true;
          if (hasDeletedPath(child, pathSegments.slice(1))) return true;
        }
        if (hasDeletedPath(child, pathSegments)) return true;
      }
      return false;
    };
    assert.strictEqual(
      hasDeletedPath(sourcemap, ["ReplicatedStorage", "Modules", "ToDelete"]),
      false,
      "deleted path removed from sourcemap",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("filesystem live sync triggers createInstance and deleteInstance IPC messages", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    // Test handleFileAdd for a Server script
    const serverScriptPath = path.join(
      tmp,
      "ReplicatedStorage",
      "Test.server.luau",
    );
    (daemon as any).handleFileAdd(serverScriptPath, "print('server')");

    assert.strictEqual(sentMessages.length, 1);
    assert.deepStrictEqual(sentMessages[0], {
      type: "createInstance",
      className: "Script",
      name: "Test",
      parentPath: ["ReplicatedStorage"],
      source: "print('server')",
      properties: undefined,
    });

    sentMessages.length = 0;

    // Test handleDirAdd
    const dirPath = path.join(tmp, "ReplicatedStorage", "NewFolder");
    (daemon as any).handleDirAdd(dirPath);

    assert.strictEqual(sentMessages.length, 1);
    assert.deepStrictEqual(sentMessages[0], {
      type: "createInstance",
      className: "Folder",
      name: "NewFolder",
      parentPath: ["ReplicatedStorage"],
      source: undefined,
      properties: undefined,
    });

    sentMessages.length = 0;

    // Test handleFileDelete for an unmapped file
    (daemon as any).handleFileDelete(serverScriptPath);

    assert.strictEqual(sentMessages.length, 1);
    assert.deepStrictEqual(sentMessages[0], {
      type: "deleteInstance",
      guid: undefined,
      path: ["ReplicatedStorage", "Test"],
    });

    sentMessages.length = 0;

    // Test handleDirDelete: the folder is resolved through the tree once Studio has echoed it
    (daemon as any).handleDirDelete(dirPath);
    assert.strictEqual(sentMessages.length, 0, "never deletes by path");

    (daemon as any).tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gNewFolder",
        className: "Folder",
        name: "NewFolder",
        path: ["ReplicatedStorage", "NewFolder"],
        parentGuid: "rs",
      },
    ]);
    await wait((daemon as any).moveWindowMs + 50);

    assert.deepStrictEqual(sentMessages, [
      { type: "deleteInstance", guid: "gNewFolder", path: undefined },
    ]);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("renaming a folder on disk moves the instance and preserves non-script descendants", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();

    // Studio has: ReplicatedStorage > Parent(Folder) > { Thing(Part), S(Script) }
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gP",
        className: "Folder",
        name: "Parent",
        path: ["ReplicatedStorage", "Parent"],
        parentGuid: "rs",
      },
      {
        guid: "gPart",
        className: "Part",
        name: "Thing",
        path: ["ReplicatedStorage", "Parent", "Thing"],
        parentGuid: "gP",
      },
      {
        guid: "gS",
        className: "Script",
        name: "S",
        path: ["ReplicatedStorage", "Parent", "S"],
        parentGuid: "gP",
        source: "print(1)",
      },
    ]);

    // Write scripts to disk (creates Parent/ and maps the script), then record
    // folder inodes as the daemon does after a snapshot.
    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    // Real rename preserves the directory inode.
    const parentDir = path.join(tmp, "ReplicatedStorage", "Parent");
    const renamedDir = path.join(tmp, "ReplicatedStorage", "Renamed");
    const oldScript = path.join(parentDir, "S.server.luau");
    fs.renameSync(parentDir, renamedDir);

    // Real ordering: the script's unlink (carrying its OLD path) is processed
    // first and tears the script node out of the tree, then the folder's
    // unlinkDir, then the folder's addDir. This desync is what broke content
    // matching; inode matching is immune to it.
    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleDirDelete(parentDir);
    (daemon as any).handleDirAdd(renamedDir);

    const moves = sentMessages.filter((m) => m.type === "moveInstance");
    assert.deepStrictEqual(moves, [
      {
        type: "moveInstance",
        guid: "gP",
        parentPath: ["ReplicatedStorage"],
        name: "Renamed",
        className: undefined,
        source: undefined,
        properties: undefined,
      },
    ]);

    // The folder itself is never deleted (that would destroy the Part in Studio).
    const folderDeletes = sentMessages.filter(
      (m) => m.type === "deleteInstance" && m.guid === "gP",
    );
    assert.strictEqual(folderDeletes.length, 0, "folder is moved, not deleted");

    // The non-script Part survives and rode along to the new path.
    const part = tree.getNode("gPart");
    assert.ok(part, "Part node still exists");
    assert.deepStrictEqual(part.path, [
      "ReplicatedStorage",
      "Renamed",
      "Thing",
    ]);

    // The descendant script's own mapping is fixed proactively — not left
    // stale until a later round-trip self-heals it.
    const scriptMapping = (daemon as any).fileWriter.getMapping("gS");
    const newScriptPath = path.join(renamedDir, "S.server.luau");
    assert.strictEqual(
      path.resolve(scriptMapping.filePath),
      path.resolve(newScriptPath),
      "descendant script mapping points at its new path immediately",
    );

    // The physical file the folder rename already relocated is now recognized
    // as already-mapped when its own "add" event eventually arrives — not
    // treated as an unrelated new file.
    sentMessages.length = 0;
    (daemon as any).handleFileAdd(
      newScriptPath,
      fs.readFileSync(newScriptPath, "utf8"),
    );
    assert.strictEqual(
      sentMessages.filter((m) => m.type === "createInstance").length,
      0,
      "descendant script's add event does not spawn a spurious createInstance",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("moving a script file on disk moves the instance and preserves non-script descendants", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();

    // ReplicatedStorage > Module(ModuleScript) > Thing(Part, non-script descendant).
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "ws",
        className: "Workspace",
        name: "Workspace",
        path: ["Workspace"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "Module",
        path: ["ReplicatedStorage", "Module"],
        parentGuid: "rs",
        source: "return {}",
      },
      {
        guid: "gPart",
        className: "Part",
        name: "Thing",
        path: ["ReplicatedStorage", "Module", "Thing"],
        parentGuid: "gM",
      },
    ]);

    // Write the script to disk (creates ReplicatedStorage/Module.luau and maps
    // it), then record inodes as the daemon does after a snapshot.
    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    // Real move preserves the file's inode (mirrors the reported bug: moving
    // Module.luau from ReplicatedStorage to Workspace).
    const oldScript = path.join(tmp, "ReplicatedStorage", "Module.luau");
    const newScript = path.join(tmp, "Workspace", "Module.luau");
    fs.mkdirSync(path.dirname(newScript), { recursive: true });
    fs.renameSync(oldScript, newScript);

    // Real chokidar ordering: unlink (old path) fires before add (new path).
    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(
      newScript,
      fs.readFileSync(newScript, "utf8"),
    );

    const moves = sentMessages.filter((m) => m.type === "moveInstance");
    assert.deepStrictEqual(moves, [
      {
        type: "moveInstance",
        guid: "gM",
        parentPath: ["Workspace"],
        name: "Module",
        className: undefined,
        source: undefined,
        properties: undefined,
      },
    ]);

    // The script itself is never deleted (that would destroy the Part in Studio).
    const scriptDeletes = sentMessages.filter(
      (m) => m.type === "deleteInstance" && m.guid === "gM",
    );
    assert.strictEqual(scriptDeletes.length, 0, "script is moved, not deleted");

    // The non-script Part survives and rode along to the new path.
    const part = tree.getNode("gPart");
    assert.ok(part, "Part node still exists");
    assert.deepStrictEqual(part.path, ["Workspace", "Module", "Thing"]);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a script edited in the same poll window as its move sends the new source with the move", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();

    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "OldName",
        path: ["ReplicatedStorage", "OldName"],
        parentGuid: "rs",
        source: "return 'old'",
      },
    ]);
    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    const oldScript = path.join(tmp, "ReplicatedStorage", "OldName.luau");
    const newScript = path.join(tmp, "ReplicatedStorage", "NewName.luau");
    const editedSource = "return 'new'";
    fs.renameSync(oldScript, newScript);
    fs.writeFileSync(newScript, editedSource);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(
      newScript,
      fs.readFileSync(newScript, "utf8"),
    );

    const moves = sentMessages.filter((m) => m.type === "moveInstance");
    assert.strictEqual(moves.length, 1);
    assert.strictEqual(moves[0].guid, "gM");
    assert.strictEqual(moves[0].name, "NewName");
    assert.strictEqual(moves[0].source, editedSource);
    assert.strictEqual(tree.getNode("gM").source, editedSource);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/**
 * Renames `Old.luau` + `Old/Child.luau` to `New` on disk as two separate renames,
 * feeds the daemon the given events, and returns what it sent to Studio.
 */
async function renameScriptAndFolderSeparately(
  feedEvents: (daemon: any, paths: Record<string, string>) => void,
) {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gScript",
        className: "ModuleScript",
        name: "Old",
        path: ["ReplicatedStorage", "Old"],
        parentGuid: "rs",
        source: "return 'parent'",
      },
      {
        guid: "gChild",
        className: "ModuleScript",
        name: "Child",
        path: ["ReplicatedStorage", "Old", "Child"],
        parentGuid: "gScript",
        source: "return 'child'",
      },
    ]);
    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    const storage = path.join(tmp, "ReplicatedStorage");
    const paths = {
      oldScript: path.join(storage, "Old.luau"),
      newScript: path.join(storage, "New.luau"),
      oldFolder: path.join(storage, "Old"),
      newFolder: path.join(storage, "New"),
      oldChild: path.join(storage, "Old", "Child.luau"),
      newChild: path.join(storage, "New", "Child.luau"),
    };
    fs.renameSync(paths.oldScript, paths.newScript);
    fs.renameSync(paths.oldFolder, paths.newFolder);

    feedEvents(daemon, paths);
    await wait((daemon as any).moveWindowMs + 50);

    return {
      sentMessages,
      childFile: (daemon as any).fileWriter.getMapping("gChild")?.filePath,
      newChildPath: paths.newChild,
    };
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function assertOnlyTheScriptMoved(result: {
  sentMessages: any[];
  childFile: string | undefined;
  newChildPath: string;
}) {
  const types = result.sentMessages.map((m) => m.type);
  assert.ok(!types.includes("deleteInstance"), `no deletes: ${types}`);
  assert.ok(!types.includes("createInstance"), `no creates: ${types}`);
  const moves = result.sentMessages.filter((m) => m.type === "moveInstance");
  assert.deepStrictEqual(
    moves.map((m) => [m.guid, m.name]),
    [["gScript", "New"]],
  );
  assert.strictEqual(result.childFile, result.newChildPath);
}

test("renaming a script and its folder separately keeps the script when the script's events come first", async () => {
  const result = await renameScriptAndFolderSeparately((daemon, paths) => {
    daemon.handleFileDelete(paths.oldScript);
    daemon.handleDirDelete(paths.oldFolder);
    daemon.handleFileAdd(
      paths.newScript,
      fs.readFileSync(paths.newScript, "utf8"),
    );
    daemon.handleDirAdd(paths.newFolder);
  });
  assertOnlyTheScriptMoved(result);
});

test("renaming a script and its folder separately keeps the script when the folder's events come first", async () => {
  const result = await renameScriptAndFolderSeparately((daemon, paths) => {
    daemon.handleDirDelete(paths.oldFolder);
    daemon.handleFileDelete(paths.oldChild);
    daemon.handleDirAdd(paths.newFolder);
    daemon.handleFileAdd(
      paths.newChild,
      fs.readFileSync(paths.newChild, "utf8"),
    );
    // The script's own unlink and add are suppressed by the watcher once its move is applied
    assert.ok(
      daemon.fileWatcher.suppressedEvents.get(paths.oldScript)?.has("unlink"),
    );
    daemon.handleFileAdd(
      paths.newScript,
      fs.readFileSync(paths.newScript, "utf8"),
    );
  });
  assertOnlyTheScriptMoved(result);
});

test("restarting the file watcher keeps the new watcher", async () => {
  const tmp = makeTempDir();
  const watcher = new FileWatcher();

  try {
    watcher.watch(tmp);
    watcher.watch(tmp);
    await wait(100);
    assert.notStrictEqual((watcher as any).watcher, null);

    await watcher.stop();
    assert.strictEqual((watcher as any).watcher, null);
  } finally {
    await watcher.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("renaming a script's suffix propagates the class change (ModuleScript -> Script)", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
      { guid: "gM", className: "ModuleScript", name: "Foo", path: ["ReplicatedStorage", "Foo"], parentGuid: "rs", source: "return {}" },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    // Foo.luau -> Foo.server.luau: same name and directory, only the suffix
    // (and therefore the implied class) changes.
    const oldScript = path.join(tmp, "ReplicatedStorage", "Foo.luau");
    const newScript = path.join(tmp, "ReplicatedStorage", "Foo.server.luau");
    fs.renameSync(oldScript, newScript);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(newScript, fs.readFileSync(newScript, "utf8"));

    const moves = sentMessages.filter((m) => m.type === "moveInstance");
    assert.strictEqual(moves.length, 1);
    assert.strictEqual(moves[0].className, "Script", "class change is sent to Studio");

    const node = tree.getNode("gM");
    assert.strictEqual(node.className, "Script", "daemon tree reflects the new class");

    // FileWriter's mapping matches the actual renamed file, not the old path.
    const mapping = (daemon as any).fileWriter.getMapping("gM");
    assert.strictEqual(
      path.resolve(mapping.filePath),
      path.resolve(newScript),
      "file mapping points at the renamed file",
    );

    // The dangling buffered-delete timer must not fire and destroy the
    // instance after the fact.
    await wait(650);
    const deletes = sentMessages.filter(
      (m) => m.type === "deleteInstance" && m.guid === "gM",
    );
    assert.strictEqual(deletes.length, 0, "no delayed delete for the renamed instance");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Plugin RunContext scripts sync as .plugin.luau and renames toggle RunContext", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
      { guid: "gP", className: "Script", name: "Foo", path: ["ReplicatedStorage", "Foo"], parentGuid: "rs", source: "print(1)", runContext: "Plugin" },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const pluginScript = path.join(tmp, "ReplicatedStorage", "Foo.plugin.luau");
    assert.ok(fs.existsSync(pluginScript), "Plugin RunContext script is written as .plugin.luau");

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    const serverScript = path.join(tmp, "ReplicatedStorage", "Foo.server.luau");
    fs.renameSync(pluginScript, serverScript);

    (daemon as any).handleFileDelete(pluginScript);
    (daemon as any).handleFileAdd(serverScript, fs.readFileSync(serverScript, "utf8"));

    const moves = sentMessages.filter((m) => m.type === "moveInstance");
    assert.strictEqual(moves.length, 1);
    assert.strictEqual(moves[0].className, undefined, "class is unchanged");
    assert.deepStrictEqual(
      moves[0].properties,
      { RunContext: { Enum: "Legacy" } },
      "dropping .plugin resets RunContext",
    );
    assert.strictEqual(tree.getNode("gP").runContext, undefined);

    await wait(650);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("renaming a script's suffix propagates the class change (Script -> ModuleScript)", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
      { guid: "gS", className: "Script", name: "Foo", path: ["ReplicatedStorage", "Foo"], parentGuid: "rs", source: "print(1)" },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    // Foo.server.luau -> Foo.luau: dropping the suffix implies ModuleScript.
    const oldScript = path.join(tmp, "ReplicatedStorage", "Foo.server.luau");
    const newScript = path.join(tmp, "ReplicatedStorage", "Foo.luau");
    fs.renameSync(oldScript, newScript);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(newScript, fs.readFileSync(newScript, "utf8"));

    const moves = sentMessages.filter((m) => m.type === "moveInstance");
    assert.strictEqual(moves.length, 1);
    assert.strictEqual(moves[0].className, "ModuleScript", "class change is sent to Studio");

    const node = tree.getNode("gS");
    assert.strictEqual(node.className, "ModuleScript", "daemon tree reflects the new class");

    await wait(650);
    const deletes = sentMessages.filter(
      (m) => m.type === "deleteInstance" && m.guid === "gS",
    );
    assert.strictEqual(deletes.length, 0, "no delayed delete for the renamed instance");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("moving a script file relocates its nested-scripts children folder alongside it", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();

    // ReplicatedStorage > Module(ModuleScript) > Script1(Script, nested script descendant).
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "ws",
        className: "Workspace",
        name: "Workspace",
        path: ["Workspace"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "Module",
        path: ["ReplicatedStorage", "Module"],
        parentGuid: "rs",
        source: "return {}",
      },
      {
        guid: "gS1",
        className: "Script",
        name: "Script1",
        path: ["ReplicatedStorage", "Module", "Script1"],
        parentGuid: "gM",
        source: "print(1)",
      },
    ]);

    // Write the tree to disk: creates ReplicatedStorage/Module.luau AND the
    // nested-scripts container ReplicatedStorage/Module/Script1.server.luau.
    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const oldFolder = path.join(tmp, "ReplicatedStorage", "Module");
    const oldNestedScript = path.join(oldFolder, "Script1.server.luau");
    assert.ok(
      fs.existsSync(oldNestedScript),
      "sanity: nested script written under Module/",
    );

    (daemon as any).ipc.send = () => true;

    // Only the script FILE is moved (mirrors the reported bug exactly): the
    // OS operation doesn't know to also move the sibling Module/ folder.
    const oldScript = path.join(tmp, "ReplicatedStorage", "Module.luau");
    const newScript = path.join(tmp, "Workspace", "Module.luau");
    fs.mkdirSync(path.dirname(newScript), { recursive: true });
    fs.renameSync(oldScript, newScript);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(
      newScript,
      fs.readFileSync(newScript, "utf8"),
    );

    const newFolder = path.join(tmp, "Workspace", "Module");
    const newNestedScript = path.join(newFolder, "Script1.server.luau");

    assert.ok(
      !fs.existsSync(oldFolder),
      "old children folder no longer exists",
    );
    assert.ok(
      fs.existsSync(newNestedScript),
      "children folder relocated alongside the script",
    );

    // FileWriter's mapping for the nested script is updated, not left stale.
    const mapping = (daemon as any).fileWriter.getMapping("gS1");
    assert.strictEqual(
      path.resolve(mapping.filePath),
      path.resolve(newNestedScript),
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("moving a folder to a different parent updates the tree's parent/child linkage, not just its path", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();

    // ReplicatedStorage > Foo(Folder) > Thing(Part); ServerStorage is the move destination.
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "ss",
        className: "ServerStorage",
        name: "ServerStorage",
        path: ["ServerStorage"],
        parentGuid: "root",
      },
      {
        guid: "gF",
        className: "Folder",
        name: "Foo",
        path: ["ReplicatedStorage", "Foo"],
        parentGuid: "rs",
      },
      {
        guid: "gPart",
        className: "Part",
        name: "Thing",
        path: ["ReplicatedStorage", "Foo", "Thing"],
        parentGuid: "gF",
      },
    ]);

    (daemon as any).ipc.send = () => true;

    // Move Foo from ReplicatedStorage to ServerStorage.
    (daemon as any).performInstanceMove(
      "gF",
      ["ReplicatedStorage", "Foo"],
      ["ServerStorage", "Foo"],
    );

    const rs = tree.getNode("rs");
    const ss = tree.getNode("ss");
    const folder = tree.getNode("gF");

    assert.deepStrictEqual(
      folder.path,
      ["ServerStorage", "Foo"],
      "path updated",
    );
    assert.strictEqual(
      folder.parent?.guid,
      "ss",
      "parent link points at the new parent",
    );
    assert.ok(
      !rs.children.has("gF"),
      "old parent no longer lists the folder as a child",
    );
    assert.ok(ss.children.has("gF"), "new parent lists the folder as a child");

    // A later delete of the OLD parent must not cascade into the moved subtree.
    tree.deleteInstance("rs");
    assert.ok(
      tree.getNode("gF"),
      "moved folder survives deletion of its old parent",
    );
    assert.ok(tree.getNode("gPart"), "moved folder's descendant survives too");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("moving a script to become nested under another script resolves the correct parent", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();

    // ReplicatedStorage > { Module(ModuleScript) > Sub(Script), Other(ModuleScript) }.
    // destinationParent must resolve Other even though it's a script, not a folder.
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
      { guid: "gM", className: "ModuleScript", name: "Module", path: ["ReplicatedStorage", "Module"], parentGuid: "rs", source: "return {}" },
      { guid: "gSub", className: "Script", name: "Sub", path: ["ReplicatedStorage", "Module", "Sub"], parentGuid: "gM", source: "print(1)" },
      { guid: "gOther", className: "ModuleScript", name: "Other", path: ["ReplicatedStorage", "Other"], parentGuid: "rs", source: "return {}" },
    ]);

    (daemon as any).ipc.send = () => true;

    // Move Sub from under Module to under Other (a script, not a folder).
    (daemon as any).performInstanceMove(
      "gSub",
      ["ReplicatedStorage", "Module", "Sub"],
      ["ReplicatedStorage", "Other", "Sub"],
    );

    const module_ = tree.getNode("gM");
    const other = tree.getNode("gOther");
    const sub = tree.getNode("gSub");

    assert.deepStrictEqual(sub.path, ["ReplicatedStorage", "Other", "Sub"]);
    assert.strictEqual(
      sub.parent?.guid,
      "gOther",
      "parent link points at the script-class destination parent",
    );
    assert.ok(
      !module_.children.has("gSub"),
      "old script parent no longer lists Sub as a child",
    );
    assert.ok(
      other.children.has("gSub"),
      "new script parent lists Sub as a child",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("empty folder instances are preserved by cleanupDirectories", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();

    // Create an empty folder on disk
    const emptyFolderPath = path.join(tmp, "ReplicatedStorage", "MyFolder");
    fs.mkdirSync(emptyFolderPath, { recursive: true });

    // Snapshot contains an empty Folder instance at ReplicatedStorage/MyFolder
    const instances = [
      {
        guid: "r1",
        className: "Folder",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
      {
        guid: "f1",
        className: "Folder",
        name: "MyFolder",
        path: ["ReplicatedStorage", "MyFolder"],
      },
    ];

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: instances,
    });

    // Verify the empty directory was NOT cleaned up
    assert.ok(
      fs.existsSync(emptyFolderPath),
      "empty Folder instance directory was preserved",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- Sourcemap staleness after external (filesystem) actions ---

test("sourcemap has no stale entries after a folder is renamed on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    // ReplicatedStorage > Parent(Folder) > S(Script)
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gP",
        className: "Folder",
        name: "Parent",
        path: ["ReplicatedStorage", "Parent"],
        parentGuid: "rs",
      },
      {
        guid: "gS",
        className: "Script",
        name: "S",
        path: ["ReplicatedStorage", "Parent", "S"],
        parentGuid: "gP",
        source: "print(1)",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    const before = readSourcemap();
    assert.ok(
      findInSourcemap(before, ["ReplicatedStorage", "Parent"]),
      "sanity: initial sourcemap has the folder at its original path",
    );

    // Real rename preserves the directory inode.
    const parentDir = path.join(tmp, "ReplicatedStorage", "Parent");
    const renamedDir = path.join(tmp, "ReplicatedStorage", "Renamed");
    const oldScript = path.join(parentDir, "S.server.luau");
    fs.renameSync(parentDir, renamedDir);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleDirDelete(parentDir);
    (daemon as any).handleDirAdd(renamedDir);

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Parent"]),
      undefined,
      "no stale entry left at the old folder path",
    );

    const folderNode = findInSourcemap(after, ["ReplicatedStorage", "Renamed"]);
    assert.ok(folderNode, "folder entry exists at the new path");
    assert.strictEqual(folderNode.guid, "gP");

    const scriptNode = findInSourcemap(after, [
      "ReplicatedStorage",
      "Renamed",
      "S",
    ]);
    assert.ok(scriptNode, "descendant script entry exists at the new path");
    const newScriptPath = path.join(renamedDir, "S.server.luau");
    assert.strictEqual(
      path.resolve(process.cwd(), scriptNode.filePaths[0]),
      path.resolve(newScriptPath),
      "descendant script's filePaths point at its new location, not the old one",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sourcemap has no stale entries after a folder is moved to a different parent on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    // ReplicatedStorage > Foo(Folder) > S(Script); ServerStorage is the destination.
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "ss",
        className: "ServerStorage",
        name: "ServerStorage",
        path: ["ServerStorage"],
        parentGuid: "root",
      },
      {
        guid: "gF",
        className: "Folder",
        name: "Foo",
        path: ["ReplicatedStorage", "Foo"],
        parentGuid: "rs",
      },
      {
        guid: "gS",
        className: "Script",
        name: "S",
        path: ["ReplicatedStorage", "Foo", "S"],
        parentGuid: "gF",
        source: "print(1)",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    assert.ok(
      findInSourcemap(readSourcemap(), ["ReplicatedStorage", "Foo"]),
      "sanity: initial sourcemap has the folder under ReplicatedStorage",
    );

    const oldDir = path.join(tmp, "ReplicatedStorage", "Foo");
    const newDir = path.join(tmp, "ServerStorage", "Foo");
    const oldScript = path.join(oldDir, "S.server.luau");
    fs.mkdirSync(path.dirname(newDir), { recursive: true });
    fs.renameSync(oldDir, newDir);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleDirDelete(oldDir);
    (daemon as any).handleDirAdd(newDir);

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Foo"]),
      undefined,
      "no stale entry left under the old parent",
    );

    const folderNode = findInSourcemap(after, ["ServerStorage", "Foo"]);
    assert.ok(folderNode, "folder entry exists under the new parent");
    assert.strictEqual(folderNode.guid, "gF");

    const scriptNode = findInSourcemap(after, ["ServerStorage", "Foo", "S"]);
    assert.ok(
      scriptNode,
      "descendant script entry exists under the new parent",
    );
    const newScriptPath = path.join(newDir, "S.server.luau");
    assert.strictEqual(
      path.resolve(process.cwd(), scriptNode.filePaths[0]),
      path.resolve(newScriptPath),
      "descendant script's filePaths point at its new location",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sourcemap prunes the entry when a folder is deleted on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gP",
        className: "Folder",
        name: "Parent",
        path: ["ReplicatedStorage", "Parent"],
        parentGuid: "rs",
      },
      {
        guid: "gS",
        className: "Script",
        name: "S",
        path: ["ReplicatedStorage", "Parent", "S"],
        parentGuid: "gP",
        source: "print(1)",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    assert.ok(
      findInSourcemap(readSourcemap(), ["ReplicatedStorage", "Parent"]),
      "sanity: initial sourcemap has the folder",
    );

    const parentDir = path.join(tmp, "ReplicatedStorage", "Parent");
    const script = path.join(parentDir, "S.server.luau");
    fs.rmSync(parentDir, { recursive: true, force: true });

    // Real ordering: the descendant script's unlink fires before the folder's.
    (daemon as any).handleFileDelete(script);
    (daemon as any).handleDirDelete(parentDir);

    // No matching add arrives — let the buffered deletes flush for real.
    await wait(650);

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Parent"]),
      undefined,
      "folder entry pruned",
    );
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Parent", "S"]),
      undefined,
      "descendant script entry pruned too",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sourcemap has no stale entry after a script is renamed on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "Module",
        path: ["ReplicatedStorage", "Module"],
        parentGuid: "rs",
        source: "return {}",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    assert.ok(
      findInSourcemap(readSourcemap(), ["ReplicatedStorage", "Module"]),
      "sanity: initial sourcemap has the script",
    );

    const oldScript = path.join(tmp, "ReplicatedStorage", "Module.luau");
    const newScript = path.join(tmp, "ReplicatedStorage", "IGotRenamed.luau");
    fs.renameSync(oldScript, newScript);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(
      newScript,
      fs.readFileSync(newScript, "utf8"),
    );

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Module"]),
      undefined,
      "no stale entry left at the old name",
    );

    const node = findInSourcemap(after, ["ReplicatedStorage", "IGotRenamed"]);
    assert.ok(node, "entry exists at the new name");
    assert.strictEqual(node.guid, "gM");
    assert.strictEqual(
      path.resolve(process.cwd(), node.filePaths[0]),
      path.resolve(newScript),
      "filePaths point at the renamed file",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sourcemap has no stale entries after a script (with a nested descendant) is moved on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    // ReplicatedStorage > Module(ModuleScript) > Script1(Script, nested).
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "ws",
        className: "Workspace",
        name: "Workspace",
        path: ["Workspace"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "Module",
        path: ["ReplicatedStorage", "Module"],
        parentGuid: "rs",
        source: "return {}",
      },
      {
        guid: "gS1",
        className: "Script",
        name: "Script1",
        path: ["ReplicatedStorage", "Module", "Script1"],
        parentGuid: "gM",
        source: "print(1)",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    const before = readSourcemap();
    assert.ok(findInSourcemap(before, ["ReplicatedStorage", "Module"]));
    assert.ok(
      findInSourcemap(before, ["ReplicatedStorage", "Module", "Script1"]),
    );

    // Only the script FILE is moved (the sibling children folder is not
    // touched by the OS operation itself — Azul has to relocate it).
    const oldScript = path.join(tmp, "ReplicatedStorage", "Module.luau");
    const newScript = path.join(tmp, "Workspace", "Module.luau");
    fs.mkdirSync(path.dirname(newScript), { recursive: true });
    fs.renameSync(oldScript, newScript);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(
      newScript,
      fs.readFileSync(newScript, "utf8"),
    );

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Module"]),
      undefined,
      "no stale entry left at the old location",
    );

    const moduleNode = findInSourcemap(after, ["Workspace", "Module"]);
    assert.ok(moduleNode, "script entry exists at the new location");
    assert.strictEqual(moduleNode.guid, "gM");
    assert.strictEqual(
      path.resolve(process.cwd(), moduleNode.filePaths[0]),
      path.resolve(newScript),
    );

    const nestedNode = findInSourcemap(after, [
      "Workspace",
      "Module",
      "Script1",
    ]);
    assert.ok(
      nestedNode,
      "nested descendant entry exists under the new location",
    );
    assert.strictEqual(nestedNode.guid, "gS1");
    const newNestedPath = path.join(
      tmp,
      "Workspace",
      "Module",
      "Script1.server.luau",
    );
    assert.strictEqual(
      path.resolve(process.cwd(), nestedNode.filePaths[0]),
      path.resolve(newNestedPath),
      "nested descendant's filePaths point at its relocated file, not the old one",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sourcemap prunes the entry when a script is deleted on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "Module",
        path: ["ReplicatedStorage", "Module"],
        parentGuid: "rs",
        source: "return {}",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    assert.ok(
      findInSourcemap(readSourcemap(), ["ReplicatedStorage", "Module"]),
      "sanity: initial sourcemap has the script",
    );

    const scriptPath = path.join(tmp, "ReplicatedStorage", "Module.luau");
    fs.rmSync(scriptPath);
    (daemon as any).handleFileDelete(scriptPath);

    // No matching add arrives — let the buffered delete flush for real.
    await wait(650);

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Module"]),
      undefined,
      "script entry pruned",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("live sync stamps _azul.placeId on the sourcemap and clears it for unsaved places", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();
    (daemon as any).ipc.send = () => true;

    const snapshot = [
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
    ];

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: snapshot,
      placeId: 123456789,
    });

    assert.strictEqual(readSourcemap()._azul?.placeId, 123456789);

    // A later snapshot from an unsaved place (PlaceId 0) drops it, so
    // 'azul open-studio' errors instead of opening the previous place
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: snapshot,
      placeId: 0,
    });

    assert.strictEqual(readSourcemap()._azul?.placeId, undefined);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("live sync refuses another place before touching files, unless allowed", async () => {
  const tmp = makeTempDir();
  const previousConfig = { ...config };
  const syncDir = path.join(tmp, "sync");
  const scriptPath = path.join(syncDir, "ReplicatedStorage", "Mine.luau");
  const daemons: SyncDaemon[] = [];

  const makeSnapshot = (placeId: number, scriptName: string) => ({
    type: "fullSnapshot",
    placeId,
    data: [
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: scriptName,
        className: "ModuleScript",
        name: scriptName,
        path: ["ReplicatedStorage", scriptName],
        parentGuid: "rs",
        source: "return 1",
      },
    ],
  });
  const startDaemon = (options = {}) => {
    const daemon = new SyncDaemon(options);
    const rejections: string[] = [];
    (daemon as any).ipc.send = () => true;
    (daemon as any).ipc.rejectClient = (reason: string) =>
      rejections.push(reason);
    daemons.push(daemon);
    const connect = (placeId: number, scriptName: string) =>
      (daemon as any).handleStudioMessage(makeSnapshot(placeId, scriptName));
    return { connect, rejections };
  };

  try {
    config.syncDir = syncDir;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.deleteOrphansOnConnect = true;

    const first = startDaemon();
    first.connect(111, "Mine");
    first.connect(111, "Mine");
    assert.deepEqual(first.rejections, []);

    const second = startDaemon();
    second.connect(222, "Other");
    second.connect(0, "Other");
    assert.equal(second.rejections.length, 2);
    assert.match(second.rejections[0], /place 111, but place 222/);
    assert.ok(fs.existsSync(scriptPath));
    assert.equal(readSourcemap()._azul.placeId, 111);

    // The sourcemap describes another sync directory, so nothing here belongs to place 111
    config.syncDir = path.join(tmp, "other");
    const otherDir = startDaemon();
    otherDir.connect(333, "Other");
    assert.deepEqual(otherDir.rejections, []);

    config.syncDir = syncDir;
    startDaemon().connect(111, "Mine");
    const allowed = startDaemon({ allowPlaceChange: true });
    allowed.connect(222, "Other");
    assert.deepEqual(allowed.rejections, []);
    assert.ok(!fs.existsSync(scriptPath));
    assert.equal(readSourcemap()._azul.placeId, 222);
  } finally {
    for (const daemon of daemons) await daemon.stop();
    Object.assign(config, previousConfig);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a burst of Studio changes produces one sourcemap write and one directory cleanup, and identical regens skip the write", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();
    (daemon as any).ipc.send = () => true;

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [
        {
          guid: "rs",
          className: "ReplicatedStorage",
          name: "ReplicatedStorage",
          path: ["ReplicatedStorage"],
          parentGuid: "root",
        },
      ],
    });

    const generator = (daemon as any).sourcemapGenerator;
    let writes = 0;
    const originalWrite = generator.write.bind(generator);
    generator.write = (...args: any[]) => {
      writes++;
      return originalWrite(...args);
    };

    let cleanups = 0;
    const fileWriter = (daemon as any).fileWriter;
    const originalCleanup = fileWriter.cleanupEmptyDirectories.bind(fileWriter);
    fileWriter.cleanupEmptyDirectories = (...args: any[]) => {
      cleanups++;
      return originalCleanup(...args);
    };

    const messages = Array.from({ length: 50 }, (_, i) => ({
      type: "instanceUpdated",
      data: {
        guid: `f${i}`,
        className: "Folder",
        name: `F${i}`,
        path: ["ReplicatedStorage", `F${i}`],
        parentGuid: "rs",
      },
    }));
    (daemon as any).handleStudioMessage({ type: "batch", messages });

    const after = await readSettledSourcemap();
    assert.equal(writes, 1, "50 updates coalesce into one write");
    assert.equal(cleanups, 1, "50 updates share one directory walk");
    assert.ok(findInSourcemap(after, ["ReplicatedStorage", "F49"]));

    // Regenerating an unchanged tree leaves the file untouched
    const mtimeBefore = fs.statSync(config.sourcemapPath).mtimeMs;
    await wait(20);
    (daemon as any).regenerateSourcemap();
    assert.equal(fs.statSync(config.sourcemapPath).mtimeMs, mtimeBefore);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("same-name siblings stay separate in the sourcemap through duplicate, rename, and delete", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  const guidsAt = (sourcemap: any, name: string): string[] =>
    findInSourcemap(sourcemap, ["ReplicatedStorage"])
      .children.filter((c: any) => c.name === name)
      .map((c: any) => c.guid)
      .sort();

  const script = (guid: string, name: string) => ({
    guid,
    className: "ModuleScript",
    name,
    path: ["ReplicatedStorage", name],
    parentGuid: "rs",
    source: `return "${guid}"`,
  });

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();
    (daemon as any).ipc.send = () => true;

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [
        {
          guid: "rs",
          className: "ReplicatedStorage",
          name: "ReplicatedStorage",
          path: ["ReplicatedStorage"],
          parentGuid: "root",
        },
        script("a", "Mod"),
      ],
    });

    // Duplicating in Studio: new guid, identical name/class/path
    (daemon as any).handleStudioMessage({
      type: "instanceUpdated",
      data: script("b", "Mod"),
    });
    assert.deepEqual(guidsAt(await readSettledSourcemap(), "Mod"), ["a", "b"]);

    // Editing one copy doesn't merge or drop the other
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: script("a", "Mod"),
    });
    assert.deepEqual(guidsAt(await readSettledSourcemap(), "Mod"), ["a", "b"]);

    // Renaming one leaves the other in place
    (daemon as any).handleStudioMessage({
      type: "instanceUpdated",
      data: script("b", "Other"),
    });
    let after = await readSettledSourcemap();
    assert.deepEqual(guidsAt(after, "Mod"), ["a"]);
    assert.deepEqual(guidsAt(after, "Other"), ["b"]);

    // Deleting one of two same-name siblings keeps the survivor
    (daemon as any).handleStudioMessage({
      type: "instanceUpdated",
      data: script("c", "Mod"),
    });
    (daemon as any).handleStudioMessage({
      type: "deleted",
      data: { guid: "a" },
    });
    after = await readSettledSourcemap();
    assert.deepEqual(guidsAt(after, "Mod"), ["c"]);
    assert.deepEqual(guidsAt(after, "Other"), ["b"]);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("isVersionCompatible only cares about major.minor", () => {
  assert.equal(isVersionCompatible("2.0.0", "2.0.3"), true);
  assert.equal(isVersionCompatible("2.0.0", "2.1.0"), false);
  assert.equal(isVersionCompatible("2.0.0", "3.0.0"), false);
});
