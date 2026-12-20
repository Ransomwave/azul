import fs from "node:fs";
import path from "node:path";
import { IPCServer } from "./ipc/server.js";
import { FileWriter } from "./fs/fileWriter.js";
import type { TreeNode } from "./fs/treeManager.js";
import { config } from "./config.js";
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
        const treeNode: TreeNode = {
          guid: item.guid,
          className: item.className,
          name: item.name,
          path: item.path,
          source: item.source,
          children: new Map(),
        };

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

  const sorted = [...snapshot].sort((a, b) => {
    if (a.path.length !== b.path.length) {
      return a.path.length - b.path.length;
    }
    return compareCodePoints(a.path.join("/"), b.path.join("/"));
  });

  // Only Ref targets get an ID, numbered in sorted order so an unchanged place packs identically.
  // Snapshot GUIDs are DebugIds, which change every session.
  const refTargets = new Set<string>();
  for (const item of snapshot) {
    for (const value of Object.values(item.properties ?? {})) {
      const target = getRefGuid(value);
      if (target) refTargets.add(target);
    }
  }
  const refIds = new Map<string, string>();
  for (const item of sorted) {
    if (refTargets.has(item.guid)) {
      refIds.set(item.guid, `ref-${refIds.size + 1}`);
    }
  }

  const editorCameraGuid = getRefGuid(
    snapshot.find((item) => item.className === "Workspace")?.properties
      ?.CurrentCamera,
  );

  let packedCount = 0;

  for (const item of sorted) {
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

    const properties = Object.entries(item.properties ?? {}).filter(
      ([key]) =>
        item.guid !== editorCameraGuid ||
        !EDITOR_CAMERA_VIEW_PROPERTIES.has(key),
    );
    if (properties.length > 0) {
      node.properties = canonicalizeEncodedValues(
        Object.fromEntries(
          properties.map(([key, value]) => [key, remapRef(value, refIds)]),
        ),
      );
    }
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
