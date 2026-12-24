import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PushCommand } from "../push.js";
import type { InstanceData, PushSnapshotMapping } from "../ipc/messages.js";
import { config } from "../config.js";
import {
  findChildPackageDirs,
  loadPackageFile,
  writePackageFile,
} from "../packageFile.js";
import { findNodeForFilepath } from "../sourcemap/propertyLoader.js";
import { reconcileWithFilesystem } from "../sourcemap/reconcileFilesystem.js";

config.rewriteSelfRequires = true;
// Use ephemeral IPC port to avoid collisions
config.port = 0;

/**
 * The push helpers under test are internal; the command's WebSocket server is
 * irrelevant here, so one instance is shared and closed at the end.
 */
const push = new PushCommand({}) as unknown as {
  resolveScriptPair(
    sourcePath: string,
    isDirectory: boolean,
  ): {
    scriptFile: string | null;
    childDir: string | null;
    instanceName: string;
  };
  buildPushInstancesFromFilesystem(
    scriptFile: string | null,
    childDir: string | null,
    containerPath: string[],
  ): Promise<InstanceData[] | null>;
  buildPushInstancesFromSourcemap(
    probePath: string,
    containerPath: string[],
    sourcemapPath: string,
    scriptFile: string | null,
    baseDir?: string,
  ): InstanceData[] | null;
  resolvePackageSource(
    sourcePath: string,
    mapping: { fromSourcemap?: string },
  ): {
    sourcePath: string;
    sourcemapPath: string | null;
    sourcemapBaseDir: string;
  } | null;
  getSourcemapIndexForPath(
    sourcemapPath: string,
    baseDir?: string,
  ): Parameters<typeof findNodeForFilepath>[1];
  buildPackageFolderInstances(
    folder: string,
    packageDirs: string[],
    destSegments: string[],
    mapping: { fromSourcemap?: string },
  ): Promise<InstanceData[] | null>;
  buildRojoInstances(
    destSegments: string[],
    sourceOverride?: string,
  ): Promise<InstanceData[] | null>;
  ipc: { close(): void };
};

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "azul-push-test-"));
}

test("multi-file push builds one complete destructive snapshot", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const first = path.join(tmp, "First.server.luau");
  const second = path.join(tmp, "Second.luau");
  fs.writeFileSync(first, "return 1", "utf8");
  fs.writeFileSync(second, "return 2", "utf8");
  fs.mkdirSync(path.join(tmp, "First"));
  fs.writeFileSync(path.join(tmp, "First", "Child.luau"), "return 3", "utf8");
  const cmd = new PushCommand({
    destination: "ServerScriptService",
    destructive: true,
  });
  const internal = cmd as unknown as {
    ipc: { close(): Promise<void> };
    buildMultiFileMapping(
      sources: readonly string[],
    ): Promise<PushSnapshotMapping>;
  };
  t.after(() => internal.ipc.close());
  const result = await internal.buildMultiFileMapping([first, second]);
  assert.deepEqual(result.destination, ["ServerScriptService"]);
  assert.equal(result.destructive, true);
  assert.deepEqual(summarize(result.instances), [
    "ServerScriptService/First/Child:ModuleScript",
    "ServerScriptService/First:Script",
    "ServerScriptService/Second:ModuleScript",
  ]);
  await assert.rejects(
    internal.buildMultiFileMapping([first, first]),
    /same Studio path/,
  );
  await assert.rejects(
    internal.buildMultiFileMapping([first, path.join(tmp, "Missing.luau")]),
    /Source path not found/,
  );

  const folder = path.join(tmp, "Extra");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "Thing.luau"), "return 4", "utf8");
  const withFolder = await internal.buildMultiFileMapping([second, folder]);
  assert.deepEqual(summarize(withFolder.instances), [
    "ServerScriptService/Second:ModuleScript",
    "ServerScriptService/Thing:ModuleScript",
  ]);
  await assert.rejects(
    internal.buildMultiFileMapping([tmp, first]),
    /overlapping source paths/i,
  );
});

