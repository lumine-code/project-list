const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();

describe("project-list cache synchronization", () => {
  let main, list, cacheDir, cachePath;

  beforeEach(async (t) => {
    t.mock.method(lumine.window, "onDidReceive");
    main = (await lumine.packages.activatePackage("project-list")).mainModule;
    list = main.projectList;
    cacheDir = fs.realpathSync.native(temp.mkdirSync("project-list-cache-"));
    cachePath = path.join(cacheDir, "projects.json");
    const getCacheDirectoryPathResult = cacheDir;
    t.mock.method(list, "getCacheDirectoryPath", () => getCacheDirectoryPathResult);
    const getCachePathResult = cachePath;
    t.mock.method(list, "getCachePath", () => getCachePathResult);
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("project-list");
  });

  it("subscribes through the public window service", () => {
    const [eventName, callback] = lumine.window.onDidReceive.mock.calls.at(-1).arguments;
    assert.equal(eventName, "project-list:cache-updated");
    assert.equal(typeof callback, "function");
  });

  it("broadcasts a saved cache through the public window service", async (t) => {
    t.mock.method(lumine.window, "broadcast", async () => {});
    list.items = [];

    await list.saveCache();

    assert.ok(
      lumine.window.broadcast.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["project-list:cache-updated", list.cacheFingerprint]),
      ),
    );
  });

  it("saves the cache schema version alongside the complete project entries", async (t) => {
    t.mock.method(lumine.window, "broadcast", async () => {});
    const item = list.prepareItem({
      title: "Cached",
      tags: ["work"],
      paths: [cacheDir, path.join(cacheDir, "missing")],
    });
    list.items = [item];

    await list.saveCache();

    assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, "utf8")), {
      version: 1,
      items: [item],
    });
  });

  it("normalizes compatible cache entries before exposing them", () => {
    let cachedPath = `${cacheDir}${path.sep}.${path.sep}`;
    if (process.platform === "win32") {
      cachedPath = cachedPath.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
    }
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        version: 1,
        items: [
          {
            title: "Cached",
            tags: ["work"],
            paths: [cachedPath, cacheDir],
            text: "An obsolete search string",
          },
        ],
      }),
    );

    assert.equal(list.loadCache(), true);
    assert.deepEqual(list.items, [
      {
        title: "Cached",
        tags: ["work"],
        paths: [cacheDir + path.sep],
        text: "#work Cached",
      },
    ]);
    assert.equal(list.cacheFingerprint, list.getCacheFingerprint());
  });

  it("rejects the legacy array cache without replacing the current entries", () => {
    const currentItems = [{ title: "Current", paths: [cacheDir] }];
    list.items = currentItems;
    list.cacheFingerprint = "current";
    fs.writeFileSync(
      cachePath,
      JSON.stringify([{ title: "Legacy", paths: [path.join(cacheDir, "other")] }]),
    );

    assert.equal(list.loadCache(), false);
    assert.equal(list.items, currentItems);
    assert.equal(list.cacheFingerprint, "current");
  });

  it("rejects an unsupported cache version without replacing the current entries", () => {
    const currentItems = [{ title: "Current", paths: [cacheDir] }];
    list.items = currentItems;
    list.cacheFingerprint = "current";
    fs.writeFileSync(cachePath, JSON.stringify({ version: 2, items: [] }));

    assert.equal(list.loadCache(), false);
    assert.equal(list.items, currentItems);
    assert.equal(list.cacheFingerprint, "current");
  });

  it("rejects a compatible cache whose entries are not an array", () => {
    const currentItems = [{ title: "Current", paths: [cacheDir] }];
    list.items = currentItems;
    fs.writeFileSync(cachePath, JSON.stringify({ version: 1, items: {} }));

    assert.equal(list.loadCache(), false);
    assert.equal(list.items, currentItems);
  });
});
