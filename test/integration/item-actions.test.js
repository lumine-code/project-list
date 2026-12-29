const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const fs = require("fs");

describe("project-list item actions", () => {
  let main, list, launcherLease;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    // No activation commands here, so a plain activation resolves; it also
    // loads the package keymap the actions list reads.
    main = (await lumine.packages.activatePackage("project-list")).mainModule;
    list = main.projectList;
    list.ensureSelectList();
  });

  afterEach(async () => {
    launcherLease?.dispose();
    launcherLease = null;
    await lumine.packages.deactivatePackage("project-list");
  });

  it("keeps rebuilding local and available without a selected project", async (t) => {
    list.selectListHost.getPanel();
    list.selectList.selectNone();
    const refresh = list.selectList
      .getAvailableActions()
      .find(({ command }) => command === "project-list:refresh");

    assert.equal(refresh.context, "dialog");
    assert.deepEqual(refresh.keystrokes, ["f5"]);
    const commands = lumine.commands
      .findCommands({ target: lumine.views.getView(lumine.workspace) })
      .map(({ name }) => name);
    assert.ok(!commands.includes("project-list:update"));
    assert.ok(!commands.includes("project-list:refresh"));

    const rebuild = t.mock.method(list, "updateView", async () => {});
    await list.selectList.runAction("project-list:refresh");
    assert.deepEqual(globalThis.callArgs(rebuild), [[false]]);
  });

  it("releases the insertion editor after the project list closes", async () => {
    const editor = await lumine.workspace.open();
    list.restart = false;
    list.items = [];
    await list.selectListHost.show();
    const record = list.windowLists.get(lumine.workspace.getMainWindow());
    assert.ok(record.editor === editor);
    list.selectListHost.cancel();
    assert.ok(record.editor == null, "The closed list retained its original editor");
  });

  it("disposes every rendered folder icon when a project leaves the list", async (t) => {
    list.selectList.getElement();
    const apply = t.mock.method(lumine.icons, "applyTo");
    await list.selectList.setItems([{ title: "Many", paths: ["a", "b"], text: "Many" }]);
    const icons = apply.mock.calls.filter(
      ({ arguments: args }) => args[1]?.context === "project-list",
    );
    assert.equal(icons.length, 2);
    const releases = icons.map(({ result }) => t.mock.method(result, "dispose"));
    await list.selectList.setItems([]);
    for (const release of releases) assert.equal(release.mock.callCount(), 1);
  });

  it("describes its declared actions through the command registry and keymap", async () => {
    const item = {
      title: "Selected",
      paths: [__dirname],
      text: "Selected",
    };
    list.restart = false;
    list.items = [item];
    await list.selectListHost.show();
    await list.selectList.setItems([item], { selection: { mode: "first" } });
    assert.equal(list.selectList.getSelectedItem(), item);
    const actions = list.selectList.getAvailableActions();
    const byCommand = new Map(actions.map((action) => [action.command, action]));

    const here = byCommand.get("project-list:open-in-this-window");
    assert.ok(here, "The selected project must expose the current-window action");
    assert.equal(here.name, "Open In This Window");
    assert.equal(
      here.description,
      "Open the project here, restoring the editors it was last left with.",
    );
    assert.deepEqual(here.keystrokes, [process.platform === "darwin" ? "cmd-enter" : "ctrl-enter"]);

    assert.deepEqual(byCommand.get("project-list:add-to-project").keystrokes, ["shift-enter"]);
    assert.deepEqual(byCommand.get("project-list:open").keystrokes, ["alt-enter"]);
    assert.deepEqual(byCommand.get("project-list:copy-paths").keystrokes, ["alt-c"]);
    assert.deepEqual(byCommand.get("project-list:refresh").keystrokes, ["f5"]);
    assert.deepEqual(byCommand.get("project-list:open-in-new-window").keystrokes, ["enter"]);
    assert.equal(byCommand.get("project-list:edit").context, "dialog");

    // Rebuilding the list is about the list; everything else acts on the
    // project the selection is on.
    assert.equal(byCommand.get("project-list:refresh").context, "dialog");
    assert.equal(here.context, "item");

    // Every action explains itself with more than a restated title.
    for (const action of actions) {
      assert.ok(action.description);
    }

    // Chrome and global commands stay out.
    assert.equal(byCommand.has("core:confirm"), false);
    assert.equal(byCommand.has("select-list:actions"), false);
    assert.equal(byCommand.has("project-list:toggle"), false);
    assert.equal(byCommand.has("project-list:update"), false);
  });

  for (const keepOpen of [false, true]) {
    it(`opens configuration with keep-open mode ${keepOpen}`, async (t) => {
      const openResult = {};
      const open = t.mock.method(lumine.workspace, "open", async () => openResult);
      list.restart = false;
      list.items = [];
      await list.selectListHost.show();
      list.selectList.setKeepOpen(keepOpen);

      await list.selectList.runAction("project-list:edit");

      assert.deepEqual(globalThis.callArgs(open), [[list.getConfigPath()]]);
      assert.equal(list.selectListHost.isVisible(), keepOpen);
    });
  }

  it("shows the centralized actions picker and runs an action on the model", async (t) => {
    const item = {
      title: "Selected",
      paths: [__dirname],
      text: "Selected",
    };
    list.restart = false;
    list.items = [item];
    await list.selectList.setItems([item]);
    list.selectListHost.show();

    assert.equal(await list.selectListHost.showActions(), true);

    assert.deepEqual(lumine.workspace.getModalTrail(), ["Projects", "Actions"]);
    assert.equal(lumine.workspace.popModal(), true);

    const spy = t.mock.method(list, "performAction", () => true);
    await list.selectList.runAction("project-list:add-to-project");

    globalThis.assertCalledWith(spy, item, "add-to-project");
    assert.equal(list.selectListHost.isVisible(), false);
  });

  describe("opening in this window", () => {
    beforeEach((t) => {
      t.mock.method(lumine.project, "setState", async () => true);
      t.mock.method(lumine.application, "openWindow", () => {});
      t.mock.method(lumine.window, "close", () => {});
      t.mock.method(lumine.window, "isDevMode", () => false);
      t.mock.method(lumine.window, "isSafeMode", () => false);
    });

    it("hands the paths to the project rather than opening a window", () => {
      list.selectedItem = { title: "Plain", paths: [__dirname] };

      list.performAction(list.selectedItem, "open-in-this-window");

      globalThis.assertCalledWith(lumine.project.setState, [__dirname]);
      assert.equal(lumine.application.openWindow.mock.callCount(), 0);
      assert.equal(lumine.window.close.mock.callCount(), 0);
    });

    it("returns the asynchronous switch result, including cancellation", async () => {
      lumine.project.setState.mock.mockImplementation(async () => false);

      assert.equal(
        await list.performAction({ title: "Plain", paths: [__dirname] }, "open-in-this-window"),
        false,
      );
    });

    it("propagates a restoration failure to the action runner", async () => {
      const error = new Error("Unable to restore the project");
      const mockFailure = error;
      lumine.project.setState.mock.mockImplementation(() => Promise.reject(mockFailure));

      await assert.rejects(
        list.performAction({ title: "Plain", paths: [__dirname] }, "open-in-this-window"),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(error),
      );
    });

    it("waits for a switch and deduplicates repeated picker actions", async () => {
      let finish;
      const mockResult = new Promise((resolve) => (finish = resolve));
      lumine.project.setState.mock.mockImplementation(() => mockResult);
      const item = { title: "Plain", text: "Plain", paths: [__dirname] };
      list.restart = false;
      list.items = [item];
      await list.selectList.setItems([item]);
      list.selectListHost.show();

      const first = list.selectList.runAction("project-list:open-in-this-window");
      const second = list.selectList.runAction("project-list:open-in-this-window");
      await conditionPromise(() => lumine.project.setState.mock.callCount() === 1);

      assert.equal(list.selectListHost.isVisible(), true);
      finish(true);
      await Promise.all([first, second]);
      assert.equal(lumine.project.setState.mock.callCount(), 1);
      assert.equal(list.selectListHost.isVisible(), false);
    });

    it("opens Launcher via Alt-Enter from the picker's mini editor", async (t) => {
      const item = { title: "Plain", text: "Plain", paths: [__dirname] };
      list.restart = false;
      list.items = [item];
      await list.selectList.setItems([item]);
      list.selectListHost.show();
      const choose = t.mock.fn();
      launcherLease = lumine.packages.serviceHub.provide("launcher", "1.0.0", { open: choose });
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, "target", {
        value: list.selectList.getQueryEditor().getElement(),
      });

      lumine.keymaps.handleKeyboardEvent(event);

      await conditionPromise(() => choose.mock.callCount() === 1);
      assert.deepEqual(globalThis.callArgs(choose), [
        [
          {
            pane: lumine.workspace.getMainWindow().getEditorContainer().getActivePane(),
            project: { paths: [__dirname] },
          },
        ],
      ]);
      assert.equal(lumine.project.setState.mock.callCount(), 0);
      assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    });

    it("falls back to a new window for a project that asks for dev mode", () => {
      list.selectedItem = { title: "Dev", paths: [__dirname], devMode: true };

      list.performAction(list.selectedItem, "open-in-this-window");

      assert.equal(lumine.project.setState.mock.callCount(), 0);
      assert.ok(lumine.application.openWindow.mock.callCount() > 0);
      assert.equal(lumine.application.openWindow.mock.calls.at(-1).arguments[0].newWindow, true);
      assert.equal(lumine.window.close.mock.callCount(), 0);
    });

    it("keeps the source window open when safe mode requires a new window", () => {
      list.performAction(
        { title: "Safe", paths: [__dirname], safeMode: true },
        "open-in-this-window",
      );

      assert.equal(lumine.project.setState.mock.callCount(), 0);
      const expected = { pathsToOpen: [__dirname], errs: [], safeMode: true, newWindow: true };
      globalThis.assertCalledWith(lumine.application.openWindow, expected);
      assert.equal(lumine.window.close.mock.callCount(), 0);
    });

    for (const mode of ["devMode", "safeMode"]) {
      it(`switches in place when ${mode} is already active`, async () => {
        lumine.window[mode === "devMode" ? "isDevMode" : "isSafeMode"].mock.mockImplementation(
          () => true,
        );

        assert.equal(
          await list.performAction(
            { title: "Matching Mode", paths: [__dirname], [mode]: true },
            "open-in-this-window",
          ),
          true,
        );
        globalThis.assertCalledWith(lumine.project.setState, [__dirname]);
        assert.equal(lumine.application.openWindow.mock.callCount(), 0);
        assert.equal(lumine.window.close.mock.callCount(), 0);
      });
    }

    it("refuses a partial multi-folder switch when a folder disappeared", (t) => {
      const dir = globalThis.createTempDirectory("project-list-missing-");
      const missing = path.join(dir, "gone");
      t.mock.method(lumine.notifications, "addError", () => {});

      assert.equal(
        list.performAction(
          { title: "Partial", paths: [__dirname, missing] },
          "open-in-this-window",
        ),
        false,
      );
      assert.equal(lumine.project.setState.mock.callCount(), 0);
      assert.equal(lumine.application.openWindow.mock.callCount(), 0);
      globalThis.assertCalledWith(
        lumine.notifications.addError,
        "Project directory is unavailable",
        { detail: missing, detailCollapsed: false },
      );
    });

    it("preserves a filesystem root as an absolute project path", async () => {
      const root = path.parse(__dirname).root;
      const item = list.prepareItem({ title: "Root", paths: [root] });

      assert.deepEqual(item.paths, [root]);
      assert.deepEqual(await list.expandGlobPaths([root]), [root]);
      await list.performAction(item, "open-in-this-window");
      globalThis.assertCalledWith(lumine.project.setState, [root]);
    });

    it("accepts a directory link without a trailing separator", async () => {
      const dir = fs.realpathSync.native(globalThis.createTempDirectory("project-list-link-"));
      const target = path.join(dir, "target");
      const link = path.join(dir, "link");
      fs.mkdirSync(target);
      fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

      await list.performAction({ title: "Link", paths: [link] }, "open-in-this-window");

      globalThis.assertCalledWith(lumine.project.setState, [link]);
    });

    it("reports filesystem access failures without starting a switch", (t) => {
      const original = fs.statSync;
      t.mock.method(fs, "statSync", (target, ...args) => {
        if (target === __dirname) throw new Error("Access denied");
        return original(target, ...args);
      });
      t.mock.method(lumine.notifications, "addError", () => {});

      assert.equal(
        list.performAction({ title: "Denied", paths: [__dirname] }, "open-in-this-window"),
        false,
      );
      assert.equal(lumine.project.setState.mock.callCount(), 0);
      assert.ok(lumine.notifications.addError.mock.callCount() > 0);
    });
  });

  it("copies the selected project's paths", (t) => {
    t.mock.method(lumine.clipboard, "write", () => {});
    list.selectedItem = { title: "Selected", paths: [__dirname, path.join(__dirname, "../..")] };

    list.performAction(list.selectedItem, "copy-paths");

    assert.ok(
      lumine.clipboard.write.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [[__dirname, path.join(__dirname, "../..")].join("\n")]),
      ),
    );
  });
});
