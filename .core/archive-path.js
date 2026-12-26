const path = require("node:path");

// Both callers pass decoded paths. Containment is lexical so configured
// symlinks and junctions inside the archive continue to work.
function resolveUnderRoot(root, decodedPath, paths = path) {
  if (typeof decodedPath !== "string" || decodedPath.includes("\0")) return null;
  const relativePath = decodedPath.replace(/^\/+/, "");
  if (paths.sep === "\\" && (
    /[\\:]/.test(relativePath) ||
    relativePath.split("/").some((part) => part !== "." && part !== ".." && /[. ]$/.test(part))
  )) return null;

  const rootPath = paths.resolve(root);
  const candidate = paths.resolve(rootPath, relativePath);
  const relative = paths.relative(rootPath, candidate);
  if (relative === ".." || relative.startsWith(".." + paths.sep) || paths.isAbsolute(relative)) {
    return null;
  }
  return candidate;
}

module.exports = { resolveUnderRoot };
