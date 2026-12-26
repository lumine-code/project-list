const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const { Disposable, Task } = require("lumine");
const originalTaskOnce = Task.once;

describe("project-list asynchronous load ownership", () => {
  let list, directory, configPath, cachePath, tasks, service, serviceConnection;

  function writeConfig(title) {
    fs.writeFileSync(configPath, JSON.stringify([{ title, paths: [directory], scan: true }]));
  }

  async function flush() {
    for (let turn = 0; turn < 30; turn++) await Promise.resolve();
  }

  function deferred() {
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  beforeEach(async (t) => {
    list = (await lumine.packages.activatePackage("project-list")).mainModule.projectList;
    let watcher;
    await conditionPromise(() => {
      watcher = [...list.disposables.disposables].find((resource) => resource.ready?.then);
      return watcher;
    });
    const initialReload = t.mock.method(list, "clearCache");
    await watcher.ready;
    await conditionPromise(() => initialReload.mock.callCount() > 0);
    await flush();

    directory = fs.realpathSync.native(temp.mkdirSync("project-list-owned-"));
    configPath = path.join(directory, "projects.json");
    cachePath = path.join(directory, "cache", "projects.json");
    writeConfig("Original");
    list.configPath = configPath;
    const getCacheDirectoryPathResult = path.dirname(cachePath);
    t.mock.method(list, "getCacheDirectoryPath", () => getCacheDirectoryPathResult);
    const getCachePathResult = cachePath;
    t.mock.method(list, "getCachePath", () => getCachePathResult);
    t.mock.method(lumine.window, "broadcast", async () => {});
    lumine.config.set("project-list.checkExists", false);
    tasks = [];
    t.mock.method(Task, "once", () => {
      const callbacks = new Map();
      const task = {
        on(name, callback) {
          callbacks.set(name, callback);
          if (name === "project-list:entries") task.queuedEntries = callback;
          return new Disposable(() => callbacks.delete(name));
        },
        terminate: t.mock.fn(() => true),
        deliver(entries) {
          task.queuedEntries(entries);
          callbacks.get("task:completed")?.();
        },
        fail(error) {
          callbacks.get("task:error")?.(error);
        },
        failNative(error) {
          callbacks.get("task:failed")?.(error);
        },
      };
      tasks.push(task);
      return task;
    });
    serviceConnection = lumine.packages.serviceHub.consume("project-list", "^1.0.0", (provided) => {
      service = provided;
    });
  });

  afterEach(async () => {
    serviceConnection?.dispose();
    if (lumine.packages.isPackageActive("project-list")) {
      await lumine.packages.deactivatePackage("project-list");
    }
  });

  it("prepares the current project through the service without opening a picker", async (t) => {
    lumine.project.setPaths([directory]);
    const changed = t.mock.fn();
    const observation = service.onDidChangeCurrentProject(changed);
    try {
      assert.equal(service.getCurrentProject(), null);
      assert.ok(tasks.length === 0);

      const controller = new AbortController();
      const cancelled = service.ensureIndex({ signal: controller.signal });
      await conditionPromise(() => tasks.length === 1);
      const operation = list.activeOperation;
      const pending = service.ensureIndex();
      assert.equal(operation.clients.size, 2);
      controller.abort();
      assert.equal(await cancelled, undefined);
      assert.equal(operation.controller.signal.aborted, false);

      tasks[0].deliver([]);
      const project = await pending;
      assert.equal(project?.title, "Original");
      assert.equal(service.getCurrentProject(), project);
      assert.deepEqual(
        changed.mock.calls.map((call) => call.arguments),
        [[project]],
      );
      assert.equal(await service.ensureIndex(), project);
      assert.equal(tasks.length, 1);
      assert.ok(list.windowLists.size === 0);
    } finally {
      observation.dispose();
    }
  });

  it("joins a forced refresh and stops reporting results when the provider retires", async () => {
    const refresh = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    const operation = list.activeOperation;
    const pending = service.ensureIndex();
    assert.equal(list.activeOperation, operation);
    assert.equal(operation.clients.size, 2);

    await lumine.packages.deactivatePackage("project-list");
    assert.equal(await pending, undefined);
    assert.equal(await service.ensureIndex(), undefined);
    await refresh;
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].terminate.mock.callCount(), 1);
  });

  it("settles and stops a scan on deactivation without changing cache or committed entries", async () => {
    const committed = list.items;
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    await lumine.packages.deactivatePackage("project-list");
    tasks[0].deliver(["late-folder"]);
    await assert.doesNotReject(pending);

    assert.equal(list.items, committed);
    assert.ok(tasks[0].terminate.mock.callCount() > 0);
    assert.equal(fs.existsSync(cachePath), false);
    assert.equal(lumine.window.broadcast.mock.callCount(), 0);
  });

  it("keeps a newer refresh and ignores the previous worker's queued result", async () => {
    const first = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    writeConfig("Newest");
    list.clearCache();
    const second = list.updateView(false);
    await flush();
    assert.equal(tasks.length, 2);
    if (tasks[1]) tasks[1].deliver(["new-folder"]);
    else tasks[0].deliver(["old-folder"]);
    await second;
    tasks[0].deliver(["late-old-folder"]);
    await first;

    assert.deepEqual(
      list.items.map((item) => item.title),
      ["Newest", "new-folder"],
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(cachePath, "utf8")).items.map((item) => item.title),
      ["Newest", "new-folder"],
    );
  });

  it("shares scan keys across workers without copying progress for title-only consumers", async (t) => {
    fs.writeFileSync(
      configPath,
      JSON.stringify([
        { title: "First", paths: [directory], scan: "one-*" },
        { title: "Second", paths: [directory], scan: "*" },
      ]),
    );
    const pending = service.ensureIndex();
    await conditionPromise(() => tasks.length === 1);
    const items = list.activeOperation.items;
    // MockTracker.method rejects arrays. Observe only this operation's array.
    const slice = t.mock.fn(items.slice);
    Object.defineProperty(items, "slice", { configurable: true, value: slice });
    t.after(() => {
      delete items.slice;
    });
    const key = t.mock.method(list, "projectKey");
    tasks[0].deliver(["one-folder"]);
    await conditionPromise(() => tasks.length === 2);
    const first = items.find((item) => item.title === "one-folder");
    tasks[1].deliver(["one-folder", "two-folder"]);
    await pending;
    assert.deepEqual(
      list.items.map((item) => item.title),
      ["First", "Second", "one-folder", "two-folder"],
    );
    assert.equal(key.mock.calls.filter((call) => call.arguments[0] === first).length, 1);
    assert.equal(slice.mock.callCount(), 0);
  });

  it("does not expose partial worker data as the committed cache", async () => {
    const committed = list.items;
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);

    assert.equal(list.items, committed);
    assert.equal(fs.existsSync(cachePath), false);
    tasks[0].deliver(["ready-folder"]);
    await pending;
    assert.deepEqual(
      list.items.map((item) => item.title),
      ["Original", "ready-folder"],
    );
  });

  for (const withEntries of [false, true]) {
    it(`settles a native worker failure ${withEntries ? "after delivering entries" : "before delivering entries"}`, async () => {
      const pending = list.updateView(false);
      await conditionPromise(() => tasks.length === 1);
      const task = tasks[0];
      const operation = list.activeOperation;
      const error = new Error("Project scan worker exited unexpectedly");
      if (withEntries) {
        task.queuedEntries(["incomplete"]);
        assert.deepEqual(
          operation.items.map(({ title }) => title),
          ["Original"],
        );
      }
      task.failNative(error);
      if (operation.tasks.has(task))
        throw new Error("Native worker failure did not settle the scan.");
      const publication = await pending;
      task.deliver(["late"]);

      assert.deepEqual(publication.status, {
        type: "error",
        message: `buildCache: ${error}`,
        sticky: true,
      });
      assert.deepEqual(
        list.items.map(({ title }) => title),
        ["Original"],
      );
      assert.equal(list.activeOperation, null);
      assert.equal(task.terminate.mock.callCount(), 1);
      assert.equal(fs.existsSync(cachePath), false);
      assert.equal(lumine.window.broadcast.mock.callCount(), 0);
    });
  }

  it("restarts pending scans for a new project generation and matches its latest roots", async () => {
    const currentRoot = path.join(directory, "current");
    fs.mkdirSync(currentRoot);
    lumine.project.setPaths([directory]);
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    lumine.project.setPaths([currentRoot]);
    await flush();
    const current = list.activeLoad;
    assert.equal(tasks.length, 2);
    if (tasks[1]) tasks[1].deliver(["current"]);
    else tasks[0].deliver(["outdated"]);
    await current;
    tasks[0].deliver(["late-outdated"]);
    await pending;

    assert.equal(list.getCurrentProject()?.title, "current");
    assert.equal(
      list.items.some((item) => item.title.includes("outdated")),
      false,
    );
  });

  it("shares a modal scan while retaining the second caller after the first closes", async () => {
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = list.loadProjects({
      loadCache: false,
      signal: firstController.signal,
      shared: true,
    });
    await conditionPromise(() => tasks.length === 1);
    const operation = list.activeOperation;
    const second = list.loadProjects({
      loadCache: false,
      signal: secondController.signal,
      shared: true,
    });
    assert.equal(list.activeOperation, operation);
    firstController.abort();
    assert.equal(await first, undefined);
    assert.equal(operation.controller.signal.aborted, false);
    tasks[0].deliver(["shared-folder"]);
    const result = await second;
    assert.equal(
      result.items.some((item) => item.title === "shared-folder"),
      true,
    );
    assert.equal(tasks.length, 1);
  });

  it("abandons a source load when its caller aborts without writing a cache", async () => {
    const controller = new AbortController();
    const pending = list.loadProjects({
      loadCache: false,
      signal: controller.signal,
      publish: null,
    });
    await conditionPromise(() => tasks.length === 1);
    const operation = list.activeOperation;
    controller.abort();
    assert.ok(operation.clients.size === 0);
    assert.equal(operation.controller.signal.aborted, true);
    tasks[0].deliver(["late-folder"]);
    await assert.doesNotReject(pending);

    assert.ok(tasks[0].terminate.mock.callCount() > 0);
    assert.equal(fs.existsSync(cachePath), false);
    assert.equal(lumine.window.broadcast.mock.callCount(), 0);
  });

  it("rejects changed configuration contents before a queued worker can write cache", async () => {
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    writeConfig("A different configuration with a different size");
    tasks[0].deliver(["obsolete"]);
    await pending;

    assert.deepEqual(list.items, []);
    assert.equal(fs.existsSync(cachePath), false);
    assert.equal(lumine.window.broadcast.mock.callCount(), 0);
  });

  it("does not commit instance state after a cache broadcast outlives disposal", async () => {
    const committed = list.items;
    const broadcast = deferred();
    const mockResult = broadcast.promise;
    lumine.window.broadcast.mock.mockImplementation(() => mockResult);
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    tasks[0].deliver(["finished"]);
    await conditionPromise(() => lumine.window.broadcast.mock.callCount() === 1);
    const saved = fs.readFileSync(cachePath, "utf8");
    await lumine.packages.deactivatePackage("project-list");

    broadcast.resolve();
    await pending;
    assert.equal(list.items, committed);
    assert.equal(fs.readFileSync(cachePath, "utf8"), saved);
  });

  it("preserves the real Task scan protocol and cache format", async () => {
    Task.once.mock.mockImplementation(originalTaskOnce);
    fs.mkdirSync(path.join(directory, "scan-alpha"));
    fs.mkdirSync(path.join(directory, "scan-beta"));
    fs.writeFileSync(
      configPath,
      JSON.stringify([{ title: "Scanned", paths: [directory], scan: "scan-*" }]),
    );

    await list.updateView(false);

    assert.deepEqual(list.items.map((item) => item.title).sort(), [
      "Scanned",
      "scan-alpha",
      "scan-beta",
    ]);
    const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    assert.equal(cache.version, 1);
    assert.equal(JSON.stringify(cache.items), JSON.stringify(list.items));
    assert.ok(
      Task.once.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          path.join(__dirname, "../../lib/scan.js"),
          directory + path.sep,
          "scan-*",
        ]),
      ),
    );
  });

  it("settles sibling workers when one scan fails and ignores their queued entries", async () => {
    const other = path.join(directory, "other");
    fs.mkdirSync(other);
    fs.writeFileSync(
      configPath,
      JSON.stringify([{ title: "Both roots", paths: [directory, other], scan: true }]),
    );
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 2);
    tasks[0].fail("Unable to scan the first root");
    const publication = await pending;
    const committed = list.items.slice();
    tasks[1].deliver(["late-other-root"]);

    assert.equal(publication.status.type, "error");
    assert.ok(tasks[0].terminate.mock.callCount() > 0);
    assert.ok(tasks[1].terminate.mock.callCount() > 0);
    assert.deepEqual(list.items, committed);
    assert.equal(fs.existsSync(cachePath), false);
  });
});