/** `UI.client.luau` + `UI/Foo.luau` on disk, returns the temp root. */
function makePairedSource() {
  const tmp = makeTempDir();
  fs.mkdirSync(path.join(tmp, "UI"));
  fs.writeFileSync(
    path.join(tmp, "UI.client.luau"),
    'require("@self/Foo")',
    "utf8",
  );
  fs.writeFileSync(path.join(tmp, "UI", "Foo.luau"), "return {}", "utf8");
  return tmp;
}

test("multi-file push rejects overlapping source subtrees in either order", async (t) => {
  const tmp = makePairedSource();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "UI.client.luau");
  const child = path.join(tmp, "UI", "Foo.luau");
  const mappedChild = path.join(tmp, "Independent.luau");
  const sourcemapPath = path.join(tmp, "sourcemap.json");
  fs.writeFileSync(mappedChild, "return {}", "utf8");
  const scriptNode = (name: string, file: string) => ({
    name,
    className: "ModuleScript",
    guid: `${name}-guid`,
    filePaths: [file],
  });
  fs.writeFileSync(
    sourcemapPath,
    JSON.stringify({
      name: "Game",
      className: "DataModel",
      children: [
        {
          name: "StarterGui",
          className: "StarterGui",
          children: [
            {
              name: "UI",
              className: "LocalScript",
              guid: "ui-guid",
              filePaths: [root],
              children: [
                scriptNode("Foo", child),
                scriptNode("Independent", mappedChild),
              ],
            },
          ],
        },
      ],
    }),
    "utf8",
  );

  const cmd = new PushCommand({
    destination: "StarterGui",
    useSourcemapAsSource: true,
    sourcemapPath,
  });
  const internal = cmd as unknown as {
    ipc: { close(): Promise<void> };
    buildMultiFileMapping(
      sources: readonly string[],
    ): Promise<PushSnapshotMapping>;
  };
  t.after(() => internal.ipc.close());

  for (const [sources, error] of [
    [[root, child], /overlapping source paths/i],
    [[child, root], /overlapping source paths/i],
    [[root, mappedChild], /same Studio GUID/i],
    [[mappedChild, root], /same Studio GUID/i],
  ] as const) {
    await assert.rejects(internal.buildMultiFileMapping(sources), error);
  }
});

const summarize = (instances: InstanceData[]) =>
  instances.map((i) => `${i.path.join("/")}:${i.className}`).sort();

test("pushing a script file picks up its sibling children folder", async () => {
  const tmp = makePairedSource();
  const pair = push.resolveScriptPair(path.join(tmp, "UI.client.luau"), false);

  assert.strictEqual(pair.instanceName, "UI");
  assert.strictEqual(pair.childDir, path.join(tmp, "UI"));

  const instances = await push.buildPushInstancesFromFilesystem(
    pair.scriptFile,
    pair.childDir,
    ["StarterGui", "UI"],
  );

  assert.deepStrictEqual(summarize(instances!), [
    "StarterGui/UI/Foo:ModuleScript",
    "StarterGui/UI:LocalScript",
  ]);
});

test("pushing a children folder picks up its sibling script", async () => {
  const tmp = makePairedSource();
  const pair = push.resolveScriptPair(path.join(tmp, "UI"), true);

  assert.strictEqual(pair.scriptFile, path.join(tmp, "UI.client.luau"));

  const instances = await push.buildPushInstancesFromFilesystem(
    pair.scriptFile,
    pair.childDir,
    ["StarterGui", "UI"],
  );

  assert.deepStrictEqual(summarize(instances!), [
    "StarterGui/UI/Foo:ModuleScript",
    "StarterGui/UI:LocalScript",
  ]);
});

test("a folder with no sibling script still pushes as a plain folder tree", async () => {
  const tmp = makeTempDir();
  fs.mkdirSync(path.join(tmp, "Packages"));
  fs.writeFileSync(
    path.join(tmp, "Packages", "Signal.luau"),
    "return {}",
    "utf8",
  );

  const pair = push.resolveScriptPair(path.join(tmp, "Packages"), true);
  assert.strictEqual(pair.scriptFile, null);

  const instances = await push.buildPushInstancesFromFilesystem(
    pair.scriptFile,
    pair.childDir,
    ["ReplicatedStorage", "Packages"],
  );

  assert.deepStrictEqual(summarize(instances!), [
    "ReplicatedStorage/Packages/Signal:ModuleScript",
  ]);
});

