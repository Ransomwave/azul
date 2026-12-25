import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PackCommand,
  buildPackedSourcemap,
  writePackedSourcemap,
} from "../pack.js";
import { config } from "../config.js";

// Use ephemeral IPC port to avoid collisions
config.port = 0;

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("PackCommand.buildSourcemap produces _azul metadata, packed properties, and filePaths", async () => {
  const prevSyncDir = config.syncDir;
  const tmp = tmpDir("azul-pack-test-");
  config.syncDir = tmp;

  const pack = new PackCommand({});
  try {
    const snapshot = [
      {
        guid: "groot",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
      {
        guid: "gmod",
        className: "Folder",
        name: "ModuleA",
        path: ["ReplicatedStorage", "ModuleA"],
        parentGuid: "groot",
      },
      {
        guid: "gfoo",
        className: "ModuleScript",
        name: "Foo",
        path: ["ReplicatedStorage", "ModuleA", "Foo"],
        parentGuid: "gmod",
        properties: { X: 1 },
        attributes: { A: true },
        tags: ["t"],
        source: "-- snapshot source",
      },
    ];

    // Write the script file where FileWriter's naming scheme expects it, so
    // buildSourcemap can discover it without an existing sourcemap.json.
    const scriptDir = path.join(tmp, "ReplicatedStorage", "ModuleA");
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(
      path.join(scriptDir, `Foo${config.scriptExtension}`),
      "-- foo",
      "utf8",
    );

    const { sourcemap: root, packedCount } = (pack as any).buildSourcemap(
      snapshot,
      123456789,
    );
    assert.ok(
      !("packedAt" in root._azul!),
      "packing an unchanged place gives the same file",
    );
    assert.strictEqual(root._azul?.packVersion, 2);
    assert.strictEqual(root._azul?.placeId, 123456789);
    assert.strictEqual(packedCount, 1);

    // Unsaved places report PlaceId 0, which is not openable
    const { sourcemap: unsaved } = (pack as any).buildSourcemap(snapshot, 0);
    assert.strictEqual(unsaved._azul?.placeId, undefined);

    const moduleA = root.children[0].children[0];
    const foo = moduleA.children[0];
    assert.strictEqual(foo.name, "Foo");
    assert.strictEqual(
      fs.readFileSync(
        path.join(scriptDir, `Foo${config.scriptExtension}`),
        "utf8",
      ),
      "-- snapshot source",
    );
    assert.deepStrictEqual(foo.properties, { X: 1 });
    assert.deepStrictEqual(foo.attributes, { A: true });
    assert.deepStrictEqual(foo.tags, ["t"]);
    assert.deepStrictEqual(foo.filePaths, [
      path
        .relative(
          process.cwd(),
          path.join(scriptDir, `Foo${config.scriptExtension}`),
        )
        .replace(/\\/g, "/"),
    ]);
  } finally {
    await (pack as any).ipc.close();
    config.syncDir = prevSyncDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PackCommand writes Plugin RunContext scripts as .plugin.luau", async () => {
  const prevSyncDir = config.syncDir;
  const tmp = tmpDir("azul-pack-plugin-");
  config.syncDir = tmp;

  const pack = new PackCommand({});
  try {
    (pack as any).buildSourcemap([
      {
        guid: "rf",
        className: "ReplicatedFirst",
        name: "ReplicatedFirst",
        path: ["ReplicatedFirst"],
      },
      {
        guid: "gPlugin",
        className: "Script",
        name: "MyPlugin",
        path: ["ReplicatedFirst", "MyPlugin"],
        parentGuid: "rf",
        source: "print(1)",
        runContext: "Plugin",
      },
      {
        guid: "gPlugin2",
        className: "Script",
        name: "MyPlugin",
        path: ["ReplicatedFirst", "MyPlugin"],
        parentGuid: "rf",
        source: "print(2)",
        runContext: "Plugin",
      },
    ]);

    const files = fs.readdirSync(path.join(tmp, "ReplicatedFirst"));
    assert.equal(files.length, 2);
    for (const file of files) {
      assert.ok(
        file.endsWith(`.plugin${config.scriptExtension}`),
        `${file} keeps the .plugin suffix`,
      );
    }
  } finally {
    await (pack as any).ipc.close();
    config.syncDir = prevSyncDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PackCommand overwrites whatever is already at the output path instead of merging", async () => {
  const prevSyncDir = config.syncDir;
  const tmp = tmpDir("azul-pack-test-");
  config.syncDir = tmp;
  const outputPath = path.join(tmp, "custom.sourcemap.json");

  fs.writeFileSync(
    outputPath,
    JSON.stringify({
      name: "Game",
      className: "DataModel",
      children: [
        {
          name: "Leftover",
          className: "Folder",
          guid: "stale-guid",
          children: [],
        },
      ],
    }),
    "utf8",
  );

  const pack = new PackCommand({ outputPath });
  try {
    assert.strictEqual((pack as any).outputPath, path.resolve(outputPath));

    const snapshot = [
      {
        guid: "groot",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
    ];

    const { sourcemap } = (pack as any).buildSourcemap(snapshot);
    writePackedSourcemap(sourcemap, (pack as any).outputPath);

    const written = JSON.parse(fs.readFileSync(outputPath, "utf8"));
    assert.strictEqual(written.children.length, 1);
    assert.strictEqual(written.children[0].name, "ReplicatedStorage");
    assert.strictEqual(
      written.children.some((n: any) => n.guid === "stale-guid"),
      false,
    );
  } finally {
    await (pack as any).ipc.close();
    config.syncDir = prevSyncDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildPackedSourcemap gives only Ref targets a session-independent ID", () => {
  // Session DebugIds differ every time Studio opens the place
  const snapshot = (base: number) => [
    {
      guid: `${base}`,
      className: "Workspace",
      name: "Workspace",
      path: ["Workspace"],
    },
    {
      guid: `${base + 1}`,
      className: "Part",
      name: "Part",
      path: ["Workspace", "Part"],
      parentGuid: `${base}`,
    },
    {
      guid: `${base + 2}`,
      className: "Part",
      name: "Part",
      path: ["Workspace", "Part"],
      parentGuid: `${base}`,
    },
    {
      guid: `${base + 3}`,
      className: "Weld",
      name: "Weld",
      path: ["Workspace", "Weld"],
      parentGuid: `${base}`,
      properties: {
        Part0: { Ref: { guid: `${base + 2}`, path: ["Workspace", "Part"] } },
        Part1: { Ref: { guid: "outside", path: ["Lighting", "Sky"] } },
      },
    },
  ];
  const pack = (base: number) => {
    const { sourcemap } = buildPackedSourcemap(snapshot(base), {
      resolveScriptPath: () => undefined,
    });
    delete sourcemap._azul;
    return sourcemap;
  };

  const packed = pack(100);
  const [weld] = packed.children[0].children!.filter(
    (node) => node.className === "Weld",
  );
  const refIds = packed.children[0]
    .children!.map((node) => node.guid)
    .filter((guid) => guid !== undefined);
  assert.strictEqual(refIds.length, 1);
  assert.match(refIds[0], /^ref-[0-9a-f]{12}$/);
  assert.strictEqual(weld.guid, undefined);
  assert.deepStrictEqual(weld.properties, {
    Part0: { Ref: { path: ["Workspace", "Part"], guid: refIds[0] } },
    Part1: { Ref: { path: ["Lighting", "Sky"] } },
  });
  assert.deepStrictEqual(pack(5000), packed);
});

/** A model of same-named parts, with a weld from each `weldedTo` index to the first part. */
function weldedParts(weldedTo: number[]) {
  const partPath = ["Workspace", "Part"];
  const partRef = (index: number) => ({
    Ref: { guid: `part${index}`, path: partPath },
  });
  return [
    {
      guid: "ws",
      className: "Workspace",
      name: "Workspace",
      path: ["Workspace"],
    },
    // Parts 2 and 3 only differ in their children, and 4 and 5 are exact copies
    ...[0, 1, 2, 2, 4, 4].map((size, index) => ({
      guid: `part${index}`,
      className: "Part",
      name: "Part",
      path: partPath,
      parentGuid: "ws",
      properties: { Size: { Float32: size } },
    })),
    {
      guid: "decal",
      className: "Decal",
      name: "Decal",
      path: [...partPath, "Decal"],
      parentGuid: "part3",
    },
    ...weldedTo.map((index) => ({
      guid: `weld${index}`,
      className: "Weld",
      name: `Weld${index}`,
      path: ["Workspace", `Weld${index}`],
      parentGuid: "ws",
      properties: { Part0: partRef(0), Part1: partRef(index) },
    })),
  ];
}

const packChildren = (snapshot: ReturnType<typeof weldedParts>) =>
  buildPackedSourcemap(snapshot, { resolveScriptPath: () => undefined })
    .sourcemap.children;

test("buildPackedSourcemap ignores the order Studio sends same-named siblings in", () => {
  const snapshot = weldedParts([1, 2, 3, 4, 5]);
  assert.deepStrictEqual(
    packChildren([...snapshot].reverse()),
    packChildren(snapshot),
  );
});

test("buildPackedSourcemap gives every Ref target its own ID, even exact copies", () => {
  const [workspace] = packChildren(weldedParts([1, 2, 3, 4, 5]));
  const refIds = workspace.children!.flatMap((node) => node.guid ?? []);
  assert.strictEqual(refIds.length, 6);
  assert.strictEqual(new Set(refIds).size, 6);
});

test("buildPackedSourcemap keeps existing Ref IDs when another target is added", () => {
  const weldsOf = (weldedTo: number[]) =>
    packChildren(weldedParts(weldedTo))[0].children!.filter(
      (node) => node.className === "Weld",
    );
  const [, weldBefore] = weldsOf([1, 4]);
  const [, , weldAfter] = weldsOf([1, 2, 4]);
  assert.deepStrictEqual(weldAfter, weldBefore);
});

test("buildPackedSourcemap leaves out where the editor camera is looking", () => {
  const view = {
    CFrame: { CFrame: { position: [1, 2, 3] } },
    Focus: { CFrame: { position: [4, 5, 6] } },
    FieldOfView: { Float32: 50 },
  };
  const { sourcemap } = buildPackedSourcemap(
    [
      {
        guid: "ws",
        className: "Workspace",
        name: "Workspace",
        path: ["Workspace"],
        properties: {
          CurrentCamera: {
            Ref: { guid: "cam", path: ["Workspace", "Camera"] },
          },
        },
      },
      {
        guid: "cam",
        className: "Camera",
        name: "Camera",
        path: ["Workspace", "Camera"],
        parentGuid: "ws",
        properties: view,
      },
      {
        guid: "other",
        className: "Camera",
        name: "ViewportCamera",
        path: ["Workspace", "ViewportCamera"],
        parentGuid: "ws",
        properties: view,
      },
    ],
    { resolveScriptPath: () => undefined },
  );

  const [editorCamera, viewportCamera] = sourcemap.children[0].children!;
  assert.deepStrictEqual(editorCamera.properties, {
    FieldOfView: { Float32: 50 },
  });
  assert.deepStrictEqual(Object.keys(viewportCamera.properties!), [
    "CFrame",
    "FieldOfView",
    "Focus",
  ]);
});

test("writePackedSourcemap keeps the line endings the file was checked out with", () => {
  const dir = tmpDir("azul-pack-eol-");
  try {
    const outputPath = path.join(dir, "game.sourcemap.json");
    const sourcemap = { name: "Game", className: "DataModel", children: [] };
    fs.writeFileSync(outputPath, "{\r\n}\r\n");

    writePackedSourcemap(sourcemap, outputPath);

    const written = fs.readFileSync(outputPath, "utf8");
    assert.ok(written.includes("\r\n"));
    assert.ok(!/[^\r]\n/.test(written), "every line ends with CRLF");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
