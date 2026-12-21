import fs from "node:fs";
import path from "node:path";
import { log } from "../util/log.js";
import { linkParentGuids } from "../util/parentGuids.js";
import type { InstanceData } from "../ipc/messages.js";

const pathKey = (segments: string[]) => segments.join("\u0001");

const displayPath = (filePath: string) =>
  path.relative(process.cwd(), filePath).split(path.sep).join("/");

/**
 * Brings a sourcemap subtree in line with the files on disk, which decide what
 * scripts exist. The sourcemap keeps supplying properties and non-script instances.
 *
 * - A script whose file was deleted becomes a Folder when it has children, so
 *   they are kept, and is dropped otherwise.
 * - A script file no sourcemap node claims is added with its folders, or takes
 *   over a same-named Folder (the file was created beside its children folder).
 *
 * @param fromSourcemap Instances built from the sourcemap, rebased onto the destination.
 * @param fromFilesystem Instances built from the same source on disk, at the same destination.
 */
export function reconcileWithFilesystem(
  fromSourcemap: InstanceData[],
  fromFilesystem: InstanceData[],
): InstanceData[] {
  const instances = removeDeletedScripts(fromSourcemap);
  addUnmappedFiles(instances, fromFilesystem);
  linkParentGuids(instances);
  return instances;
}

function removeDeletedScripts(instances: InstanceData[]): InstanceData[] {
  const guidsWithChildren = new Set<string>();
  const demoted: string[] = [];
  const dropped: string[] = [];
  const kept: InstanceData[] = [];

  // Deepest first, so a parent knows whether any of its children survived
  const deepestFirst = [...instances].sort(
    (a, b) => b.path.length - a.path.length,
  );
  for (const instance of deepestFirst) {
    const isDeletedScript =
      instance.filePath !== undefined && !fs.existsSync(instance.filePath);

    if (isDeletedScript) {
      const filePath = displayPath(instance.filePath!);
      if (!guidsWithChildren.has(instance.guid)) {
        dropped.push(filePath);
        continue;
      }

      demoted.push(filePath);
      instance.className = "Folder";
      delete instance.source;
      delete instance.filePath;
      delete instance.runContext;
      delete instance.properties;
    }

    if (instance.parentGuid) guidsWithChildren.add(instance.parentGuid);
    kept.push(instance);
  }

  if (dropped.length > 0) {
    log.warn(
      `Skipping ${dropped.length} script(s) in the sourcemap whose file no longer exists: ${dropped.join(", ")}`,
    );
  }
  if (demoted.length > 0) {
    log.warn(
      `Pushing ${demoted.length} script(s) whose file no longer exists as Folders to keep their children: ${demoted.join(", ")}`,
    );
  }

  return kept;
}

function addUnmappedFiles(
  instances: InstanceData[],
  fromFilesystem: InstanceData[],
): void {
  const claimedFiles = new Set(
    instances
      .filter((instance) => instance.filePath !== undefined)
      .map((instance) => path.resolve(instance.filePath!)),
  );
  const instanceByPath = new Map<string, InstanceData>();
  for (const instance of instances) {
    const key = pathKey(instance.path);
    if (!instanceByPath.has(key)) instanceByPath.set(key, instance);
  }
  const filesystemByPath = new Map(
    fromFilesystem.map((instance) => [pathKey(instance.path), instance]),
  );

  const added: string[] = [];
  const add = (instance: InstanceData) => {
    instances.push(instance);
    instanceByPath.set(pathKey(instance.path), instance);
  };

  for (const fileInstance of fromFilesystem) {
    if (fileInstance.filePath === undefined) continue;
    if (claimedFiles.has(path.resolve(fileInstance.filePath))) continue;

    for (let depth = 1; depth < fileInstance.path.length; depth++) {
      const ancestorKey = pathKey(fileInstance.path.slice(0, depth));
      const ancestor = filesystemByPath.get(ancestorKey);
      if (ancestor && !instanceByPath.has(ancestorKey)) add(ancestor);
    }

    added.push(displayPath(fileInstance.filePath));
    const existing = instanceByPath.get(pathKey(fileInstance.path));
    if (existing?.className === "Folder" && existing.filePath === undefined) {
      existing.className = fileInstance.className;
      existing.source = fileInstance.source;
      existing.filePath = fileInstance.filePath;
      existing.properties = fileInstance.properties;
    } else {
      add(fileInstance);
    }
  }

  if (added.length > 0) {
    log.warn(
      `Pushing ${added.length} script(s) missing from the sourcemap with default properties: ${added.join(", ")}. Pack again to keep it in sync.`,
    );
  }
}