test("--from-sourcemap keeps the paired script as the subtree root", () => {
  const tmp = makePairedSource();
  const sourcemapPath = path.join(tmp, "sourcemap.json");
  const rel = (...segments: string[]) =>
    path
      .relative(process.cwd(), path.join(tmp, ...segments))
      .split(path.sep)
      .join("/");

  fs.writeFileSync(
    sourcemapPath,
    JSON.stringify({
      name: "Game",
      className: "DataModel",
      children: [
        {
          name: "StarterGui",
          className: "StarterGui",
          children: [
            {
              name: "UI",
              className: "LocalScript",
              guid: "ui-guid",
              filePaths: [rel("UI.client.luau")],
              children: [
                {
                  name: "Foo",
                  className: "ModuleScript",
                  guid: "foo-guid",
                  filePaths: [rel("UI", "Foo.luau")],
                },
                { name: "Frame", className: "Frame", guid: "frame-guid" },
              ],
            },
          ],
        },
      ],
    }),
    "utf8",
  );

  const instances = push.buildPushInstancesFromSourcemap(
    path.join(tmp, "UI"),
    ["PlayerGui", "Menu"],
    sourcemapPath,
    path.join(tmp, "UI.client.luau"),
  );

  // Root is rebased and renamed to the destination; non-script descendants come along.
  assert.deepStrictEqual(summarize(instances!), [
    "PlayerGui/Menu/Foo:ModuleScript",
    "PlayerGui/Menu/Frame:Frame",
    "PlayerGui/Menu:LocalScript",
  ]);

  const root = instances!.find((i) => i.path.length === 2)!;
  assert.strictEqual(root.name, "Menu");
  // `@self` must resolve against the destination name, not the sourcemap node.
  assert.strictEqual(root.source, 'require("./Menu/Foo")');
});

/**
 * Builds the `UI` subtree from a sourcemap whose UI node has `children`, then
 * reconciles it with the paired source on disk, as a `--from-sourcemap` push does.
 */
async function pushPairedSourceFromSourcemap(
  tmp: string,
  children: unknown[],
): Promise<InstanceData[]> {
  const sourcemapPath = path.join(tmp, "sourcemap.json");
  fs.writeFileSync(
    sourcemapPath,
    JSON.stringify({
      name: "Game",
      className: "DataModel",
      children: [
        {
          name: "StarterGui",
          className: "StarterGui",
          children: [
            {
              name: "UI",
              className: "LocalScript",
              guid: "ui-guid",
              filePaths: [path.join(tmp, "UI.client.luau")],
              children,
            },
          ],
        },
      ],
    }),
    "utf8",
  );

  const pair = push.resolveScriptPair(path.join(tmp, "UI.client.luau"), false);
  const containerPath = ["StarterGui", "UI"];
  const fromSourcemap = push.buildPushInstancesFromSourcemap(
    path.join(tmp, "UI"),
    containerPath,
    sourcemapPath,
    pair.scriptFile,
  );
  const fromFilesystem = await push.buildPushInstancesFromFilesystem(
    pair.scriptFile,
    pair.childDir,
    containerPath,
  );
  return reconcileWithFilesystem(fromSourcemap!, fromFilesystem!);
}

test("--from-sourcemap pushes script files the sourcemap doesn't have yet", async (t) => {
  const tmp = makePairedSource();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, "UI", "Utils"));
  fs.writeFileSync(
    path.join(tmp, "UI", "Utils", "Format.luau"),
    "return {}",
    "utf8",
  );

  const instances = await pushPairedSourceFromSourcemap(tmp, [
    { name: "Frame", className: "Frame", guid: "frame-guid" },
  ]);

  assert.deepStrictEqual(summarize(instances), [
    "StarterGui/UI/Foo:ModuleScript",
    "StarterGui/UI/Frame:Frame",
    "StarterGui/UI/Utils/Format:ModuleScript",
    "StarterGui/UI/Utils:Folder",
    "StarterGui/UI:LocalScript",
  ]);
  const byPath = new Map(instances.map((i) => [i.path.join("/"), i]));
  assert.strictEqual(byPath.get("StarterGui/UI/Foo")!.parentGuid, "ui-guid");
  assert.strictEqual(
    byPath.get("StarterGui/UI/Utils/Format")!.parentGuid,
    byPath.get("StarterGui/UI/Utils")!.guid,
  );
});

