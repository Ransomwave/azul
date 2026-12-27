import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { IPCServer } from "./ipc/server.js";
import { FileWriter } from "./fs/fileWriter.js";
import type { TreeNode } from "./fs/treeManager.js";
import { config } from "./config.js";
import { applyPlaceSettings, sanitizePlaceSettings } from "./placeConfig.js";
import { log } from "./util/log.js";
import { compareCodePoints } from "./util/compare.js";
import { withLineEndingsOf } from "./util/lineEndings.js";
import { isScriptClassName } from "./util/scriptFile.js";
import { canonicalizeEncodedValues } from "./sourcemap/canonicalValues.js";
import type {
  FullSnapshotMessage,
  InstanceData,
  SnapshotRequestOptions,
  StudioMessage,
} from "./ipc/messages.js";

interface PackOptions {
  outputPath?: string;
  scriptsAndDescendantsOnly?: boolean;
}

export interface SourcemapNode {
  name: string;
  className: string;
  guid?: string;
  filePaths?: string[];
  children?: SourcemapNode[];
  properties?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  tags?: string[];
}

export interface SourcemapRoot {
  name: string;
  className: string;
  children: SourcemapNode[];
  _azul?: {
    packVersion?: number;
    mode?: "all" | "scripts-and-descendants";
    placeId?: number;
  };
}

const PACK_VERSION = 2;

const HASH_LENGTH = 12;

/** Where the Studio viewport is looking, which changes whenever someone moves around in the editor. */
const EDITOR_CAMERA_VIEW_PROPERTIES = new Set(["CFrame", "Focus"]);

/**
 * Packs a one-shot snapshot from Studio into a sourcemap.json.
 */
export class PackCommand {
  private ipc: IPCServer;
  private outputPath: string;
  private scriptsAndDescendantsOnly: boolean;

  constructor(options: PackOptions = {}) {
    this.outputPath = path.resolve(options.outputPath ?? config.sourcemapPath);
    this.scriptsAndDescendantsOnly = Boolean(options.scriptsAndDescendantsOnly);
    this.ipc = new IPCServer(config.port, undefined, {
      requestSnapshotOnConnect: false,
    });
  }

  /**
   * Packs Studio's state into the output sourcemap.
   * @returns Whether a sourcemap was written.
   */
  public async run(): Promise<boolean> {
    log.info(`Waiting for Studio to connect on port ${config.port}...`);
    const snapshot = await this.requestSnapshot({
      includeProperties: true,
      scriptsAndDescendantsOnly: this.scriptsAndDescendantsOnly,
    });

    if (!snapshot) {
      log.error("Failed to receive snapshot from Studio for packing.");
      return false;
    }

    const { sourcemap, packedCount } = this.buildSourcemap(
      snapshot.data,
      snapshot.placeId,
    );
    writePackedSourcemap(sourcemap, this.outputPath);
    log.success(`Packed ${packedCount} node(s) into ${this.outputPath}`);
    return true;
  }

  private async requestSnapshot(
    options: SnapshotRequestOptions,
  ): Promise<FullSnapshotMessage | null> {
    return new Promise<FullSnapshotMessage | null>((resolve) => {
      let timeoutHandle: NodeJS.Timeout | null = null;
      let resolved = false;

      const finalize = (result: FullSnapshotMessage | null): void => {
        if (resolved) return;
        resolved = true;

        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }

        setTimeout(async () => {
          await this.ipc.close();
          resolve(result);
        }, 200);
      };

      this.ipc.onMessage((message: StudioMessage) => {
        if (message.type === "pushConfig") {
          applyPlaceSettings(sanitizePlaceSettings(message.config));
        }
        if (message.type !== "fullSnapshot") return;
        finalize(message);
      });

      this.ipc.onConnection(() => {
        log.info("Studio connected. Waiting for handshake...");
      });

      this.ipc.onHandshake(() => {
        log.info("Handshake complete. Requesting snapshot...");
        this.ipc.requestSnapshot(options);
      });

      timeoutHandle = setTimeout(() => {
        log.error("Timed out waiting for Studio snapshot.");
        finalize(null);
      }, 30000);
    });
  }

  /**
   * Build a fresh sourcemap straight from the Studio snapshot, writing script files as it goes.
   */
  private buildSourcemap(
    snapshot: InstanceData[],
    placeId?: number,
  ): {
    sourcemap: SourcemapRoot;
    packedCount: number;
  } {
    const fileWriter = new FileWriter(config.syncDir);

    return buildPackedSourcemap(snapshot, {
      placeId,
      scriptsAndDescendantsOnly: this.scriptsAndDescendantsOnly,
      resolveScriptPath: (item) => {
        const treeNode: TreeNode = { ...item, children: new Map() };

        fileWriter.writeScript(treeNode);

        const filePath = fileWriter.getFilePath(treeNode);
        if (!fs.existsSync(filePath)) return undefined;
        fileWriter.remapScript(item.guid, filePath, item.className);
        return filePath;
      },
    });
  }
}

