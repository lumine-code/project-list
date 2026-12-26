const fs = require("node:fs");
const path = require("node:path");

const MAX_IDENTITY_LOOKUPS = 16;

// Windows reads both `\` and `/` as separators; POSIX reads a backslash as an
// ordinary character in a filename, so only `/` may be rewritten there.
const WINDOWS_SEPARATORS = path.sep === "\\";
const TRAILING_SEPARATOR = WINDOWS_SEPARATORS ? /[\\/]+$/ : /\/+$/;

// Native normalize already accepts mixed separators on Windows and leaves
// POSIX backslashes intact. Avoid splitting every scan result into components.
const normalizeSeparators = (aPath) => {
  let normalized = path.normalize(aPath);
  if (WINDOWS_SEPARATORS)
    normalized = normalized.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
  const root = path.parse(normalized).root;
  const trimmed = normalized.replace(TRAILING_SEPARATOR, "");
  return trimmed.length < root.length ? root : trimmed;
};

const withTrailingSeparator = (aPath) => {
  const normalized = normalizeSeparators(aPath);
  return normalized.endsWith(path.sep) ? normalized : normalized + path.sep;
};

function directoryIdentity(normalized, stat) {
  if (
    stat?.isDirectory() &&
    typeof stat.dev === "bigint" &&
    typeof stat.ino === "bigint" &&
    stat.ino !== 0n
  )
    return `directory:${stat.dev}:${stat.ino}`;
  // Missing or unavailable roots retain exact spelling. Folding an unknown
  // identity could merge distinct case-sensitive Windows directories.
  return `path:${normalized}`;
}

function sameRoots(paths, expected, identify) {
  if (paths.length < expected.size) return false;
  const found = new Set();
  for (const root of paths) {
    const key = identify(root);
    if (!expected.has(key)) return false;
    found.add(key);
  }
  return found.size === expected.size;
}

// Config and cache items have already been normalized by prepareItem. Resolve
// physical aliases lazily and share in-flight lookups across nearby candidates.
async function matchWindowsProject(items, paths, signal) {
  const identities = new Map();
  const identity = (root) => {
    signal.throwIfAborted();
    if (!identities.has(root)) {
      identities.set(
        root,
        fs.promises.stat(root, { bigint: true }).then(
          (stat) => directoryIdentity(root, stat),
          () => directoryIdentity(root),
        ),
      );
    }
    return identities.get(root);
  };
  const active = new Set();
  for (const root of paths) active.add(await identity(root));
  const candidate = async (item) => {
    if (item.paths.length < active.size) return;
    const found = new Set();
    for (const root of item.paths) {
      const key = await identity(root);
      if (!active.has(key)) return;
      found.add(key);
    }
    if (found.size === active.size) return item;
  };
  for (let i = 0; i < items.length; i += MAX_IDENTITY_LOOKUPS) {
    const pending = [];
    for (let j = i; j < Math.min(items.length, i + MAX_IDENTITY_LOOKUPS); j++) {
      pending.push(candidate(items[j]));
    }
    // Promise.all retains catalogue order even when aliases resolve out of order.
    const match = (await Promise.all(pending)).find(Boolean);
    if (match) return match;
  }
  return null;
}

function matchProject(items, projectPaths, signal) {
  if (!items?.length) return null;
  const paths = new Set(projectPaths.map(withTrailingSeparator));
  if (!paths.size) return items.find((item) => !item.paths.length) ?? null;
  if (!WINDOWS_SEPARATORS)
    return items.find((item) => sameRoots(item.paths, paths, withTrailingSeparator)) ?? null;
  if (sameRoots(items[0].paths, paths, withTrailingSeparator)) return items[0];
  if (signal) return matchWindowsProject(items, paths, signal);

  // A folder change outside a load updates the synchronous service immediately.
  const identities = new Map();
  const rootKey = (rootPath) => {
    const normalized = withTrailingSeparator(rootPath);
    if (!identities.has(normalized)) {
      let stat;
      try {
        stat = fs.statSync(normalized, { bigint: true });
      } catch {
        // Use the exact path when the folder is unavailable.
      }
      identities.set(normalized, directoryIdentity(normalized, stat));
    }
    return identities.get(normalized);
  };
  const active = new Set([...paths].map(rootKey));
  return items.find((item) => sameRoots(item.paths, active, rootKey)) ?? null;
}

module.exports = { normalizeSeparators, withTrailingSeparator, matchProject };
