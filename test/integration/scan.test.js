const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();

const scanHandler = require("../../lib/scan");

function buildFixture() {
  const dir = fs.realpathSync.native(temp.mkdirSync("project-list-scan-"));
  fs.mkdirSync(path.join(dir, "alpha"));
  fs.mkdirSync(path.join(dir, "beta"));
  fs.mkdirSync(path.join(dir, "beta", "nested"));
  fs.writeFileSync(path.join(dir, "loose.txt"), "not a project\n");
  return dir;
}

// `scan` is a Task handler: it emits `project-list:entries` and takes no
// completion callback. Drive it directly so the test exercises the real walk.
function run(dirPath, scanList) {
  let collected = [];
  const originalEmit = global.emit;
  global.emit = (event, entries) => {
    if (event === "project-list:entries") collected = entries;
  };
  try {
    scanHandler(dirPath, scanList);
  } finally {
    global.emit = originalEmit;
  }
  return collected;
}

describe("project-list scan handler", () => {
  let dir;

  beforeEach(() => {
    dir = buildFixture();
  });

  it("lists the directories one level down", () => {
    const entries = run(dir, "*/").sort();

    assert.deepEqual(entries, ["alpha", "beta"]);
  });

  it("never lists files", () => {
    const entries = run(dir, "*");

    assert.ok(!entries.includes("loose.txt"));
  });

  it("returns entries without a trailing separator", () => {
    for (const entry of run(dir, "*/")) {
      assert.doesNotMatch(entry, /[\\/]$/);
    }
  });

  it("follows a deeper pattern", () => {
    assert.deepEqual(run(dir, "beta/*/"), ["beta/nested"]);
  });

  it("does not expand matched directories recursively", () => {
    assert.deepEqual(run(dir, "bet?"), ["beta"]);
  });

  it("returns nothing when the pattern matches no directory", () => {
    assert.deepEqual(run(dir, "gamma/*/"), []);
  });
});