/**
 * Builds a packed sourcemap from a Studio snapshot taken with `includeProperties`.
 * @param options.resolveScriptPath Returns the absolute file path of a script instance, if it has one.
 */
export function buildPackedSourcemap(
  snapshot: InstanceData[],
  options: {
    placeId?: number;
    scriptsAndDescendantsOnly?: boolean;
    resolveScriptPath: (item: InstanceData) => string | undefined;
  },
): { sourcemap: SourcemapRoot; packedCount: number } {
  const root: SourcemapRoot = {
    name: "Game",
    className: "DataModel",
    children: [],
  };

  const byGuid = new Map<string, SourcemapNode>();
  byGuid.set("root", root as unknown as SourcemapNode);

  const editorCameraGuid = getRefGuid(
    snapshot.find((item) => item.className === "Workspace")?.properties
      ?.CurrentCamera,
  );

  const packedProperties = (
    item: InstanceData,
    refIds: Map<string, string>,
  ): Record<string, unknown> => {
    const properties = Object.entries(item.properties ?? {}).filter(
      ([key]) =>
        item.guid !== editorCameraGuid ||
        !EDITOR_CAMERA_VIEW_PROPERTIES.has(key),
    );
    return canonicalizeEncodedValues(
      Object.fromEntries(
        properties.map(([key, value]) => [key, remapRef(value, refIds)]),
      ),
    );
  };

  const { ordered, refIds } = orderInstances(snapshot, (item) =>
    packedProperties(item, new Map()),
  );

  let packedCount = 0;

  for (const item of ordered) {
    const node: SourcemapNode = {
      name: item.name,
      className: item.className,
    };
    const refId = refIds.get(item.guid);
    if (refId) node.guid = refId;

    if (isScriptClassName(item.className)) {
      const filePath = options.resolveScriptPath(item);
      if (filePath) {
        node.filePaths = [
          path.relative(process.cwd(), filePath).replace(/\\/g, "/"),
        ];
      }
    }

    const properties = packedProperties(item, refIds);
    if (Object.keys(properties).length > 0) node.properties = properties;
    if (item.attributes && Object.keys(item.attributes).length > 0) {
      node.attributes = canonicalizeEncodedValues(item.attributes);
    }
    if (item.tags && item.tags.length > 0) {
      node.tags = item.tags;
    }
    if (node.properties || node.attributes || node.tags) {
      packedCount += 1;
    }

    const parentNode =
      (item.parentGuid && byGuid.get(item.parentGuid)) ||
      (root as unknown as SourcemapNode);
    if (!parentNode.children) parentNode.children = [];
    parentNode.children.push(node);
    byGuid.set(item.guid, node);
  }

  root._azul = {
    packVersion: PACK_VERSION,
    mode: options.scriptsAndDescendantsOnly ? "scripts-and-descendants" : "all",
    // 0 means the place was never saved to Roblox, so there is nothing to open.
    placeId:
      options.placeId && options.placeId > 0 ? options.placeId : undefined,
  };

  return { sourcemap: root, packedCount };
}

/**
 * Orders instances parents first and gives each Ref target an ID. Both depend only
 * on what the place contains, since snapshot GUIDs are DebugIds that change every session.
 * @param describeProperties Returns an instance's packed properties, with Refs reduced to their path.
 */
