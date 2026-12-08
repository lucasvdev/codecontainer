const VOLUME_SUFFIXES = ["docker", "oc-config", "oc-data", "oc-ssh"];

/** Volume nommé créé par codecontainer pour un sandbox OpenChamber. */
export function isCodeContainerVolume(name: string): boolean {
  if (!name.startsWith("container-")) return false;
  return VOLUME_SUFFIXES.some((suffix) => name.endsWith(`-${suffix}`));
}
