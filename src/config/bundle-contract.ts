export const HUB_RESOURCE_PATH = ".carniceria/hub.yml";
export const WORKFLOW_DIRECTORY = ".carniceria/workflows";
export const WORKFLOW_PARTIAL_DIRECTORY = `${WORKFLOW_DIRECTORY}/partials`;

export interface HubBundleFile {
  path: string;
  content: string;
}

export function compareBundlePaths(
  left: Pick<HubBundleFile, "path">,
  right: Pick<HubBundleFile, "path">,
): number {
  if (left.path < right.path) return -1;
  if (left.path > right.path) return 1;
  return 0;
}

/** Read deployed repositories and stored partials from before the rename. */
export function canonicalBundlePath(path: string): string {
  return path.startsWith(".paseo/") ? ".carniceria/" + path.slice(".paseo/".length) : path;
}
