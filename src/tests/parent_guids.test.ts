import test from "node:test";
import assert from "node:assert/strict";

import type { InstanceData } from "../ipc/messages.js";
import { linkParentGuids } from "../util/parentGuids.js";

function makeInstance(
  guid: string,
  path: string[],
  className = "Folder",
): InstanceData {
  return { guid, className, name: path[path.length - 1], path };
}

test("linkParentGuids links children to the instance on their parent path", () => {
  const instances = [
    makeInstance("child", ["ReplicatedStorage", "Utils", "Child"]),
    makeInstance("utils", ["ReplicatedStorage", "Utils"], "ModuleScript"),
  ];

  linkParentGuids(instances);

  assert.deepStrictEqual(
    instances.map((instance) => [instance.guid, instance.parentGuid]),
    [
      ["utils", undefined],
      ["child", "utils"],
    ],
  );
});

test("linkParentGuids keeps existing parentGuids and skips ambiguous parents", () => {
  const instances = [
    makeInstance("first", ["Workspace", "Model"]),
    makeInstance("second", ["Workspace", "Model"]),
    makeInstance("ambiguous", ["Workspace", "Model", "Part"]),
    {
      ...makeInstance("linked", ["Workspace", "Model", "Other"]),
      parentGuid: "second",
    },
  ];

  linkParentGuids(instances);

  const parentByGuid = new Map(
    instances.map((instance) => [instance.guid, instance.parentGuid]),
  );
  assert.strictEqual(parentByGuid.get("ambiguous"), undefined);
  assert.strictEqual(parentByGuid.get("linked"), "second");
});
