import fs from "node:fs";
import path from "node:path";
import { promises as fsp } from "node:fs";
import { IPCServer } from "./ipc/server.js";
import { config } from "./config.js";
import { log } from "./util/log.js";
import { toStudioSource } from "./util/lineEndings.js";
import { compareCodePoints } from "./util/compare.js";
import { SnapshotBuilder } from "./snapshot.js";
import { RojoSnapshotBuilder } from "./snapshot/rojo/index.js";
import { generateGUID } from "./util/id.js";
import { linkParentGuids } from "./util/parentGuids.js";
import { confirmDestinationRoot } from "./util/serviceNames.js";
import {
  classifyScriptFileName,
  isScriptFileName,
  replaceSelfRequires,
  runContextProperties,
} from "./util/scriptFile.js";
import {
  applySourcemapProperties,
  buildInstancesFromSourcemap,
  findNodeForFilepath,
  loadSourcemapPropertyIndex,
} from "./sourcemap/propertyLoader.js";
import { reconcileWithFilesystem } from "./sourcemap/reconcileFilesystem.js";
import {
  findChildPackageDirs,
  findPackageFile,
  loadPackageFile,
} from "./packageFile.js";
import { findDefaultProjectFile } from "./rojoProject.js";
import type {
  InstanceData,
  PushConfig,
  PushConfigMessage,
  PushSnapshotMapping,
  RequestPushConfigMessage,
  StudioMessage,
} from "./ipc/messages.js";

interface PushOptions {
  source?: string;
  additionalSources?: readonly string[];
  destination?: string;
  destructive?: boolean;
  usePlaceConfig?: boolean;
  rojoMode?: boolean;
  rojoProjectFile?: string;
  applySourcemapProperties?: boolean;
  useSourcemapAsSource?: boolean;
  sourcemapPath?: string;
  /** Ask before pushing to a destination root that looks misspelled. */
  warn?: boolean;
}

