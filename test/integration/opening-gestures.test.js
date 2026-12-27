const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable } = require("lumine");

describe("project-list standard opening gestures", () => {
  const primaryClick = process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true };
  let owner, host, model, items, scratch, alphaPath, betaPath, extraPath, leases, external, open;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    scratch = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "project-list-gestures-")),
    );
    alphaPath = path.join(scratch, "Alpha");
    betaPath = path.join(scratch, "Beta");
    extraPath = path.join(scratch, "Extra");
    for (const directory of [alphaPath, betaPath, extraPath]) fs.mkdirSync(directory);
    leases = new CompositeDisposable();
    const main = (await lumine.packages.activatePackage("project-list")).mainModule;
    owner = main.projectList;
    items = [
      { title: "Alpha", text: "Alpha", paths: [alphaPath] },
      { title: "Beta", text: "Beta", paths: [betaPath, extraPath], devMode: true },
    ];
    owner.items = items;
    owner.restart = false;
    const loadProjectsResult = { items };
    t.mock.method(owner, "loadProjects", async () => loadProjectsResult);
    host = owner.ensureSelectList();
    external = {
      openExternal: t.mock.fn(async () => ""),
      showInFolder: t.mock.fn(async () => ""),
    };
    leases.add(main.consumeOpenExternal(external));
    t.mock.method(lumine.application, "openWindow", async () => {});
    open = t.mock.method(lumine.workspace, "open");
    model = host.getModel();
    await host.show();
    await model.selectItem(items[0]);
  });

  afterEach(async () => {
    leases.dispose();
    await lumine.packages.deactivatePackage("project-list");
    await host.destroy();
    for (const editor of lumine.workspace.getTextEditors()) {
      if (editor.getPath()?.startsWith(scratch + path.sep)) editor.destroy();
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), scratch);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new Error("Gesture fixture escaped the private temporary directory");
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function targetRow(item) {
    const id = model.getItemId(item);
    const index = model.getDisplayedItems().findIndex((current) => model.getItemId(current) === id);
    return model.getElement().querySelectorAll('[role="option"]')[index];
  }

  function nextAction() {
    return new Promise((resolve) => {
      const lease = model.onDidFinishAction((result) => {
        lease.dispose();
        resolve(result);
      });
    });
  }

  async function click(item, modifiers) {
    const finished = nextAction();
    targetRow(item)
      .querySelector(".primary-line")
      .dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          ...modifiers,
        }),
      );
    const result = await finished;
    await flushMicrotasks();
    return result;
  }

  function chooser(t, listener = t.mock.fn()) {
    leases.add(lumine.packages.serviceHub.provide("launcher", "1.0.0", { open: listener }));
    return listener;
  }

  it("keeps Alt-click choosing an opener and Cmd/Ctrl-click opening the clicked project here", async (t) => {
    const choose = chooser(t);
    const result = await click(items[1], { altKey: true });
    assert.equal(result.status, "success");
    assert.equal(result.command, "project-list:open");
    assert.deepEqual(globalThis.callArgs(choose), [
      [
        {
          pane: lumine.workspace.getMainWindow().getEditorContainer().getActivePane(),
          project: { paths: [betaPath, extraPath], devMode: true },
        },
      ],
    ]);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    assert.equal(external.openExternal.mock.callCount(), 0);

    const switching = t.mock.method(lumine.project, "setState", async () => true);
    delete items[1].devMode;
    await model.selectItem(items[0]);
    const current = await click(items[1], primaryClick);
    assert.equal(current.command, "project-list:open-in-this-window");
    assert.equal(current.status, "success");
    assert.deepEqual(globalThis.callArgs(switching), [[[betaPath, extraPath]]]);
    assert.equal(choose.mock.callCount(), 1);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(external.openExternal.mock.callCount(), 0);
    assert.equal(external.showInFolder.mock.callCount(), 0);
  });

  it("opens the selected item chooser through Alt-Enter", async (t) => {
    const choose = chooser(t);
    await model.selectItem(items[1]);
    const finished = nextAction();
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "target", { value: model.getQueryEditor().getElement() });
    lumine.keymaps.handleKeyboardEvent(event);
    const result = await finished;
    assert.equal(result.command, "project-list:open");
    assert.deepEqual(globalThis.callArgs(choose), [
      [
        {
          pane: lumine.workspace.getMainWindow().getEditorContainer().getActivePane(),
          project: { paths: [betaPath, extraPath], devMode: true },
        },
      ],
    ]);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
  });

  it("returns to the earlier Launcher provider when its replacement retires", (t) => {
    const first = chooser(t);
    const replacement = t.mock.fn();
    const lease = lumine.packages.serviceHub.provide("launcher", "1.0.0", { open: replacement });
    leases.add(lease);

    owner.performAction(items[0], "choose-opener");
    assert.equal(replacement.mock.callCount(), 1);
    assert.equal(first.mock.callCount(), 0);

    lease.dispose();
    owner.performAction(items[0], "choose-opener");
    assert.equal(first.mock.callCount(), 1);
    assert.equal(replacement.mock.callCount(), 1);
  });

  it("Ctrl-Alt-clicks only the external action for the clicked item", async () => {
    const result = await click(items[1], { ctrlKey: true, altKey: true });
    assert.equal(result.command, "project-list:open-external");
    assert.equal(result.status, "success");
    assert.deepEqual(globalThis.callArgs(external.openExternal), [[betaPath], [extraPath]]);
    assert.equal(external.showInFolder.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
  });

  it("Alt-Shift-clicks only the reveal action for the clicked item", async () => {
    const result = await click(items[1], { altKey: true, shiftKey: true });
    assert.equal(result.command, "project-list:show-in-folder");
    assert.equal(result.status, "success");
    assert.deepEqual(globalThis.callArgs(external.showInFolder), [[betaPath], [extraPath]]);
    assert.equal(external.openExternal.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
  });

  it("retains the picker and its native error after chooser failure", async (t) => {
    chooser(
      t,
      t.mock.fn(async () => {
        throw new Error("Chooser failed");
      }),
    );
    const result = await click(items[1], { altKey: true });
    assert.equal(result.status, "error");
    assert.deepEqual(model.getStatus(), { type: "error", message: "Chooser failed" });
    assert.equal(host.isVisible(), true);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
  });

  it("removes modifier listeners when a filtered row is retired", async (t) => {
    const choose = chooser(t);
    const retired = targetRow(items[1]);
    await model.setQuery("Alpha");
    // A config refresh can supersede this query while its replacement is still
    // filtering. Verify retirement itself before testing the detached row.
    await conditionPromise(
      () => !model.isFiltering() && !model.getElement().contains(retired),
      "the filtered row to retire",
    );
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      altKey: true,
    });
    retired.querySelector(".primary-line").dispatchEvent(event);
    await flushMicrotasks();
    assert.equal(event.defaultPrevented, false);
    assert.equal(choose.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(external.openExternal.mock.callCount(), 0);
  });

  it("retires row listeners after a source refresh supersedes the pending query", async (t) => {
    const choose = chooser(t);
    const retired = targetRow(items[1]);
    const matchInWorker = model.matchInWorker.bind(model);
    const gates = [];
    let holdMatching = true;
    t.mock.method(model, "matchInWorker", (...args) => {
      if (!holdMatching) return matchInWorker(...args);
      return new Promise((resolve, reject) => {
        const signal = args[4];
        const abort = () => reject(signal.reason);
        const release = () => {
          signal.removeEventListener("abort", abort);
          if (!signal.aborted) matchInWorker(...args).then(resolve, reject);
        };
        gates.push({ signal, release });
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    });
    const releaseMatching = () => {
      holdMatching = false;
      for (const gate of gates.splice(0)) gate.release();
    };
    try {
      const query = model.setQuery("Alpha");
      await conditionPromise(() => gates.length > 0, "the initial query to reach its worker");
      const refresh = owner.updateView(false);
      await query;
      await conditionPromise(
        () => gates.some(({ signal }) => !signal.aborted),
        "the replacement query to reach its worker",
      );
      assert.equal(model.getQuery(), "Alpha");
      assert.equal(model.isFiltering(), true);
      assert.equal(model.getElement().contains(retired), true);

      // Release every pending generation and allow any incidental config
      // refresh to match normally, rather than assuming exactly two requests.
      releaseMatching();
      await refresh;
      await conditionPromise(
        () => !model.isFiltering() && !model.getElement().contains(retired),
        "the replacement query to retire the filtered row",
      );
      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        altKey: true,
      });
      retired.querySelector(".primary-line").dispatchEvent(event);
      await flushMicrotasks();
      assert.deepEqual(model.getDisplayedItems(), [items[0]]);
      assert.equal(event.defaultPrevented, false);
      assert.equal(choose.mock.callCount(), 0);
      assert.equal(open.mock.callCount(), 0);
      assert.equal(external.openExternal.mock.callCount(), 0);
    } finally {
      releaseMatching();
    }
  });

  it("resolves opening keys and preserves a cancelled current-window request", async (t) => {
    const input = model.getQueryEditor().getElement();
    for (const [keystrokes, command] of [
      ["alt-enter", "project-list:open"],
      [
        process.platform === "darwin" ? "cmd-enter" : "ctrl-enter",
        "project-list:open-in-this-window",
      ],
      ["ctrl-alt-enter", "project-list:open-external"],
      ["alt-shift-enter", "project-list:show-in-folder"],
    ])
      assert.equal(
        lumine.keymaps.findKeyBindings({ target: input, keystrokes })[0]?.command,
        command,
      );

    const switching = t.mock.method(lumine.project, "setState", async () => false);
    delete items[1].devMode;
    await model.selectItem(items[1]);
    const finished = nextAction();
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      ctrlKey: process.platform !== "darwin",
      metaKey: process.platform === "darwin",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "target", { value: input });
    lumine.keymaps.handleKeyboardEvent(event);
    const result = await finished;
    assert.equal(result.command, "project-list:open-in-this-window");
    assert.equal(result.status, "success");
    assert.deepEqual(result.value, [false]);
    assert.deepEqual(globalThis.callArgs(switching), [[[betaPath, extraPath]]]);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
  });

  it("reports a failed system action in the native picker", async () => {
    const mockFailure = new Error("System action failed");
    external.showInFolder.mock.mockImplementation(() => Promise.reject(mockFailure));
    const result = await click(items[1], { altKey: true, shiftKey: true });
    assert.equal(result.status, "error");
    assert.deepEqual(model.getStatus(), { type: "error", message: "System action failed" });
    assert.equal(host.isVisible(), true);
  });

  it("uses Ctrl-Shift-click only to select the clicked row", async (t) => {
    const actions = t.mock.fn();
    const lease = model.onDidFinishAction(actions);
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      shiftKey: true,
      ctrlKey: true,
    });
    targetRow(items[1]).querySelector(".primary-line").dispatchEvent(event);
    await flushMicrotasks();
    lease.dispose();
    assert.equal(model.getItemId(model.getSelectedItem()), model.getItemId(items[1]));
    assert.equal(event.defaultPrevented, true);
    assert.equal(actions.mock.callCount(), 0);
    assert.equal(host.isVisible(), true);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(external.openExternal.mock.callCount(), 0);
    assert.equal(external.showInFolder.mock.callCount(), 0);
  });

  it("restores Add to Project without Open Pending or the obsolete reveal alias", async () => {
    const input = model.getQueryEditor().getElement();
    assert.equal(
      lumine.commands
        .findCommands({ target: input })
        .some(({ name }) => name === "project-list:open-pending"),
      false,
    );
    assert.equal(
      lumine.keymaps.findKeyBindings({ target: input, keystrokes: "shift-enter" })[0]?.command,
      "project-list:add-to-project",
    );
    assert.equal(
      lumine.keymaps
        .findKeyBindings({ target: input, keystrokes: "ctrl-shift-enter" })
        .some((binding) => binding.command.startsWith("project-list:")),
      false,
    );

    const previousPaths = lumine.project.getPaths();
    await model.selectItem(items[0]);
    try {
      const finished = nextAction();
      const event = new MouseEvent("click", {
        button: 0,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      targetRow(items[1]).querySelector(".primary-line").dispatchEvent(event);
      const result = await finished;
      assert.equal(result.status, "success");
      assert.equal(result.command, "project-list:add-to-project");
      for (const directory of [betaPath, extraPath])
        assert.ok(lumine.project.getPaths().includes(directory));
      assert.equal(host.isVisible(), false);
      assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    } finally {
      lumine.project.setPaths(previousPaths);
      await lumine.fileWatchClient.settlePendingTeardown();
    }
  });
  it("uses the surviving opener before withdrawal callbacks finish", () => {
    const hub = new lumine.packages.serviceHub.constructor();
    const main = lumine.packages.getActivePackage("project-list").mainModule;
    const newer = {};
    let selected;
    try {
      hub.consume("open-external", "^1", () => ({
        dispose() {
          selected = owner.openExternalService;
        },
      }));
      hub.consume("open-external", "^1", main.consumeOpenExternal.bind(main));
      const current = hub.provide("open-external", "1.0.0", newer);
      assert.equal(owner.openExternalService, newer);
      current.dispose();
      assert.equal(selected, external);
    } finally {
      hub.clear();
    }
  });
});
