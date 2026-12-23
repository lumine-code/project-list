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

  it("adds a named project while retaining earlier settings and comments", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    const configPath = path.join(dir, "projects.json");
    fs.writeFileSync(
      configPath,
      '[\n// keep this comment\n{"title":"Existing","paths":[],"devMode":true}\n]',
    );
    spyOn(list, "getConfigPath").and.returnValue(configPath);
    spyOn(list, "updateView").and.resolveTo();
    await lumine.commands.dispatch(lumine.workspace.getElement(), "project-list:add-project");
    const dialog = lumine.workspace
      .getModalPanels()
      .find((panel) => panel.isVisible())
      .getItem();
    await dialog.setValues({ title: "Sample", paths: dir, tags: "test, example" });
    dialog.confirm();
    expect(require("@lumine-code/season").readFileSync(configPath)).toEqual([
      { title: "Sample", paths: [dir], tags: ["test", "example"] },
      { title: "Existing", paths: [], devMode: true },
    ]);
    expect(fs.readFileSync(configPath, "utf8")).toContain("keep this comment");
    expect(list.updateView).toHaveBeenCalledWith(false);
  });

  it("keeps an unsaved project configuration intact", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    const configPath = path.join(dir, "projects.json");
    fs.writeFileSync(configPath, "[]");
    spyOn(list, "getConfigPath").and.returnValue(configPath);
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
      expect(dialog.getStatus().type).toBe("error");
      expect(editor.getText()).toBe("[ ]");
      expect(fs.readFileSync(configPath, "utf8")).toBe("[]");
      await dialog.destroy();
    } finally {
      editor.destroy();
    }
  });

  it("recognizes a filesystem root as the current project", () => {
    const root = path.parse(dir).root;
    const item = list.prepareItem({ title: "Root", paths: [root] });
    list.items = [item];
    spyOn(lumine.project, "getPaths").and.returnValue([root]);

    expect(item.paths).toEqual([root]);
    expect(list.findCurrentProject()).toBe(item);
    expect(list.getCurrentProject()).toBe(item);
  });

  it("normalizes dot segments before opening and matching the current project", () => {
    const dotted = `${dir}${path.sep}.${path.sep}child${path.sep}..${path.sep}`;
    const item = list.prepareItem({ title: "Normalized", paths: [dotted] });
    list.items = [item];
    spyOn(lumine.project, "getPaths").and.returnValue([dir]);

    expect(item.paths).toEqual([dir + path.sep]);
    expect(list.prepareData(item).pathsToOpen).toEqual([dir]);
    expect(list.findCurrentProject()).toBe(item);
  });

  it("opens repeated spellings of the same root only once", () => {
    const item = list.prepareItem({
      title: "Repeated",
      paths: [dir, dir + path.sep, `${dir}${path.sep}.${path.sep}`],
    });
    list.items = [item];
    spyOn(lumine.project, "getPaths").and.returnValue([dir]);

    expect(item.paths).toEqual([dir + path.sep]);
    expect(list.prepareData(item).pathsToOpen).toEqual([dir]);
    expect(list.findCurrentProject()).toBe(item);
  });

  it("recognizes duplicate and unnormalized roots from an older cache", () => {
    const item = {
      title: "Cached",
      paths: [dir + path.sep, `${dir}${path.sep}.${path.sep}`],
    };
    list.items = [item];
    spyOn(lumine.project, "getPaths").and.returnValue([dir]);

    expect(list.findCurrentProject()).toBe(item);
  });

  if (process.platform === "win32") {
    it("matches a lowercase configured drive to the editor's normalized drive", () => {
      if (!/^[A-Z]:/.test(dir)) {
        pending("The temporary directory does not use a drive letter.");
        return;
      }
      const configuredPath = dir[0].toLowerCase() + dir.slice(1);
      const item = list.prepareItem({ title: "Lowercase Drive", paths: [configuredPath] });
      list.items = [item];
      spyOn(lumine.project, "getPaths").and.returnValue([dir]);

      expect(item.paths).toEqual([dir + path.sep]);
      expect(list.prepareData(item).pathsToOpen).toEqual([dir]);
      expect(list.findCurrentProject()).toBe(item);
    });
  } else {
    it("preserves a literal trailing backslash in a directory name", async () => {
      const literal = path.join(dir, "literal") + "\\";
      fs.mkdirSync(literal);
      const item = list.prepareItem({ title: "Literal Backslash", paths: [literal] });
      list.items = [item];
      spyOn(lumine.project, "getPaths").and.returnValue([literal]);

      expect(await list.expandGlobPaths([literal])).toEqual([literal]);
      expect(item.paths).toEqual([literal + path.sep]);
      expect(list.prepareData(item).pathsToOpen).toEqual([literal]);
      expect(list.findCurrentProject()).toBe(item);
    });
  }

  describe("existing project filtering", () => {
    let configPath;

    beforeEach(() => {
      configPath = path.join(dir, "projects.json");
      list.useCache = false;
      list.checkExists = true;
      spyOn(list, "getConfigPath").and.returnValue(configPath);
      spyOn(list, "ensureConfigFile").and.resolveTo();
    });

    it("checks a shared root once per build and preserves all unprobed roots", async () => {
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
      const stat = spyOn(fs.promises, "stat").and.callThrough();
      await list.buildCache();
      expect(list.items.map((item) => item.title)).toEqual(["First", "Second"]);
      expect(list.items[0].paths).toEqual([first + path.sep, last + path.sep]);
      expect(stat.calls.allArgs().filter(([root]) => root === first)).toHaveSize(1);
      expect(stat.calls.allArgs().some(([root]) => root === last)).toBeFalse();
      fs.rmdirSync(first);
      await list.buildCache();
      expect(list.items).toEqual([]);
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

      expect(list.items.length).toBe(1);
      expect(list.items[0].paths).toEqual([existing + path.sep, missing + path.sep]);
    });

    it("omits a project whose configured roots are all missing", async () => {
      fs.writeFileSync(
        configPath,
        JSON.stringify([
          { title: "Missing", paths: [path.join(dir, "first"), path.join(dir, "second")] },
        ]),
      );

      await list.buildCache();

      expect(list.items).toEqual([]);
    });

    it("omits a project whose only existing path is a file", async () => {
      const file = path.join(dir, "loose.txt");
      fs.writeFileSync(file, "Not a project directory.\n");
      fs.writeFileSync(configPath, JSON.stringify([{ title: "File", paths: [file] }]));

      await list.buildCache();

      expect(list.items).toEqual([]);
    });
  });
});
