import type { InstanceData } from "../ipc/messages.js";

/**
 * Points each instance without a `parentGuid` at the payload instance on its
 * parent path, so Studio parents it to whatever that instance resolved to
 * instead of the first same-named child on the path. These GUIDs only link
 * instances within one payload. Paths held by more than one instance are
 * ambiguous and stay resolved by path.
 *
 * Sorts parents before children, since Studio resolves a `parentGuid` only
 * once the parent has been applied.
 */
export function linkParentGuids(instances: InstanceData[]): void {
  const guidByPath = new Map<string, string | null>();
  for (const instance of instances) {
    const key = JSON.stringify(instance.path);
    guidByPath.set(key, guidByPath.has(key) ? null : instance.guid);
  }

  for (const instance of instances) {
    if (instance.parentGuid) continue;
    const parentKey = JSON.stringify(instance.path.slice(0, -1));
    const parentGuid = guidByPath.get(parentKey);
    if (parentGuid) instance.parentGuid = parentGuid;
  }

  instances.sort((a, b) => a.path.length - b.path.length);
}
