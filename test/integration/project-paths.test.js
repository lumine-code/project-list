const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();

describe("project-list project paths", () => {
  let list, dir;

  beforeEach(async () => {
    dir = fs.realpathSync.native(temp.mkdirSync("project-list-paths-"));
    const pack = await lumine.packages.activatePackage("project-list");
    list = pack.mainModule.projectList;
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("project-list");
  });

  it("adds a named project while retaining earlier settings and comments", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const configPath = path.join(dir, "projects.json");
    fs.writeFileSync(
      configPath,
      '[\n// keep this comment\n{"title":"Existing","paths":[],"devMode":true}\n]',
    );
    const getConfigPathResult = configPath;
    t.mock.method(list, "getConfigPath", () => getConfigPathResult);
    t.mock.method(list, "updateView", async () => {});
    await lumine.commands.dispatch(lumine.workspace.getElement(), "project-list:add-project");
    const dialog = lumine.workspace
      .getModalPanels()
      .find((panel) => panel.isVisible())
      .getItem();
    await dialog.setValues({ title: "Sample", paths: dir, tags: "test, example" });
    dialog.confirm();
    assert.deepEqual(require("@lumine-code/season").readFileSync(configPath), [
      { title: "Sample", paths: [dir], tags: ["test", "example"] },
      { title: "Existing", paths: [], devMode: true },
    ]);
    assert.ok(fs.readFileSync(configPath, "utf8").includes("keep this comment"));
    assert.ok(
      list.updateView.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [false])),
    );
  });

  it("keeps an unsaved project configuration intact", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const configPath = path.join(dir, "projects.json");
    fs.writeFileSync(configPath, "[]");
    const getConfigPathResult2 = configPath;
    t.mock.method(list, "getConfigPath", () => getConfigPathResult2);
    const editor = await lumine.workspace.open(configPath);
    try {
      editor.setText("[ ]");
      await lumine.commands.dispatch(lumine.workspace.getElement(), "project-list:add-project");
      const dialog = lumine.workspace
        .getModalPanels()
        .find((panel) => panel.isVisible())
        .getItem();
      await dialog.setValues({ title: "Sample", paths: dir });
      dialog.confirm();
      assert.equal(dialog.getStatus().type, "error");
      assert.equal(editor.getText(), "[ ]");
      assert.equal(fs.readFileSync(configPath, "utf8"), "[]");
      await dialog.destroy();
    } finally {
      editor.destroy();
    }
  });

  it("recognizes a filesystem root as the current project", (t) => {
    const root = path.parse(dir).root;
    const item = list.prepareItem({ title: "Root", paths: [root] });
    list.items = [item];
    const getPathsResult = [root];
    t.mock.method(lumine.project, "getPaths", () => getPathsResult);

    assert.deepEqual(item.paths, [root]);
    assert.equal(list.findCurrentProject(), item);
    assert.equal(list.getCurrentProject(), item);
  });

  it("normalizes dot segments before opening and matching the current project", (t) => {
    const dotted = `${dir}${path.sep}.${path.sep}child${path.sep}..${path.sep}`;
    const item = list.prepareItem({ title: "Normalized", paths: [dotted] });
    list.items = [item];
    const getPathsResult2 = [dir];
    t.mock.method(lumine.project, "getPaths", () => getPathsResult2);

    assert.deepEqual(item.paths, [dir + path.sep]);
    assert.deepEqual(list.prepareData(item).pathsToOpen, [dir]);
    assert.equal(list.findCurrentProject(), item);
  });

  it("opens repeated spellings of the same root only once", (t) => {
    const item = list.prepareItem({
      title: "Repeated",
      paths: [dir, dir + path.sep, `${dir}${path.sep}.${path.sep}`],
    });
    list.items = [item];
    const getPathsResult3 = [dir];
    t.mock.method(lumine.project, "getPaths", () => getPathsResult3);

    assert.deepEqual(item.paths, [dir + path.sep]);
    assert.deepEqual(list.prepareData(item).pathsToOpen, [dir]);
    assert.equal(list.findCurrentProject(), item);
  });

  it("recognizes duplicate and unnormalized roots from an older cache", (t) => {
    const item = {
      title: "Cached",
      paths: [dir + path.sep, `${dir}${path.sep}.${path.sep}`],
    };
    list.items = [item];
    const getPathsResult4 = [dir];
    t.mock.method(lumine.project, "getPaths", () => getPathsResult4);

    assert.equal(list.findCurrentProject(), item);
  });

  if (process.platform === "win32") {
    it("matches a lowercase configured drive to the editor's normalized drive", (t) => {
      if (!/^[A-Z]:/.test(dir)) {
        t.skip("The temporary directory does not use a drive letter.");
        return;
      }
      const configuredPath = dir[0].toLowerCase() + dir.slice(1);
      const item = list.prepareItem({ title: "Lowercase Drive", paths: [configuredPath] });
      list.items = [item];
      const getPathsResult5 = [dir];
      t.mock.method(lumine.project, "getPaths", () => getPathsResult5);

      assert.deepEqual(item.paths, [dir + path.sep]);
      assert.deepEqual(list.prepareData(item).pathsToOpen, [dir]);
      assert.equal(list.findCurrentProject(), item);
    });
  } else {
    it("preserves a literal trailing backslash in a directory name", async (t) => {
      const literal = path.join(dir, "literal") + "\\";
      fs.mkdirSync(literal);
      const item = list.prepareItem({ title: "Literal Backslash", paths: [literal] });
      list.items = [item];
      const getPathsResult6 = [literal];
      t.mock.method(lumine.project, "getPaths", () => getPathsResult6);

      assert.deepEqual(await list.expandGlobPaths([literal]), [literal]);
      assert.deepEqual(item.paths, [literal + path.sep]);
      assert.deepEqual(list.prepareData(item).pathsToOpen, [literal]);
      assert.equal(list.findCurrentProject(), item);
    });
  }

  describe("existing project filtering", () => {
    let configPath;

    beforeEach((t) => {
      configPath = path.join(dir, "projects.json");
      list.useCache = false;
      list.checkExists = true;
      const getConfigPathResult3 = configPath;
      t.mock.method(list, "getConfigPath", () => getConfigPathResult3);
      t.mock.method(list, "ensureConfigFile", async () => {});
    });

    it("checks a shared root once per build and preserves all unprobed roots", async (t) => {
      const first = path.join(dir, "first");
      const last = path.join(dir, "last");
      fs.mkdirSync(first);
      fs.writeFileSync(
        configPath,
        JSON.stringify([
          { title: "First", paths: [first, last] },
          { title: "Second", paths: [first] },
        ]),
      );
      const stat = t.mock.method(fs.promises, "stat");
      await list.buildCache();
      assert.deepEqual(
        list.items.map((item) => item.title),
        ["First", "Second"],
      );
      assert.deepEqual(list.items[0].paths, [first + path.sep, last + path.sep]);
      assert.equal(stat.mock.calls.filter((call) => call.arguments[0] === first).length, 1);
      assert.equal(
        stat.mock.calls.some((call) => call.arguments[0] === last),
        false,
      );
      fs.rmdirSync(first);
      await list.buildCache();
      assert.deepEqual(list.items, []);
    });

    it("retains missing configured roots when another root exists", async () => {
      const existing = path.join(dir, "existing");
      const missing = path.join(dir, "missing");
      fs.mkdirSync(existing);
      fs.writeFileSync(
        configPath,
        JSON.stringify([{ title: "Incomplete", paths: [existing, missing] }]),
      );

      await list.buildCache();

      assert.equal(list.items.length, 1);
      assert.deepEqual(list.items[0].paths, [existing + path.sep, missing + path.sep]);
    });

    it("omits a project whose configured roots are all missing", async () => {
      fs.writeFileSync(
        configPath,
        JSON.stringify([
          { title: "Missing", paths: [path.join(dir, "first"), path.join(dir, "second")] },
        ]),
      );

      await list.buildCache();

      assert.deepEqual(list.items, []);
    });

    it("omits a project whose only existing path is a file", async () => {
      const file = path.join(dir, "loose.txt");
      fs.writeFileSync(file, "Not a project directory.\n");
      fs.writeFileSync(configPath, JSON.stringify([{ title: "File", paths: [file] }]));

      await list.buildCache();

      assert.deepEqual(list.items, []);
    });
  });
});
