const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("project-list native Launcher flow", () => {
  let list, chooser, host, scratch, roots, item, previousPaths;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    previousPaths = lumine.project.getPaths();
    scratch = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "project-opener-flow-")),
    );
    roots = [path.join(scratch, "first"), path.join(scratch, "second")];
    for (const directory of roots) fs.mkdirSync(directory);
    item = { title: "Multi", text: "Multi", paths: roots };
    chooser = (await lumine.packages.activatePackage("launcher")).mainModule;
    list = (await lumine.packages.activatePackage("project-list")).mainModule.projectList;
    list.items = [item];
    list.restart = false;
    const loadProjectsResult = { items: [item] };
    t.mock.method(list, "loadProjects", async () => loadProjectsResult);
    host = list.ensureSelectList();
    await host.show();
    t.mock.method(lumine.application, "openWindow", async () => {});
    const openEditorWindowFailure = new Error("No native test window requested");
    t.mock.method(lumine.workspace, "openEditorWindow", () =>
      Promise.reject(openEditorWindowFailure),
    );
    t.mock.method(lumine.project, "setState", async () => true);
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("launcher");
    await lumine.packages.deactivatePackage("project-list");
    await host.destroy();
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), scratch);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new Error("Project flow fixture escaped the private temporary directory");
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function openChooser() {
    const result = await host.getModel().runAction("project-list:open");
    assert.equal(result.status, "success");
    const record = chooser.pickers.get(lumine.workspace.getMainWindow());
    assert.deepEqual(record.context.project.paths, roots);
    assert.equal(record.host.getModel().getSelectedItem().id, "project-folder");
    assert.equal(record.host.isVisible(), true);
    assert.equal(host.isVisible(), false);
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Projects", "Open"]);
    return record;
  }

  it("opens every project root in one new window with its dev and safe mode metadata", async (t) => {
    item.devMode = true;
    item.safeMode = true;
    t.mock.method(lumine.window, "isDevMode", () => true);
    t.mock.method(lumine.window, "isSafeMode", () => false);
    const { host: child, context } = await openChooser();
    assert.equal(context.project.devMode, true);
    assert.equal(context.project.safeMode, true);
    const picker = child.getModel();
    assert.ok(
      !picker
        .getAvailableActions()
        .map(({ command }) => command)
        .includes("launcher:switch-project-in-this-window"),
    );
    const result = await picker.confirmSelection();

    assert.equal(result.status, "success");
    assert.equal(result.command, "launcher:open-in-new-window");
    assert.deepEqual(
      lumine.application.openWindow.mock.calls.map((call) => call.arguments),
      [
        [
          {
            pathsToOpen: roots,
            newWindow: true,
            reuseEmptyWindow: false,
            devMode: true,
            safeMode: true,
          },
        ],
      ],
    );
    assert.equal(lumine.project.setState.mock.callCount(), 0);
    assert.equal(lumine.workspace.openEditorWindow.mock.callCount(), 0);
    assert.equal(child.isDestroyed(), true);
  });

  it("switches the current project to all roots through the child picker", async (t) => {
    item.devMode = true;
    item.safeMode = true;
    t.mock.method(lumine.window, "isDevMode", () => true);
    t.mock.method(lumine.window, "isSafeMode", () => true);
    const { host: child } = await openChooser();
    const picker = child.getModel();
    const result = await picker.runAction("launcher:switch-project-in-this-window");

    assert.equal(result.status, "success");
    assert.equal(result.command, "launcher:switch-project-in-this-window");
    assert.deepEqual(
      lumine.project.setState.mock.calls.map((call) => call.arguments),
      [[roots]],
    );
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    assert.equal(lumine.workspace.openEditorWindow.mock.callCount(), 0);
    assert.equal(child.isDestroyed(), true);
  });
});