test("--from-sourcemap keeps a deleted script's children under a Folder and drops it otherwise", async (t) => {
  const tmp = makePairedSource();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const instances = await pushPairedSourceFromSourcemap(tmp, [
    {
      name: "Foo",
      className: "ModuleScript",
      guid: "foo-guid",
      filePaths: [path.join(tmp, "UI", "Foo.luau")],
    },
    {
      name: "Panel",
      className: "ModuleScript",
      guid: "panel-guid",
      filePaths: [path.join(tmp, "UI", "Panel.luau")],
      properties: { Disabled: true },
      children: [{ name: "Frame", className: "Frame", guid: "frame-guid" }],
    },
    {
      name: "Old",
      className: "ModuleScript",
      guid: "old-guid",
      filePaths: [path.join(tmp, "UI", "Old.luau")],
      children: [
        {
          name: "AlsoGone",
          className: "ModuleScript",
          guid: "also-gone-guid",
          filePaths: [path.join(tmp, "UI", "Old", "AlsoGone.luau")],
        },
      ],
    },
  ]);

  assert.deepStrictEqual(summarize(instances), [
    "StarterGui/UI/Foo:ModuleScript",
    "StarterGui/UI/Panel/Frame:Frame",
    "StarterGui/UI/Panel:Folder",
    "StarterGui/UI:LocalScript",
  ]);
  const panel = instances.find((i) => i.name === "Panel")!;
  assert.strictEqual(panel.guid, "panel-guid");
  assert.strictEqual(panel.source, undefined);
  assert.strictEqual(panel.properties, undefined);
});

test("--from-sourcemap turns a Folder into the script file created beside it", async (t) => {
  const tmp = makePairedSource();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, "UI", "Bar.luau"), "return 1", "utf8");

  const instances = await pushPairedSourceFromSourcemap(tmp, [
    {
      name: "Foo",
      className: "ModuleScript",
      guid: "foo-guid",
      filePaths: [path.join(tmp, "UI", "Foo.luau")],
    },
    {
      name: "Bar",
      className: "Folder",
      guid: "bar-guid",
      children: [{ name: "Frame", className: "Frame", guid: "frame-guid" }],
    },
  ]);

  assert.deepStrictEqual(summarize(instances), [
    "StarterGui/UI/Bar/Frame:Frame",
    "StarterGui/UI/Bar:ModuleScript",
    "StarterGui/UI/Foo:ModuleScript",
    "StarterGui/UI:LocalScript",
  ]);
  const bar = instances.find((i) => i.name === "Bar")!;
  assert.strictEqual(bar.guid, "bar-guid");
  assert.strictEqual(bar.source, "return 1");
});

test("--dest rename rewrites @self against the destination name", async () => {
  const tmp = makePairedSource();
  const pair = push.resolveScriptPair(path.join(tmp, "UI.client.luau"), false);

  const instances = await push.buildPushInstancesFromFilesystem(
    pair.scriptFile,
    pair.childDir,
    ["PlayerGui", "Menu"],
  );

  const root = instances!.find((i) => i.path.length === 2)!;
  assert.strictEqual(root.name, "Menu");
  assert.strictEqual(root.source, 'require("./Menu/Foo")');
});

