const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Project List distinct scans on one configured root", () => {
  let list, directory, temporary;
  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    t.mock.method(lumine.clipboard, "write", () => {});
    globalThis.attachToDOM(lumine.workspace.getElement());
    temporary = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(temporary, "project-scans-owned-")),
    );
    for (const name of ["alpha-one", "beta-one"]) fs.mkdirSync(path.join(directory, name));
    lumine.config.set("project-list.useCache", false);
  });
  afterEach(async () => {
    if (lumine.packages.isPackageLoaded("project-list"))
      await lumine.packages.unloadPackage("project-list");
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(fs.realpathSync.native(directory)) !== temporary ||
      !path.basename(directory).startsWith("project-scans-owned-")
    )
      throw Error("Unsafe project scan fixture cleanup");
    for (const name of ["alpha-one", "beta-one"]) fs.rmdirSync(path.join(directory, name));
    fs.rmdirSync(directory);
  });
  async function configure(entries) {
    const configDirectory = fs.realpathSync.native(lumine.getConfigDirPath());
    const relative = path.relative(temporary, configDirectory);
    if (relative.startsWith("..") || path.isAbsolute(relative))
      throw Error("Config directory is not private");
    fs.writeFileSync(path.join(configDirectory, "projects.json"), JSON.stringify(entries));
    list = (await lumine.packages.activatePackage("project-list")).mainModule.projectList;
    list.ensureSelectList();
    return list.selectList;
  }

  const titles = (items) => items.map((item) => item.title).sort();
  const toggle = () =>
    lumine.commands.dispatch(lumine.workspace.getElement(), "project-list:toggle");

  async function show(entries) {
    const model = await configure(entries);
    await toggle();
    assert.equal(model.isLoading(), false);
    assert.deepEqual(model.getItems(), list.items);
    return titles(model.getItems());
  }

  it("keeps opening pending until every pattern on a root is presented together", async (t) => {
    const model = await configure([
      { title: "Alpha group", paths: [directory], scan: "alpha-*" },
      { title: "Beta group", paths: [directory], scan: "beta-*" },
    ]);
    const workers = t.mock.method(list, "createScanTask");
    const gate = Promise.withResolvers();
    const apply = model.applySourcePublication;
    const snapshots = [];
    let held = false,
      opened = false;
    t.mock.method(model, "applySourcePublication", async function (publication) {
      if (publication.items) {
        const names = titles(publication.items);
        snapshots.push(names);
        if (names.includes("beta-one")) {
          held = true;
          await gate.promise;
        }
      }
      return apply.call(this, publication);
    });
    const opening = toggle().then(() => {
      opened = true;
    });
    const configured = ["Alpha group", "Beta group"];
    const complete = [...configured, "alpha-one", "beta-one"];
    try {
      await conditionPromise(() => held && !list.restart && !list.restarting);
      assert.deepEqual(titles(list.items), complete);
      assert.equal(model.isLoading(), true);
      assert.equal(opened, false);
      assert.deepEqual(titles(model.getItems()), configured);
    } finally {
      gate.resolve();
      await opening;
    }
    assert.equal(workers.mock.callCount(), 1);
    assert.equal(model.isLoading(), false);
    assert.deepEqual(snapshots, [configured, complete]);
    assert.deepEqual(titles(model.getItems()), complete);
  });
  it("retains an ordinary array of scan patterns on a single entry", async () => {
    const titles = await show([{ title: "Both", paths: [directory], scan: ["alpha-*", "beta-*"] }]);
    assert.deepEqual(titles, ["Both", "alpha-one", "beta-one"]);
  });
  it("keeps overlapping scans unique on the same root", async () => {
    const titles = await show([
      { title: "All projects", paths: [directory], scan: "*" },
      { title: "Beta group", paths: [directory], scan: "beta-*" },
    ]);
    assert.deepEqual(titles, ["All projects", "Beta group", "alpha-one", "beta-one"]);
  });
});
