import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { isInsideSyncDir } from "../util/syncDir.js";

const project = path.resolve("project");

test("isInsideSyncDir detects the sync folder and anything below it", () => {
  assert.ok(isInsideSyncDir(path.join(project, "sync"), "./sync"));
  assert.ok(isInsideSyncDir(path.join(project, "sync", "Workspace"), "sync"));
  assert.ok(!isInsideSyncDir(project, "sync"));
  assert.ok(!isInsideSyncDir(path.join(project, "syncthing"), "sync"));
});

test("isInsideSyncDir detects sync folders nested in the project", () => {
  const syncDir = path.join("generated", "sync");
  assert.ok(isInsideSyncDir(path.join(project, syncDir), syncDir));
  assert.ok(isInsideSyncDir(path.join(project, syncDir, "Workspace"), syncDir));
  assert.ok(!isInsideSyncDir(path.join(project, "sync"), syncDir));
  assert.ok(!isInsideSyncDir(path.join(project, "generated"), syncDir));
});

test("isInsideSyncDir handles absolute sync folders and the project root itself", () => {
  const syncDir = path.join(project, "sync");
  assert.ok(isInsideSyncDir(path.join(syncDir, "Workspace"), syncDir));
  assert.ok(!isInsideSyncDir(project, syncDir));
  assert.ok(!isInsideSyncDir(project, "."));
});
