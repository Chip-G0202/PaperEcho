export function isSupportedNodeVersion(version = process.versions.node) {
  return /^(?:24|26)\.\d+\.\d+$/.test(version);
}
