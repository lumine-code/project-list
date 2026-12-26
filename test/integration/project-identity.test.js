const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();

describe("project-list structural and root identity", () => {
  let list, directory, firstPath, secondPath;

  beforeEach(async () => {
    directory = fs.realpathSync.native(temp.mkdirSync("project-identity-"));
    firstPath = path.join(directory, "first");
    secondPath = path.join(directory, "second");
    fs.mkdirSync(firstPath);
    fs.mkdirSync(secondPath);
    list = (await lumine.packages.activatePackage("project-list")).mainModule.projectList;
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("project-list");
  });

  function entries() {
    const ordinary = list.prepareItem({ title: "Alpha", paths: [firstPath, secondPath] });
    const multiline = list.prepareItem({
      title: `Alpha\n${ordinary.paths[0]}`,
      paths: [secondPath],
    });
    return [ordinary, multiline];
  }

  it("keeps delimiter-containing title/root tuples distinct in the actual select list", async () => {
    const [ordinary, multiline] = entries();
    assert.notEqual(list.projectKey(ordinary), list.projectKey(multiline));
    const model = list.ensureSelectList().getModel();
    await assert.doesNotReject(model.setItems([ordinary, multiline]));
    assert.equal(model.getItems().length, 2);
  });

  it("preserves selection when a scan returns new objects with the same literal tuple", async () => {
    const model = list.ensureSelectList().getModel();
    const original = entries();
    await model.setItems(original);
    await model.selectIndex(1);
    const selectedId = list.projectKey(model.getSelectedItem());
    const refreshed = entries();
    await model.setItems(refreshed);
    assert.equal(model.getSelectedItem(), refreshed[1]);
    assert.equal(list.projectKey(model.getSelectedItem()), selectedId);
  });

  it("retains ordered path identity and null identity without conflating matching root sets", (testContext) => {
    const first = list.prepareItem({
      title: 'Quotes " and tabs\t',
      paths: [firstPath, secondPath],
    });
    const reordered = list.prepareItem({ title: first.title, paths: [secondPath, firstPath] });
    assert.notEqual(list.projectKey(first), list.projectKey(reordered));
    assert.equal(
      list.projectKey(list.prepareItem({ title: first.title, paths: first.paths.slice() })),
      list.projectKey(first),
    );
    assert.equal(list.projectKey(null), null);
    list.items = [first];
    const getPathsResult = [secondPath, firstPath];
    testContext.mock.method(lumine.project, "getPaths", () => getPathsResult);
    assert.equal(list.findCurrentProject(), first);
  });

  it("does not drop a configured missing root when matching current folders", (testContext) => {
    const missing = path.join(directory, "missing");
    const item = list.prepareItem({ title: "Complete set", paths: [firstPath, missing] });
    list.items = [item];
    const getPathsResult2 = [firstPath];
    const paths = testContext.mock.method(lumine.project, "getPaths", () => getPathsResult2);
    assert.equal(list.findCurrentProject(), null);
    const mockResult = [missing, firstPath];
    paths.mock.mockImplementation(() => mockResult);
    assert.equal(list.findCurrentProject(), item);
    assert.deepEqual(item.paths, [firstPath + path.sep, missing + path.sep]);
  });

  if (process.platform === "win32") {
    it("matches physically identical Windows folders with different casing", () => {
      lumine.project.setPaths([firstPath]);
      const current = lumine.project.getPaths()[0];
      const configured = current.toUpperCase();
      const before = fs.statSync(current, { bigint: true });
      const after = fs.statSync(configured, { bigint: true });
      assert.equal(before.dev, after.dev);
      assert.equal(before.ino, after.ino);
      const item = list.prepareItem({ title: "Native identity", paths: [configured] });
      list.items = [item];
      assert.equal(list.findCurrentProject(), item);
    });

    it("deduplicates existing Windows aliases without changing the stored tuple", (testContext) => {
      const configured = firstPath.toUpperCase();
      const item = list.prepareItem({ title: "Alias roots", paths: [firstPath, configured] });
      list.items = [item];
      const getPathsResult3 = [firstPath];
      testContext.mock.method(lumine.project, "getPaths", () => getPathsResult3);
      assert.equal(list.findCurrentProject(), item);
      assert.deepEqual(item.paths, [firstPath + path.sep, configured + path.sep]);
    });

    it("keeps distinct filesystem identities distinct even if native string relativity folds their case", (testContext) => {
      const configured = firstPath.toUpperCase();
      const originalStat = fs.statSync.bind(fs);
      testContext.mock.method(fs, "statSync", (target, options) => {
        const stat = originalStat(target, options);
        if (target === configured + path.sep) {
          return { isDirectory: () => true, dev: stat.dev, ino: stat.ino + 1n };
        }
        return stat;
      });
      const item = list.prepareItem({ title: "Distinct identities", paths: [configured] });
      list.items = [item];
      const getPathsResult4 = [firstPath];
      testContext.mock.method(lumine.project, "getPaths", () => getPathsResult4);
      assert.equal(list.findCurrentProject(), null);
    });

    it("uses exact spelling for missing Windows roots rather than folding unknown identities", (testContext) => {
      const missing = path.join(directory, "missing");
      const item = list.prepareItem({ title: "Unknown identity", paths: [missing.toUpperCase()] });
      list.items = [item];
      const getPathsResult5 = [missing];
      const roots = testContext.mock.method(lumine.project, "getPaths", () => getPathsResult5);
      assert.equal(list.findCurrentProject(), null);
      const mockResult2 = [missing.toUpperCase()];
      roots.mock.mockImplementation(() => mockResult2);
      assert.equal(list.findCurrentProject(), item);
    });
  } else {
    it("preserves distinct existing POSIX roots on the host filesystem", (testContext) => {
      const lower = path.join(directory, "case");
      fs.mkdirSync(lower);
      // Default macOS volumes alias case-only spellings. Keep two actual
      // directories there, while retaining the case-only control on Linux.
      const upper = path.join(
        directory,
        fs.existsSync(path.join(directory, "CASE")) ? "CASE-distinct" : "CASE",
      );
      fs.mkdirSync(upper);
      const item = list.prepareItem({ title: "Uppercase", paths: [upper] });
      list.items = [item];
      const getPathsResult6 = [lower];
      const roots = testContext.mock.method(lumine.project, "getPaths", () => getPathsResult6);
      assert.equal(list.findCurrentProject(), null);
      const mockResult3 = [upper];
      roots.mock.mockImplementation(() => mockResult3);
      assert.equal(list.findCurrentProject(), item);
    });
  }
});