/** Splits a destination on dots or slashes, dropping empty segments. */
export function parseDestination(input: string): string[] {
  return input
    .split(/[./\\]+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

export class PushCommand {
  private ipc: IPCServer;
  private options: PushOptions;
  private sourcemapPath: string;
  private sourcemapIndex: ReturnType<typeof loadSourcemapPropertyIndex>;
  private sourcemapIndexByPath: Map<
    string,
    ReturnType<typeof loadSourcemapPropertyIndex>
  >;

  constructor(options: PushOptions = {}) {
    this.options = options;
    this.sourcemapPath = path.resolve(
      options.sourcemapPath ?? config.sourcemapPath,
    );
    this.sourcemapIndex = loadSourcemapPropertyIndex(this.sourcemapPath);
    this.sourcemapIndexByPath = new Map([
      [
        this.sourcemapIndexKey(this.sourcemapPath, process.cwd()),
        this.sourcemapIndex,
      ],
    ]);
    this.ipc = new IPCServer(config.port, undefined, {
      requestSnapshotOnConnect: false,
    });
  }

  public async run(): Promise<void> {
    if (this.options.source && this.options.additionalSources?.length) {
      let mapping: PushSnapshotMapping;
      try {
        mapping = await this.buildMultiFileMapping([
          this.options.source,
          ...this.options.additionalSources,
        ]);
      } catch (error) {
        await this.ipc.close();
        throw error;
      }
      await this.sendPushSnapshots([mapping]);
      return;
    }

    if (this.options.rojoMode) {
      log.info(
        "Rojo compatibility mode: ignoring place config; destination becomes a prefix.",
      );
      const destSegments = this.options.destination
        ? this.parseDestination(this.options.destination)
        : [];
      const instances = await this.buildRojoInstances(
        destSegments,
        this.options.source,
      );
      if (!instances) {
        await this.ipc.close();
        throw new Error("Rojo compatibility push failed; nothing was pushed.");
      }
      linkParentGuids(instances);

      const snapshotMappings: PushSnapshotMapping[] = [
        {
          destination: destSegments,
          destructive: Boolean(this.options.destructive),
          instances,
        },
      ];

      await new Promise<void>((resolve) => {
        const sendSnapshot = () => {
          log.info("Handshake complete. Sending Rojo compatibility push...");
          this.ipc.send({ type: "pushSnapshot", mappings: snapshotMappings });
          setTimeout(async () => {
            await this.ipc.close();
            resolve();
          }, 200);
        };

        this.ipc.onConnection(() => {
          log.info("Studio connected. Waiting for handshake...");
        });

        this.ipc.onHandshake(sendSnapshot);
      });
      return;
    }

    const mappings = await this.collectMappings();
    if (!mappings || mappings.length === 0) {
      await this.ipc.close();
      throw new Error(
        "No push mappings available. Provide '--source' / '--destination' or place config.",
      );
    }

    log.info(`Building ${mappings.length} mapping(s) for push...`);

    const snapshotMappings: PushSnapshotMapping[] = [];

    for (const mapping of mappings) {
      const destSegments = mapping.destination;
      log.debug(
        `Processing push mapping: ${mapping.source} -> ${destSegments.join("/")}${
          mapping.destructive ? " (destructive)" : ""
        }${mapping.rojoMode ? " (Rojo mode)" : ""}${
          mapping.fromSourcemap
            ? ` (from sourcemap: ${mapping.fromSourcemap})`
            : ""
        }`,
      );

      if (mapping.rojoMode) {
        log.info(
          `Mapping source ${mapping.source} in Rojo compatibility mode.`,
        );
        const instances = await this.buildRojoInstances(
          destSegments,
          mapping.source,
        );
        if (!instances) continue;

        snapshotMappings.push({
          destination: destSegments,
          destructive: Boolean(mapping.destructive),
          instances,
        });
        continue;
      }

      const sourceCandidates = this.expandSourceCandidates(mapping.source);
      const candidatePath = sourceCandidates.find((candidate) =>
        fs.existsSync(candidate),
      );

      if (!candidatePath) {
        log.error(
          `Source path not found for push mapping. Tried: ${sourceCandidates.join(
            ", ",
          )}`,
        );
        continue;
      }

      const instances = await this.buildSourceInstances(
        candidatePath,
        destSegments,
        mapping,
      );
      if (!instances) continue;

      snapshotMappings.push({
        destination: destSegments,
        destructive: Boolean(mapping.destructive),
        instances,
      });
    }

    if (snapshotMappings.length === 0) {
      await this.ipc.close();
      throw new Error(
        "No push mappings could be prepared (missing source paths).",
      );
    }

    await this.sendPushSnapshots(snapshotMappings);
  }

  /**
   * Build all selected files before sending one mapping, so destructive push
   * clears the destination only once and a bad later source can't apply a partial push.
   */
  private async buildMultiFileMapping(
    sources: readonly string[],
  ): Promise<PushSnapshotMapping> {
    const destination = this.parseDestination(this.options.destination ?? "");
    if (destination.length === 0 || this.options.rojoMode) {
      throw new Error(
        "Multiple sources require --destination and native push mode.",
      );
    }

    const selectedFiles = sources.map((source) => {
      const candidate = this.expandSourceCandidates(source).find((file) =>
        fs.existsSync(file),
      );
      if (!candidate) throw new Error(`Source path not found: ${source}`);
      return {
        source,
        candidate,
        realPath: fs.realpathSync(candidate),
        isDirectory: fs.statSync(candidate).isDirectory(),
      };
    });

    const isInside = (directory: string, file: string) => {
      const relative = path.relative(directory, file);
      return (
        relative !== "" &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      );
    };
    // A selected folder, or a script's children folder, brings everything inside it.
    for (const { source, candidate, isDirectory } of selectedFiles) {
      const { childDir } = this.resolveScriptPair(candidate, isDirectory);
      if (!childDir) continue;
      const realChildDir = fs.realpathSync(childDir);
      const overlap = selectedFiles.find(
        (file) =>
          isInside(childDir, file.candidate) ||
          isInside(realChildDir, file.realPath),
      );
      if (overlap) {
        throw new Error(
          `Overlapping source paths: ${overlap.source} is already included by ${source}.`,
        );
      }
    }

    const instances: InstanceData[] = [];
    const paths = new Set<string>();
    const guids = new Set<string>();
    for (const { source, candidate } of selectedFiles) {
      const built = await this.buildSourceInstances(candidate, destination, {});
      if (!built?.length)
        throw new Error(`Could not prepare source: ${source}`);
      for (const instance of built) {
        const key = JSON.stringify(instance.path);
        if (paths.has(key)) {
          throw new Error(
            `Multiple sources map to the same Studio path: ${instance.path.join("/")}`,
          );
        }
        if (guids.has(instance.guid)) {
          throw new Error(
            `Multiple sources map to the same Studio GUID: ${instance.guid}`,
          );
        }
        paths.add(key);
        guids.add(instance.guid);
        instances.push(instance);
      }
    }
    return {
      destination,
      destructive: Boolean(this.options.destructive),
      instances,
    };
  }

  private async sendPushSnapshots(
    snapshotMappings: PushSnapshotMapping[],
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      const sendSnapshot = () => {
        log.info("Handshake complete. Sending push snapshot...");
        for (const mapping of snapshotMappings) {
          linkParentGuids(mapping.instances);
        }
        this.ipc.send({ type: "pushSnapshot", mappings: snapshotMappings });
        setTimeout(async () => {
          await this.ipc.close();
          resolve();
        }, 200);
      };

      this.ipc.onConnection(() => {
        log.info("Studio connected. Waiting for handshake...");
      });

      this.ipc.onHandshake(sendSnapshot);
    });
  }

  /**
   * Builds the instances for one push source, sending a folder of packages
   * through {@link buildPackageFolderInstances}.
   * @returns null if the source can't be pushed.
   */
  private async buildSourceInstances(
    candidatePath: string,
    destSegments: string[],
    mapping: { fromSourcemap?: string },
  ): Promise<InstanceData[] | null> {
    const packageDirs = findChildPackageDirs(candidatePath);
    if (packageDirs.length > 0) {
      return this.buildPackageFolderInstances(
        candidatePath,
        packageDirs,
        destSegments,
        mapping,
      );
    }
    return this.buildMappingInstances(candidatePath, destSegments, mapping);
  }

  /**
   * Builds the instances for one push source (a file, a folder or a package).
   * @returns null if the source can't be pushed.
   */
  private async buildMappingInstances(
    candidatePath: string,
    destSegments: string[],
    mapping: { fromSourcemap?: string },
  ): Promise<InstanceData[] | null> {
    const resolvedSource = this.resolvePackageSource(candidatePath, mapping);
    if (!resolvedSource) return null;

    const { sourcePath, sourcemapBaseDir } = resolvedSource;
    const mappingSourcemapPath = resolvedSource.sourcemapPath;

    let sourceStats: fs.Stats;
    try {
      sourceStats = await fsp.stat(sourcePath);
    } catch {
      log.error(`Could not read source path for push mapping: ${sourcePath}`);
      return null;
    }

    const isSourceDirectory = sourceStats.isDirectory();
    const isSourceFile = sourceStats.isFile();

    if (!isSourceDirectory && !isSourceFile) {
      log.error(
        `Source path must be a file or directory for push mapping: ${sourcePath}`,
      );
      return null;
    }

    const useFromSourcemap = Boolean(mappingSourcemapPath);

    // Azul keeps a script's descendants in a same-named sibling folder, so
    // pushing either half has to carry the other.
    const { scriptFile, childDir, instanceName } = this.resolveScriptPair(
      sourcePath,
      isSourceDirectory,
    );

    // Where the source's own instance lands in Studio (a script pair lands
    // under the destination whichever half was given; a plain folder's
    // contents go straight into it), plus the filesystem path whose basename
    // matches that instance's name (used to locate it in a sourcemap, since a
    // script file's name carries a .server/.client suffix).
    const containerPath = scriptFile
      ? [...destSegments, instanceName]
      : destSegments;
    const probePath = isSourceDirectory
      ? sourcePath
      : path.join(path.dirname(sourcePath), instanceName);

    let instances: InstanceData[] | null = null;

    if (useFromSourcemap) {
      instances = this.buildPushInstancesFromSourcemap(
        probePath,
        containerPath,
        mappingSourcemapPath!,
        scriptFile,
        sourcemapBaseDir,
      );

      if (!instances) {
        log.warn(
          `Could not derive sourcemap subtree for ${sourcePath}; falling back to filesystem snapshot.`,
        );
      } else {
        const fromFilesystem = await this.buildPushInstancesFromFilesystem(
          scriptFile,
          childDir,
          containerPath,
        );
        if (fromFilesystem) {
          instances = reconcileWithFilesystem(instances, fromFilesystem);
        }
      }
    }

    if (!instances) {
      instances = await this.buildPushInstancesFromFilesystem(
        scriptFile,
        childDir,
        containerPath,
      );

      if (!instances) {
        log.error(
          `Could not build push snapshot for source path: ${sourcePath}`,
        );
        return null;
      }

      if (this.options.applySourcemapProperties !== false) {
        applySourcemapProperties(
          instances,
          this.getSourcemapIndexForPath(
            mappingSourcemapPath ?? this.sourcemapPath,
            sourcemapBaseDir,
          ),
        );
      }
    }

    if (scriptFile && childDir) {
      log.debug(
        `Paired ${path.basename(scriptFile)} with sibling folder ${path.basename(childDir)}/ for ${containerPath.join("/")}`,
      );
    }

    log.success(
      `Prepared ${instances.length} instances from ${sourcePath} -> ${containerPath.join("/")}`,
    );

    return instances;
  }

  /**
   * Builds a folder of packages into one set of instances, each package under
   * `<destination>/<package folder name>` with its GUIDs namespaced by that name
   * so references can't cross packages. Loose files in the folder are pushed as
   * plain files.
   * @returns null if any package can't be pushed, so a destructive push never
   * wipes packages it couldn't rebuild.
   */
  private async buildPackageFolderInstances(
    folder: string,
    packageDirs: string[],
    destSegments: string[],
    mapping: { fromSourcemap?: string },
  ): Promise<InstanceData[] | null> {
    if (this.isSyncDir(folder, process.cwd())) return null;

    log.info(`Found ${packageDirs.length} package(s) in ${folder}`);

    const instances: InstanceData[] = [];
    for (const packageDir of packageDirs) {
      const name = path.basename(packageDir);
      const built = await this.buildMappingInstances(
        packageDir,
        [...destSegments, name],
        mapping,
      );
      if (!built) {
        log.error(
          `Skipping push of ${folder}: package ${name} could not be built.`,
        );
        return null;
      }
      instances.push(...this.namespaceGuids(built, name));
    }

    const loose = await new SnapshotBuilder({
      sourceDir: folder,
      destPrefix: destSegments,
      skipSymlinks: true,
      skipDirs: new Set(packageDirs),
    }).build();

    if (loose.length > 0) {
      log.warn(
        `${folder} contains ${loose.length} instance(s) outside of a package; pushing them as plain files.`,
      );
      if (this.options.applySourcemapProperties !== false) {
        applySourcemapProperties(
          loose,
          this.getSourcemapIndexForPath(
            this.resolveMappingSourcemapPath(mapping) ?? this.sourcemapPath,
          ),
        );
      }
      instances.push(...loose);
    }

    instances.sort((a, b) => a.path.length - b.path.length);
    return instances;
  }

  /**
   * Prefixes every GUID in `instances` (including Ref property targets) with
   * `namespace`.
   */
  private namespaceGuids(
    instances: InstanceData[],
    namespace: string,
  ): InstanceData[] {
    const ns = (guid: string) => `${namespace}:${guid}`;

    const namespaceRef = (value: unknown): unknown => {
      if (!value || typeof value !== "object") return value;
      const record = value as Record<string, unknown>;
      const ref = record.Ref as { guid?: unknown } | undefined;

      if (ref && typeof ref.guid === "string") {
        return { ...record, Ref: { ...ref, guid: ns(ref.guid) } };
      }
      if (record.type === "Ref" && typeof record.value === "string") {
        return { ...record, value: ns(record.value) };
      }
      return value;
    };

    return instances.map((instance) => ({
      ...instance,
      guid: ns(instance.guid),
      parentGuid:
        instance.parentGuid && instance.parentGuid !== "root"
          ? ns(instance.parentGuid)
          : instance.parentGuid,
      properties: instance.properties
        ? Object.fromEntries(
            Object.entries(instance.properties).map(([key, value]) => [
              key,
              namespaceRef(value),
            ]),
          )
        : instance.properties,
    }));
  }

  /**
   * Azul stores a script's descendants in a same-named sibling folder
   * (`UI.client.luau` + `UI/`). Given either half, resolves both so a push of
   * one carries the other.
   */
  private resolveScriptPair(
    sourcePath: string,
    isDirectory: boolean,
  ): {
    scriptFile: string | null;
    childDir: string | null;
    instanceName: string;
  } {
    if (isDirectory) {
      const folderName = path.basename(sourcePath);
      const parentDir = path.dirname(sourcePath);

      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(parentDir, { withFileTypes: true });
      } catch {
        // Unreadable parent: treat the directory as a plain Folder push.
      }

      const match = entries.find(
        (entry) =>
          entry.isFile() &&
          isScriptFileName(entry.name) &&
          classifyScriptFileName(entry.name, {
            stripDisambiguationSuffix: true,
          }).scriptName === folderName,
      );

      return {
        scriptFile: match ? path.join(parentDir, match.name) : null,
        childDir: sourcePath,
        instanceName: folderName,
      };
    }

    const { scriptName } = classifyScriptFileName(path.basename(sourcePath), {
      stripDisambiguationSuffix: true,
    });
    const childDir = path.join(path.dirname(sourcePath), scriptName);

    return {
      scriptFile: sourcePath,
      childDir:
        fs.existsSync(childDir) && fs.statSync(childDir).isDirectory()
          ? childDir
          : null,
      instanceName: scriptName,
    };
  }

  /**
   * Builds a push subtree from disk: the container script (if the source has
   * one) plus everything in its children folder, rooted at `containerPath`.
   */
  private async buildPushInstancesFromFilesystem(
    scriptFile: string | null,
    childDir: string | null,
    containerPath: string[],
  ): Promise<InstanceData[] | null> {
    const instances: InstanceData[] = [];

    if (scriptFile) {
      const container = await this.buildPushInstancesFromFile(
        scriptFile,
        containerPath,
      );
      if (!container) return null;
      instances.push(...container);
    }

    if (childDir) {
      const builder = new SnapshotBuilder({
        sourceDir: childDir,
        destPrefix: containerPath,
        skipSymlinks: true,
      });
      instances.push(...(await builder.build()));
    }

    instances.sort((a, b) => a.path.length - b.path.length);
    return instances;
  }

  /**
   * Builds the instance for a single script file, placed at an explicit Studio
   * path (the last segment names the instance).
   */
  private async buildPushInstancesFromFile(
    sourceFile: string,
    instancePath: string[],
  ): Promise<InstanceData[] | null> {
    const fileName = path.basename(sourceFile);

    if (!isScriptFileName(fileName)) {
      log.error(
        `Source file is not a .lua/.luau script and cannot be pushed directly: ${sourceFile}`,
      );
      return null;
    }

    const { className, scriptName, runContext } = classifyScriptFileName(
      fileName,
      { stripDisambiguationSuffix: true },
    );

    // The instance name is the last segment of the destination path, or the script's name if the path is empty.
    const instanceName = instancePath[instancePath.length - 1] ?? scriptName;
    const source = replaceSelfRequires(
      instanceName,
      toStudioSource(await fsp.readFile(sourceFile, "utf-8")),
    );

    // Get the sourcemap node for this file, if it exists, so we can pull properties/attributes/tags from it
    const sourcemapIndex = this.getSourcemapIndexForPath(this.sourcemapPath);
    const node = findNodeForFilepath(sourceFile, sourcemapIndex);
    const fileProperties = runContextProperties(runContext);

    return [
      {
        guid: node?.guid ?? generateGUID(),
        className,
        name: instanceName,
        path: instancePath,
        source,
        properties: fileProperties
          ? { ...fileProperties, ...node?.properties }
          : node?.properties,
        attributes: node?.attributes,
        tags: node?.tags,
      },
    ];
  }

  private async buildRojoInstances(
    destSegments: string[],
    sourceOverride?: string,
  ): Promise<InstanceData[] | null> {
    const sourceRootOpt = sourceOverride ?? this.options.source;

    const packageFile = findPackageFile(sourceRootOpt ?? process.cwd());
    if (packageFile) {
      log.warn(
        `${packageFile} makes this an Azul package. Push it without --rojo to use the package file instead of its Rojo project.`,
      );
    }

    const projectFiles = await this.resolveRojoProjectFiles(sourceRootOpt);
    if (projectFiles.length === 0) {
      if (!sourceRootOpt) {
        log.error(
          "Rojo compatibility mode could not find default.project.json. Provide --rojo-project or point --source to a folder that contains one.",
        );
        return null;
      }

      const sourceRoot = path.resolve(process.cwd(), sourceRootOpt);
      if (!fs.existsSync(sourceRoot)) {
        log.error(
          `Source path not found for Rojo compatibility mode: ${sourceRoot}`,
        );
        return null;
      }

      log.warn(
        "No default.project.json found; falling back to loose script import with Rojo-style init module handling.",
      );

      const loose = await new RojoSnapshotBuilder({
        cwd: process.cwd(),
      }).buildLoose(sourceRoot, destSegments);

      log.info(
        `Rojo compatibility imported ${loose.length} loose instance(s) without a project JSON from ${sourceRoot}`,
      );

      if (loose.length === 0) {
        log.warn(
          `Rojo compatibility fallback found no scripts under ${sourceRoot}.`,
        );
      }

      return this.dedupeRojoInstances(loose);
    }

    const allInstances: InstanceData[] = [];
    const projectDirs = new Set<string>();

    for (const projectFile of projectFiles) {
      // If a source root was provided, include the relative path from that root to the project file's folder
      let relativeSegments: string[] = [];
      if (sourceRootOpt) {
        const sourceRoot = path.resolve(process.cwd(), sourceRootOpt);
        const projectDir = path.dirname(projectFile);
        projectDirs.add(projectDir);
        const rel = path.relative(sourceRoot, projectDir).replace(/\\/g, "/");
        if (rel && !rel.startsWith("..")) {
          relativeSegments = rel.split("/").filter(Boolean);
        }
      }

      const effectivePrefix = [...destSegments, ...relativeSegments];

      const builder = new RojoSnapshotBuilder({
        projectFile,
        cwd: process.cwd(),
        destPrefix: effectivePrefix,
      });

      log.info(`Preparing Rojo compatibility push from ${projectFile}`);

      try {
        const built = await builder.build();
        allInstances.push(...built);
      } catch (error) {
        log.error(`${error}`);
        return null;
      }
    }

    // Emit loose scripts not covered by a Rojo project (e.g., cmdr.lua, janitor.lua, Promise.lua)
    if (sourceRootOpt) {
      const sourceRoot = path.resolve(process.cwd(), sourceRootOpt);

      const loose = await new RojoSnapshotBuilder({
        cwd: process.cwd(),
      }).buildLoose(sourceRoot, destSegments, {
        skipDirs: projectDirs,
        existing: allInstances,
      });
      allInstances.push(...loose);

      if (loose.length > 0) {
        log.info(
          `Rojo compatibility imported ${loose.length} loose instance(s) not covered by default.project.json files.`,
        );
      }
    }

    if (allInstances.length === 0) {
      log.warn(
        "Rojo compatibility build produced 0 instances. Check project paths and ignores.",
      );
    }

    return this.dedupeRojoInstances(allInstances);
  }

  private dedupeRojoInstances(instances: InstanceData[]): InstanceData[] {
    const byKey = new Map<string, InstanceData>();

    for (const instance of instances) {
      // Keyed by path alone: one Studio path holds one instance, so a Folder
      // and a script landing on the same path are a collision, not two entries.
      const key = instance.path.join("/");
      const existing = byKey.get(key);

      if (!existing) {
        byKey.set(key, instance);
        continue;
      }

      const existingIsFolder = existing.className === "Folder";
      const incomingIsFolder = instance.className === "Folder";

      if (existingIsFolder && !incomingIsFolder) {
        byKey.set(key, instance);
        continue;
      }

      if (!existingIsFolder && incomingIsFolder) {
        continue;
      }

      const existingIsScript = this.isScriptClassName(existing.className);
      const incomingIsScript = this.isScriptClassName(instance.className);

      if (existingIsScript && incomingIsScript) {
        if (existing.className !== instance.className) {
          log.warn(
            `Rojo push dedupe: conflicting class at ${key} (${existing.className} vs ${instance.className}); keeping first occurrence.`,
          );
        } else if (
          typeof existing.source === "string" &&
          typeof instance.source === "string" &&
          existing.source !== instance.source
        ) {
          log.warn(
            `Rojo push dedupe: conflicting script content at ${key} (${instance.className}); keeping first occurrence.`,
          );
        }
      }
    }

    const deduped = [...byKey.values()];
    deduped.sort((a, b) => {
      if (a.path.length !== b.path.length) {
        return a.path.length - b.path.length;
      }
      return compareCodePoints(a.path.join("/"), b.path.join("/"));
    });

    if (deduped.length !== instances.length) {
      log.debug(
        `Rojo push dedupe removed ${instances.length - deduped.length} duplicate instance(s).`,
      );
    }

    return deduped;
  }

  private isScriptClassName(className: string): boolean {
    return (
      className === "Script" ||
      className === "LocalScript" ||
      className === "ModuleScript"
    );
  }

  /**
   * Determines push mappings to use based on CLI options and/or place config from Studio.
   * Priority:
   * 1. CLI-provided source/destination
   * 2. Place config provided by Studio (if --use-place-config is not false)
   * @returns
   */
  private async collectMappings(): Promise<PushConfig["mappings"] | null> {
    // CLI-provided mapping takes priority
    if (this.options.source && this.options.destination) {
      const destSegments = this.parseDestination(this.options.destination);
      if (destSegments.length === 0) {
        log.error(
          "Destination must be a dot-separated path (e.g., ReplicatedStorage.Packages)",
        );
        return null;
      }
      return [
        {
          source: this.options.source,
          destination: destSegments,
          destructive: Boolean(this.options.destructive),
        },
      ];
    }

    if (this.options.usePlaceConfig === false) {
      return null;
    }

    log.info(
      "No source/destination provided. Requesting push config from Studio... (ServerStorage.Azul.Config)",
    );
    const config = await this.waitForPushConfig();
    if (!config) {
      return null;
    }

    log.debug("Received push config from Studio.", config);

    const sanitizedMappings = config.mappings?.filter((m) =>
      Boolean(m && m.source && m.destination && m.destination.length > 0),
    );

    if (!sanitizedMappings || sanitizedMappings.length === 0) {
      log.error("Received push config, but no valid mappings were found.");
      return null;
    }

    for (const mapping of sanitizedMappings) {
      mapping.destination = await confirmDestinationRoot(
        mapping.destination,
        Boolean(this.options.warn),
      );
    }

    return sanitizedMappings.map((m) => ({
      source: m.source,
      destination: m.destination,
      destructive: Boolean(m.destructive),
      rojoMode: Boolean(m.rojoMode),
      fromSourcemap:
        typeof m.fromSourcemap === "string" && m.fromSourcemap.trim().length > 0
          ? m.fromSourcemap
          : undefined,
    }));
  }

  /**
   * Parses a destination string into path segments, trimming whitespace and ignoring empty segments.
   * Accepts dot, forward slash, or backslash as separators for user convenience.
   * @param input
   * @returns
   */
  private parseDestination(input: string): string[] {
    return parseDestination(input);
  }

  /**
   * Builds instances for a push mapping using a specified sourcemap as the source of truth.
   * @param sourceDir
   * @param destSegments
   * @param sourcemapPath
   * @returns
   */
  /**
   * Builds a push subtree from a sourcemap. `probePath` is the filesystem path
   * whose basename matches the subtree root's instance name; `scriptFile`, when
   * present, pins that root exactly via the sourcemap's filePaths and makes the
   * root itself part of the push (it carries the class and source a plain
   * destination folder would lose).
   */
  private buildPushInstancesFromSourcemap(
    probePath: string,
    containerPath: string[],
    sourcemapPath: string,
    scriptFile: string | null,
    baseDir = process.cwd(),
  ): InstanceData[] | null {
    const all = buildInstancesFromSourcemap(sourcemapPath, baseDir);
    if (!all || all.length === 0) {
      return null;
    }

    const sourcePrefix =
      this.inferSourcePrefixFromScript(scriptFile, all) ??
      this.inferSourcePrefixFromPath(probePath, all);

    if (!sourcePrefix || sourcePrefix.length === 0) {
      return null;
    }

    const includeRoot = Boolean(scriptFile);
    const rebased = all
      .filter(
        (instance) =>
          this.pathStartsWith(instance.path, sourcePrefix) &&
          (includeRoot || instance.path.length > sourcePrefix.length),
      )
      .map((instance) => {
        const rebasedPath = [
          ...containerPath,
          ...instance.path.slice(sourcePrefix.length),
        ];
        const name = rebasedPath[rebasedPath.length - 1];
        return {
          ...instance,
          name,
          path: rebasedPath,
          source: instance.source
            ? replaceSelfRequires(name, instance.source) // Rewrite @self requires against the new instance name
            : instance.source,
        };
      });

    if (rebased.length === 0) {
      return null;
    }

    log.debug(
      `Mapped ${rebased.length} instance(s) from sourcemap subtree "${sourcePrefix.join("/")}" to destination "${containerPath.join("/")}".`,
    );

    rebased.sort((a, b) => a.path.length - b.path.length);
    return rebased;
  }

  /**
   * Locates the instance built from `scriptFile` by its file path, which is
   * exact, unlike matching a folder path against instance names.
   */
  private inferSourcePrefixFromScript(
    scriptFile: string | null,
    instances: InstanceData[],
  ): string[] | null {
    if (!scriptFile) return null;

    const resolved = path.resolve(scriptFile);
    return (
      instances.find((instance) => instance.filePath === resolved)?.path ?? null
    );
  }

  /**
   * Swaps a package source for its `packageRoot` and fills in the package's
   * sourcemap unless the CLI or mapping already chose one.
   * @returns null if the package file is invalid or the source is a whole sync directory.
   */
  private resolvePackageSource(
    sourcePath: string,
    mapping: { fromSourcemap?: string },
  ): {
    sourcePath: string;
    sourcemapPath: string | null;
    sourcemapBaseDir: string;
  } | null {
    const sourcemapPath = this.resolveMappingSourcemapPath(mapping);
    const packageFile = findPackageFile(sourcePath);

    if (!packageFile) {
      if (this.isSyncDir(sourcePath, process.cwd())) return null;
      return { sourcePath, sourcemapPath, sourcemapBaseDir: process.cwd() };
    }

    let pkg: ReturnType<typeof loadPackageFile>;
    try {
      pkg = loadPackageFile(packageFile);
    } catch (error) {
      log.error((error as Error).message);
      return null;
    }

    if (!fs.existsSync(pkg.root)) {
      log.error(
        `packageRoot does not exist: ${pkg.root} (from ${packageFile})`,
      );
      return null;
    }

    if (
      this.isSyncDir(pkg.root, pkg.dir) ||
      this.isSyncDir(pkg.root, process.cwd())
    ) {
      return null;
    }

    log.info(`Using package file ${packageFile}`);

    if (sourcemapPath || !pkg.sourcemap) {
      return {
        sourcePath: pkg.root,
        sourcemapPath,
        sourcemapBaseDir: process.cwd(),
      };
    }

    return {
      sourcePath: pkg.root,
      sourcemapPath: pkg.sourcemap,
      sourcemapBaseDir: pkg.dir,
    };
  }

  /**
   * Whether `sourcePath` is the sync directory of the project at `projectDir`,
   * logging an error if so.
   */
  private isSyncDir(sourcePath: string, projectDir: string): boolean {
    if (path.resolve(sourcePath) !== path.resolve(projectDir, config.syncDir)) {
      return false;
    }

    log.error(
      `Attempted to push the sync directory itself (${sourcePath}) instead of a source folder or script. To mount full projects, use "azul build" instead!`,
    );
    return true;
  }

  private resolveMappingSourcemapPath(mapping: {
    fromSourcemap?: string;
  }): string | null {
    if (this.options.useSourcemapAsSource) {
      return this.sourcemapPath;
    }

    if (
      typeof mapping.fromSourcemap === "string" &&
      mapping.fromSourcemap.trim().length > 0
    ) {
      return path.resolve(process.cwd(), mapping.fromSourcemap);
    }

    return null;
  }

  /**
   * Retrieves the property index for a given sourcemap path, loading it if necessary.
   * @param sourcemapPath The file path to the sourcemap to load the index for.
   * @param baseDir Directory the sourcemap's `filePaths` are relative to.
   * @returns The property index for the specified sourcemap.
   */
  private getSourcemapIndexForPath(
    sourcemapPath: string,
    baseDir = process.cwd(),
  ): ReturnType<typeof loadSourcemapPropertyIndex> {
    const key = this.sourcemapIndexKey(sourcemapPath, baseDir);
    const existing = this.sourcemapIndexByPath.get(key);
    if (existing) {
      return existing;
    }

    const loaded = loadSourcemapPropertyIndex(sourcemapPath, baseDir);
    this.sourcemapIndexByPath.set(key, loaded);
    return loaded;
  }

  private sourcemapIndexKey(sourcemapPath: string, baseDir: string): string {
    return JSON.stringify([path.resolve(sourcemapPath), path.resolve(baseDir)]);
  }

  private inferSourcePrefixFromPath(
    sourceDir: string,
    instances: InstanceData[],
  ): string[] | null {
    const normalized = path
      .resolve(sourceDir)
      .replace(/\\/g, "/")
      .split("/")
      .filter(Boolean);

    let best: string[] | null = null;
    for (let start = 0; start < normalized.length; start++) {
      const candidate = normalized.slice(start);
      if (candidate.length === 0) continue;

      const matches = instances.some((instance) =>
        this.pathStartsWith(instance.path, candidate),
      );

      if (!matches) continue;

      if (!best || candidate.length > best.length) {
        best = candidate;
      }
    }

    return best;
  }

  private pathStartsWith(pathSegments: string[], prefix: string[]): boolean {
    if (prefix.length > pathSegments.length) return false;

    for (let index = 0; index < prefix.length; index++) {
      if (pathSegments[index] !== prefix[index]) return false;
    }

    return true;
  }

  private async resolveRojoProjectFiles(
    sourceOverride?: string,
  ): Promise<string[]> {
    const cwd = process.cwd();
    const results = new Set<string>();

    const add = (p: string) => {
      const abs = path.resolve(cwd, p);
      if (fs.existsSync(abs)) {
        results.add(abs);
      }
    };

    if (this.options.rojoProjectFile) {
      add(this.options.rojoProjectFile);
      return [...results];
    }

    const sourceRootOpt = sourceOverride ?? this.options.source;

    // If a source root is provided, only search within it (and its nested projects).
    if (sourceRootOpt) {
      const srcRoot = path.resolve(cwd, sourceRootOpt);
      if (!fs.existsSync(srcRoot)) {
        log.warn(`--source path does not exist: ${srcRoot}`);
        return [];
      }

      const direct = findDefaultProjectFile(srcRoot);
      if (direct) {
        results.add(direct);
      }

      const foundInSource = await this.findProjectJsons(srcRoot, 6);
      for (const f of foundInSource) {
        results.add(f);
      }

      return [...results];
    }

    // No source root: search at workspace root (previous behavior).
    const rootDirect = findDefaultProjectFile(cwd);
    if (rootDirect) {
      results.add(rootDirect);
    }

    const found = await this.findProjectJsons(cwd, 3);
    for (const f of found) {
      results.add(f);
    }

    return [...results];
  }

  /**
   * Breadth-first search for every folder's default project file under a root.
   * Skips common vendor/ignored folders.
   */
  private async findProjectJsons(
    root: string,
    maxDepth: number,
  ): Promise<string[]> {
    const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
    const found: string[] = [];
    const FOLDERS_TO_SKIP = new Set(["node_modules", ".git", "dist", "sync"]);

    while (queue.length > 0) {
      const { dir, depth } = queue.shift()!;
      if (depth > maxDepth) continue;

      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      // Deterministic order
      entries.sort((a, b) => compareCodePoints(a.name, b.name));

      const projectFile = findDefaultProjectFile(dir);
      if (projectFile) {
        found.push(projectFile);
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (FOLDERS_TO_SKIP.has(entry.name)) continue;
        queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      }
    }

    return found;
  }

  /**
   * Normalize source path strings from config, preferring the raw value but
   * attempting obvious fixes (e.g., accidental leading '.' before a folder).
   */
  private expandSourceCandidates(source: string): string[] {
    const candidates: string[] = [];
    const cwd = process.cwd();

    const add = (p: string) => {
      const abs = path.resolve(cwd, p);
      if (!candidates.includes(abs)) {
        candidates.push(abs);
      }
    };

    add(source);

    // If someone wrote ".Packages" by mistake, try "Packages"
    if (source.startsWith(".")) {
      const trimmedDot = source.replace(/^\.*/, "");
      if (trimmedDot) add(trimmedDot);
    }

    // If someone prefixed with ./ or .\, resolve both forms
    if (source.startsWith("./") || source.startsWith(".\\")) {
      add(source.slice(2));
    }

    return candidates;
  }

  private async waitForPushConfig(): Promise<PushConfig | null> {
    return new Promise<PushConfig | null>((resolve) => {
      let resolved = false;

      const timeout = setTimeout(() => {
        if (!resolved) {
          log.warn("Timed out waiting for push config from Studio.");
          resolved = true;
          resolve(null);
        }
      }, 8000);

      this.ipc.onMessage((message: StudioMessage) => {
        if (message.type === "pushConfig") {
          const pushConfig = (message as PushConfigMessage).config;

          clearTimeout(timeout);
          if (!resolved) {
            resolved = true;
            resolve(pushConfig);
          }
        }
      });

      // Ask the plugin to send config after connection
      this.ipc.onConnection(() => {
        log.info("Studio connected. Waiting for handshake...");
      });

      this.ipc.onHandshake(() => {
        const request: RequestPushConfigMessage = { type: "requestPushConfig" };
        this.ipc.send(request);
      });
    });
  }
}
