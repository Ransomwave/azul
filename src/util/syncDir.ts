import { normalize, dirname, relative, resolve } from "node:path";

/** Whether `directory` is inside a project's sync folder, where Azul would nest another one. */
export function isInsideSyncDir(directory: string, syncDir: string): boolean {
  if (normalize(syncDir) === ".") return false;

  // `sync` climbs one folder up to the project root, `generated/sync` climbs two
  const pathToProjectRoot = relative(resolve(syncDir), resolve("."));
  for (let current = directory; ; current = dirname(current)) {
    const projectRoot = resolve(current, pathToProjectRoot);
    if (relative(current, resolve(projectRoot, syncDir)) === "") return true;
    if (dirname(current) === current) return false;
  }
}