/** A package whose sourcemap `filePaths` are relative to the package, not the cwd. */
function makePackage(packageFile: Record<string, unknown>) {
  const tmp = makeTempDir();
  const libDir = path.join(tmp, "sync", "ReplicatedStorage", "Lib");
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(libDir, "Foo.luau"), "return 1", "utf8");
  fs.writeFileSync(
    path.join(tmp, "pkg.sourcemap.json"),
    JSON.stringify({
      name: "Game",
      className: "DataModel",
      children: [
        {
          name: "ReplicatedStorage",
          className: "ReplicatedStorage",
          children: [
            {
              name: "Lib",
              className: "Folder",
              children: [
                {
                  name: "Foo",
                  className: "ModuleScript",
                  filePaths: ["sync/ReplicatedStorage/Lib/Foo.luau"],
                },
              ],
            },
          ],
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(tmp, "azul.package.json"),
    JSON.stringify(packageFile),
    "utf8",
  );
  return tmp;
}

test("a package source resolves its root and sourcemap relative to the package", () => {
  const tmp = makePackage({
    name: "Ignored",
    packageRoot: "./sync/ReplicatedStorage",
    fromSourcemap: "./pkg.sourcemap.json",
  });

  const resolved = push.resolvePackageSource(tmp, {})!;
  assert.strictEqual(
    resolved.sourcePath,
    path.join(tmp, "sync", "ReplicatedStorage"),
  );
  assert.strictEqual(
    resolved.sourcemapPath,
    path.join(tmp, "pkg.sourcemap.json"),
  );
  assert.strictEqual(resolved.sourcemapBaseDir, tmp);

  const instances = push.buildPushInstancesFromSourcemap(
    resolved.sourcePath,
    ["ReplicatedStorage", "Libraries"],
    resolved.sourcemapPath!,
    null,
    resolved.sourcemapBaseDir,
  );

  assert.deepStrictEqual(summarize(instances!), [
    "ReplicatedStorage/Libraries/Lib/Foo:ModuleScript",
    "ReplicatedStorage/Libraries/Lib:Folder",
  ]);
  const foo = instances!.find((i) => i.name === "Foo")!;
  assert.strictEqual(foo.source, "return 1");
});

test("pushing a whole sync directory is rejected", () => {
  const tmp = makePackage({ packageRoot: "./sync" });
  assert.strictEqual(push.resolvePackageSource(tmp, {}), null);

  const syncDir = config.syncDir;
  config.syncDir = path.join(tmp, "sync");
  try {
    assert.strictEqual(push.resolvePackageSource(config.syncDir, {}), null);
  } finally {
    config.syncDir = syncDir;
  }
});

test("a nested package whose root is the project's sync directory is rejected", () => {
  const tmp = makePackage({ packageRoot: "../sync" });
  const nested = path.join(tmp, "nested");
  fs.mkdirSync(nested);
  fs.renameSync(
    path.join(tmp, "azul.package.json"),
    path.join(nested, "azul.package.json"),
  );

  const cwd = process.cwd();
  const syncDir = config.syncDir;
  process.chdir(tmp);
  config.syncDir = "./sync";
  try {
    assert.strictEqual(push.resolvePackageSource(nested, {}), null);
  } finally {
    process.chdir(cwd);
    config.syncDir = syncDir;
  }
});

test("sourcemap indexes are cached per base directory", () => {
  const tmp = makePackage({ packageRoot: "./sync" });
  const sourcemapPath = path.join(tmp, "pkg.sourcemap.json");
  const fooFile = path.join(
    tmp,
    "sync",
    "ReplicatedStorage",
    "Lib",
    "Foo.luau",
  );

  const fromCwd = push.getSourcemapIndexForPath(sourcemapPath, process.cwd());
  const fromPackage = push.getSourcemapIndexForPath(sourcemapPath, tmp);

  assert.strictEqual(findNodeForFilepath(fooFile, fromCwd), null);
  assert.strictEqual(findNodeForFilepath(fooFile, fromPackage)?.name, "Foo");
});

test("a mapping's sourcemap overrides the package's", () => {
  const tmp = makePackage({
    packageRoot: "./sync/ReplicatedStorage",
    fromSourcemap: "./pkg.sourcemap.json",
  });

  const resolved = push.resolvePackageSource(
    path.join(tmp, "azul.package.json"),
    { fromSourcemap: "other.sourcemap.json" },
  )!;
  assert.strictEqual(
    resolved.sourcePath,
    path.join(tmp, "sync", "ReplicatedStorage"),
  );
  assert.strictEqual(
    resolved.sourcemapPath,
    path.resolve("other.sourcemap.json"),
  );
  assert.strictEqual(resolved.sourcemapBaseDir, process.cwd());
});

test("a package file without packageRoot is rejected", () => {
  const tmp = makePackage({ fromSourcemap: "./pkg.sourcemap.json" });
  assert.strictEqual(push.resolvePackageSource(tmp, {}), null);
});

test("a written package file reads back to the same paths", () => {
  const tmp = makeTempDir();
  const root = path.join(tmp, "sync", "ReplicatedStorage");
  const sourcemap = path.join(tmp, "out", "pkg.sourcemap.json");

  const packageFile = writePackageFile(tmp, root, sourcemap);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(packageFile, "utf8")), {
    packageRoot: "./sync/ReplicatedStorage",
    fromSourcemap: "./out/pkg.sourcemap.json",
  });

  const pkg = loadPackageFile(packageFile);
  assert.strictEqual(pkg.root, root);
  assert.strictEqual(pkg.sourcemap, sourcemap);
});

/** A package folder whose sourcemap reuses the same GUIDs as any other made by this. */
function writeSameGuidPackage(dir: string) {
  const libDir = path.join(dir, "sync", "ReplicatedStorage", "Lib");
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(libDir, "Foo.luau"), "return 1", "utf8");
  fs.writeFileSync(
    path.join(dir, "pkg.sourcemap.json"),
    JSON.stringify({
      name: "Game",
      className: "DataModel",
      children: [
        {
          name: "ReplicatedStorage",
          className: "ReplicatedStorage",
          children: [
            {
              name: "Lib",
              className: "Folder",
              guid: "lib-guid",
              children: [
                {
                  name: "Foo",
                  className: "ModuleScript",
                  guid: "foo-guid",
                  filePaths: ["sync/ReplicatedStorage/Lib/Foo.luau"],
                },
                {
                  name: "Link",
                  className: "ObjectValue",
                  guid: "link-guid",
                  properties: {
                    Value: {
                      Ref: {
                        guid: "lib-guid",
                        path: ["ReplicatedStorage", "Lib"],
                      },
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "azul.package.json"),
    JSON.stringify({
      packageRoot: "./sync/ReplicatedStorage",
      fromSourcemap: "./pkg.sourcemap.json",
    }),
    "utf8",
  );
}

test("a folder of packages pushes each package into its own container", async () => {
  const folder = makeTempDir();
  writeSameGuidPackage(path.join(folder, "PkgA"));
  writeSameGuidPackage(path.join(folder, "PkgB"));
  fs.writeFileSync(path.join(folder, "Loose.luau"), "return 2", "utf8");

  const packageDirs = findChildPackageDirs(folder);
  assert.deepStrictEqual(
    packageDirs.map((dir) => path.basename(dir)),
    ["PkgA", "PkgB"],
  );

  const instances = await push.buildPackageFolderInstances(
    folder,
    packageDirs,
    ["ReplicatedStorage", "Packages"],
    {},
  );

  assert.deepStrictEqual(summarize(instances!), [
    "ReplicatedStorage/Packages/Loose:ModuleScript",
    "ReplicatedStorage/Packages/PkgA/Lib/Foo:ModuleScript",
    "ReplicatedStorage/Packages/PkgA/Lib/Link:ObjectValue",
    "ReplicatedStorage/Packages/PkgA/Lib:Folder",
    "ReplicatedStorage/Packages/PkgB/Lib/Foo:ModuleScript",
    "ReplicatedStorage/Packages/PkgB/Lib/Link:ObjectValue",
    "ReplicatedStorage/Packages/PkgB/Lib:Folder",
  ]);

  // Identical sourcemap GUIDs stay distinct, and each Ref points inside its own package.
  for (const name of ["PkgA", "PkgB"]) {
    const lib = instances!.find(
      (i) => i.path.join("/") === `ReplicatedStorage/Packages/${name}/Lib`,
    )!;
    const link = instances!.find(
      (i) => i.path.join("/") === `ReplicatedStorage/Packages/${name}/Lib/Link`,
    )!;
    assert.strictEqual(lib.guid, `${name}:lib-guid`);
    assert.deepStrictEqual(
      (link.properties!.Value as { Ref: { guid: string } }).Ref.guid,
      `${name}:lib-guid`,
    );
  }
});

test("multi-file push builds a selected folder of packages from its package files", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const packagesFolder = path.join(tmp, "Packages");
  writeSameGuidPackage(path.join(packagesFolder, "PkgA"));
  const looseFile = path.join(tmp, "Loose.luau");
  fs.writeFileSync(looseFile, "return 1", "utf8");

  const cmd = new PushCommand({ destination: "ReplicatedStorage" });
  const internal = cmd as unknown as {
    ipc: { close(): Promise<void> };
    buildMultiFileMapping(
      sources: readonly string[],
    ): Promise<PushSnapshotMapping>;
  };
  t.after(() => internal.ipc.close());

  const result = await internal.buildMultiFileMapping([
    packagesFolder,
    looseFile,
  ]);
  assert.deepStrictEqual(summarize(result.instances), [
    "ReplicatedStorage/Loose:ModuleScript",
    "ReplicatedStorage/PkgA/Lib/Foo:ModuleScript",
    "ReplicatedStorage/PkgA/Lib/Link:ObjectValue",
    "ReplicatedStorage/PkgA/Lib:Folder",
  ]);
  const lib = result.instances.find(
    (instance) => instance.path.join("/") === "ReplicatedStorage/PkgA/Lib",
  )!;
  assert.strictEqual(lib.guid, "PkgA:lib-guid");
});

test("a folder of packages is not pushed if one package is invalid", async () => {
  const folder = makeTempDir();
  writeSameGuidPackage(path.join(folder, "PkgA"));
  fs.mkdirSync(path.join(folder, "Broken"));
  fs.writeFileSync(
    path.join(folder, "Broken", "azul.package.json"),
    "{}",
    "utf8",
  );

  const instances = await push.buildPackageFolderInstances(
    folder,
    findChildPackageDirs(folder),
    ["ReplicatedStorage", "Packages"],
    {},
  );
  assert.strictEqual(instances, null);
});

test("a sync directory holding packages is not pushed as a package folder", async () => {
  const folder = makeTempDir();
  writeSameGuidPackage(path.join(folder, "PkgA"));

  const syncDir = config.syncDir;
  config.syncDir = folder;
  try {
    const instances = await push.buildPackageFolderInstances(
      folder,
      findChildPackageDirs(folder),
      ["ReplicatedStorage", "Packages"],
      {},
    );
    assert.strictEqual(instances, null);
  } finally {
    config.syncDir = syncDir;
  }
});

test("loose files in a folder of packages take properties from the mapping's sourcemap", async () => {
  const folder = makeTempDir();
  writeSameGuidPackage(path.join(folder, "PkgA"));
  fs.writeFileSync(path.join(folder, "Loose.luau"), "return 2", "utf8");
  const override = path.join(folder, "override.sourcemap.json");
  fs.writeFileSync(
    override,
    JSON.stringify({
      name: "Game",
      className: "DataModel",
      children: [
        {
          name: "ReplicatedStorage",
          className: "ReplicatedStorage",
          children: [
            {
              name: "Packages",
              className: "Folder",
              children: [
                {
                  name: "Loose",
                  className: "ModuleScript",
                  tags: ["Override"],
                },
              ],
            },
          ],
        },
      ],
    }),
    "utf8",
  );

  const instances = await push.buildPackageFolderInstances(
    folder,
    findChildPackageDirs(folder),
    ["ReplicatedStorage", "Packages"],
    { fromSourcemap: override },
  );
  const loose = instances!.find(
    (i) => i.path.join("/") === "ReplicatedStorage/Packages/Loose",
  )!;
  assert.deepStrictEqual(loose.tags, ["Override"]);
});

test.after(() => push.ipc.close());

test("rojo push without a project JSON imports loose JSON modules", async () => {
  const src = path.join(makeTempDir(), "src");
  fs.mkdirSync(src, { recursive: true });

  fs.writeFileSync(
    path.join(src, "Config.json"),
    JSON.stringify({ enabled: true, retries: 3 }),
    "utf8",
  );
  fs.writeFileSync(path.join(src, "Main.luau"), "return nil", "utf8");
  // A JSON file beside a same-named script is that script's data sibling, not a module
  fs.writeFileSync(path.join(src, "Main.json"), "{}", "utf8");
  // Meta and sourcemap files carry their own meaning and must not become modules
  fs.writeFileSync(path.join(src, "Main.meta.json"), "{}", "utf8");
  fs.writeFileSync(path.join(src, "sourcemap.json"), "{}", "utf8");
  // The loose walk applies the builder's default ignores, so VCS metadata stays out
  fs.mkdirSync(path.join(src, ".git"), { recursive: true });
  fs.writeFileSync(path.join(src, ".git", "Hook.luau"), "return 1", "utf8");

  const instances = await push.buildRojoInstances(["ReplicatedStorage"], src);
  assert.ok(instances);

  const byName = new Map(instances.map((i) => [i.name, i]));
  assert.equal(byName.has("Hook"), false, ".git contents must not be pushed");

  const config = byName.get("Config");
  assert.equal(config?.className, "ModuleScript");
  assert.match(config!.source!, /^return \{/);
  assert.match(config!.source!, /enabled = true/);
  assert.deepEqual(config!.path, ["ReplicatedStorage", "Config"]);

  // Main stays the script; the non-module JSON files are skipped
  assert.equal(byName.get("Main")?.source, "return nil");
  assert.equal(byName.has("Main.meta"), false);
  assert.equal(byName.has("sourcemap"), false);
});

test("rojo push dedupe collapses a Folder and a script on the same path", () => {
  const dedupe = (push as any).dedupeRojoInstances.bind(push) as (
    instances: InstanceData[],
  ) => InstanceData[];

  const at = (className: string, source?: string): InstanceData =>
    ({
      guid: className,
      className,
      name: "Shared",
      path: ["ReplicatedStorage", "Shared"],
      source,
    }) as InstanceData;

  // The script wins whichever order the two arrive in
  assert.deepEqual(
    dedupe([at("Folder"), at("ModuleScript", "return 1")]).map(
      (i) => i.className,
    ),
    ["ModuleScript"],
  );
  assert.deepEqual(
    dedupe([at("ModuleScript", "return 1"), at("Folder")]).map(
      (i) => i.className,
    ),
    ["ModuleScript"],
  );

  // Distinct paths are untouched
  assert.equal(
    dedupe([
      at("Folder"),
      {
        ...at("ModuleScript", "return 1"),
        path: ["ReplicatedStorage", "Other"],
      },
    ]).length,
    2,
  );
});

test("rojo push leaves project-owned directories to the project build", async () => {
  const tmp = makeTempDir();
  const pkgs = path.join(tmp, "pkgs");

  // A package carrying its own project file
  const withProj = path.join(pkgs, "withproj");
  fs.mkdirSync(path.join(withProj, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(withProj, "src", "Mod.luau"),
    "return 'mod'",
    "utf8",
  );
  fs.writeFileSync(
    path.join(withProj, "default.project.json"),
    JSON.stringify({
      name: "Pkg",
      tree: { $className: "Folder", $path: "src" },
    }),
    "utf8",
  );

  // Loose content beside it, covered by no project
  fs.mkdirSync(path.join(pkgs, "loose"), { recursive: true });
  fs.writeFileSync(
    path.join(pkgs, "loose", "Helper.luau"),
    "return 'helper'",
    "utf8",
  );
  fs.writeFileSync(path.join(pkgs, "Stray.json"), '{"a":1}', "utf8");

  const instances = await push.buildRojoInstances(["ReplicatedStorage"], pkgs);
  assert.ok(instances);
  const paths = instances.map((i) => i.path.join("/"));

  // The project supplies its own subtree, flattened through its $path
  assert.ok(paths.includes("ReplicatedStorage/withproj/Mod"));
  // The loose walk supplies everything the project does not cover
  assert.ok(paths.includes("ReplicatedStorage/loose/Helper"));
  assert.ok(paths.includes("ReplicatedStorage/Stray"));

  // It must not descend into the project's own directory and re-emit its files
  assert.equal(
    paths.some((p) => p.includes("withproj/src")),
    false,
    "project-owned directory walked twice",
  );
  assert.equal(
    paths.some((p) => p.endsWith("withproj/default.project")),
    false,
    "project file emitted as a JSON module",
  );

  fs.rmSync(tmp, { recursive: true, force: true });
});