function orderInstances(
  snapshot: InstanceData[],
  describeProperties: (item: InstanceData) => Record<string, unknown>,
): { ordered: InstanceData[]; refIds: Map<string, string> } {
  const snapshotGuids = new Set(snapshot.map((item) => item.guid));
  const childrenByParent = new Map<string, InstanceData[]>();
  const referrersByTarget = new Map<string, string[]>();
  const pathCounts = new Map<string, number>();

  for (const item of snapshot) {
    const parentGuid =
      item.parentGuid && snapshotGuids.has(item.parentGuid)
        ? item.parentGuid
        : "root";
    appendTo(childrenByParent, parentGuid, item);

    const pathKey = JSON.stringify(item.path);
    pathCounts.set(pathKey, (pathCounts.get(pathKey) ?? 0) + 1);

    for (const [property, value] of Object.entries(item.properties ?? {})) {
      const target = getRefGuid(value);
      if (target) {
        appendTo(
          referrersByTarget,
          target,
          JSON.stringify([item.path, property]),
        );
      }
    }
  }

  const contents = new Map<string, string>();
  const digests = new Map<string, string>();

  /** Digests everything that can tell two same-named siblings apart, including their descendants. */
  const digest = (item: InstanceData): string => {
    const content = JSON.stringify([
      item.className,
      describeProperties(item),
      canonicalizeEncodedValues(item.attributes ?? {}),
      item.tags ?? [],
    ]);
    const childDigests = (childrenByParent.get(item.guid) ?? []).map(digest);
    const itemDigest = hash([
      item.name,
      content,
      item.source ?? "",
      (referrersByTarget.get(item.guid) ?? []).sort(compareCodePoints),
      childDigests.sort(compareCodePoints),
    ]);
    contents.set(item.guid, content);
    digests.set(item.guid, itemDigest);
    return itemDigest;
  };

  const compareSiblings = (a: InstanceData, b: InstanceData): number =>
    compareCodePoints(a.name, b.name) ||
    compareCodePoints(contents.get(a.guid)!, contents.get(b.guid)!) ||
    compareCodePoints(digests.get(a.guid)!, digests.get(b.guid)!);

  const ordered: InstanceData[] = [];
  const refIds = new Map<string, string>();
  const refIdUses = new Map<string, number>();

  const assignRefId = (item: InstanceData): void => {
    const hasUniquePath = pathCounts.get(JSON.stringify(item.path)) === 1;
    const identity = hasUniquePath
      ? [item.path]
      : [item.path, contents.get(item.guid)];
    const refId = `ref-${hash(identity)}`;
    const uses = (refIdUses.get(refId) ?? 0) + 1;
    refIdUses.set(refId, uses);
    refIds.set(item.guid, uses === 1 ? refId : `${refId}-${uses}`);
  };

  const visit = (siblings: InstanceData[]): void => {
    for (const item of siblings.sort(compareSiblings)) {
      ordered.push(item);
      if (referrersByTarget.has(item.guid)) assignRefId(item);
      visit(childrenByParent.get(item.guid) ?? []);
    }
  };

  const topLevel = childrenByParent.get("root") ?? [];
  topLevel.forEach(digest);
  visit(topLevel);

  return { ordered, refIds };
}

function appendTo<T>(lists: Map<string, T[]>, key: string, value: T): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

const hash = (value: unknown): string =>
  createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, HASH_LENGTH);

const getRefGuid = (value: unknown): string | undefined => {
  const ref = (value as { Ref?: { guid?: unknown } } | null)?.Ref;
  return typeof ref?.guid === "string" ? ref.guid : undefined;
};

/**
 * Points a Ref value at its target's pack ID. A target outside the snapshot keeps only its path.
 */
function remapRef(value: unknown, refIds: Map<string, string>): unknown {
  const guid = getRefGuid(value);
  if (!guid) return value;

  const { Ref, ...rest } = value as { Ref: Record<string, unknown> };
  const { guid: _, ...ref } = Ref;
  const refId = refIds.get(guid);
  return { ...rest, Ref: refId ? { ...ref, guid: refId } : ref };
}

export function writePackedSourcemap(
  sourcemap: SourcemapRoot,
  outputPath: string,
): void {
  const dir = path.dirname(outputPath);
  if (dir && dir !== "." && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Keeps the line endings git checked the file out with, so core.autocrlf doesn't mark it modified
  const existing = fs.existsSync(outputPath)
    ? fs.readFileSync(outputPath, "utf8")
    : "";
  fs.writeFileSync(
    outputPath,
    withLineEndingsOf(existing, `${JSON.stringify(sourcemap, null, 2)}\n`),
    "utf8",
  );
}
