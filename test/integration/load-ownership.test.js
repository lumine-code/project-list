const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { setImmediate: yieldToWindow } = require("node:timers/promises");
const fs = require("fs");
const path = require("path");
const { Disposable, Task } = require("lumine");

describe("project-list asynchronous load ownership", () => {
  let list, directory, configPath, cachePath, tasks, service, serviceConnection;

  function writeConfig(title) {
    fs.writeFileSync(configPath, JSON.stringify([{ title, paths: [directory], scan: true }]));
  }

  function writeRoots(count) {
    const paths = Array.from({ length: count }, (_, i) => path.join(directory, "root-" + i));
    fs.writeFileSync(
      configPath,
      JSON.stringify([
        { title: "First", paths, scan: true, tags: ["first"] },
        { title: "Later", paths, scan: "*", tags: ["later"] },
      ]),
    );
    return paths;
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

    directory = fs.realpathSync.native(globalThis.createTempDirectory("project-list-owned-"));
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
    t.mock.method(list, "createScanTask", () => {
      const callbacks = new Map();
      const task = {
        start(dirPath, patterns) {
          task.dirPath = dirPath;
          task.patterns = patterns;
          tasks.push(task);
        },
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
      assert.equal(tasks.length, 0);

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
      assert.deepEqual(globalThis.callArgs(changed), [[project]]);
      assert.equal(await service.ensureIndex(), project);
      assert.equal(tasks.length, 1);
      assert.equal(list.windowLists.size, 0);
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

  it("shares scan keys across patterns without copying progress for title-only consumers", async (t) => {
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
    const first = key.mock.calls.find((call) => call.arguments[0]?.title === "one-folder")
      .arguments[0];
    assert.ok(!items.includes(first));
    tasks[1].deliver(["one-folder", "two-folder"]);
    await pending;
    assert.deepEqual(
      list.items.map((item) => item.title),
      ["First", "Second", "one-folder", "two-folder"],
    );
    assert.equal(list.items[2], first);
    assert.equal(key.mock.calls.filter((call) => call.arguments[0] === first).length, 1);
    assert.equal(slice.mock.callCount(), 0);
  });

  it("reuses a bounded pool and keeps the first matching tags per root", async () => {
    const roots = writeRoots(32);
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length > 0);
    assert.equal(tasks.length, 4);
    const workers = new Set(tasks);
    const seen = new Map();
    for (let i = 0; i < roots.length * 2; i++) {
      const task = tasks[i];
      assert.ok(workers.has(task));
      const { dirPath, patterns } = task;
      assert.equal(patterns, seen.has(dirPath) ? "*" : "*/");
      seen.set(dirPath, (seen.get(dirPath) ?? 0) + 1);
      task.deliver(patterns === "*/" ? ["shared"] : ["shared", "extra"]);
      await flush();
    }
    const { items, status } = await pending;
    assert.equal(status, null);
    assert.equal(list.createScanTask.mock.callCount(), 4);
    for (const task of workers) assert.equal(task.terminate.mock.callCount(), 1);
    for (const root of roots) assert.equal(seen.get(root + path.sep), 2);
    assert.equal(items.length, 2 + roots.length * 2);
    for (const item of items.slice(2))
      assert.deepEqual(item.tags, [item.title === "shared" ? "first" : "later"]);
  });

  it("publishes complete roots independently while another scan is between patterns", async () => {
    const roots = writeRoots(2);
    const snapshots = [];
    const publish = ({ items }) => snapshots.push(items.map((item) => item.title));
    const first = list.loadProjects({ loadCache: false, shared: true, publish });
    await conditionPromise(() => tasks.length === 2);
    tasks[0].deliver(["one"]);
    await conditionPromise(() => tasks.length === 3);
    assert.deepEqual(snapshots, [["First", "Later"]]);
    const joined = [];
    const second = list.loadProjects({
      loadCache: false,
      shared: true,
      publish: ({ items }) => joined.push(items.map((item) => item.title)),
    });
    assert.deepEqual(joined, snapshots);
    tasks[1].deliver(["two"]);
    await conditionPromise(() => tasks.length === 4);
    tasks[3].deliver(["two", "other"]);
    await conditionPromise(() => snapshots.length === 2);
    assert.deepEqual(snapshots[1], ["First", "Later", "two", "other"]);
    assert.deepEqual(joined, snapshots);
    assert.deepEqual(list.items, []);
    assert.equal(fs.existsSync(cachePath), false);
    tasks[2].deliver(["one", "extra"]);
    const [result, shared] = await Promise.all([first, second]);
    assert.equal(result.items, shared.items);
    assert.deepEqual(joined, snapshots);
    assert.deepEqual(snapshots[2], ["First", "Later", "two", "other", "one", "extra"]);
    assert.deepEqual(
      result.items.slice(2).map(({ paths, tags }) => [paths[0], tags[0]]),
      [
        [path.join(roots[1], "two") + path.sep, "first"],
        [path.join(roots[1], "other") + path.sep, "later"],
        [path.join(roots[0], "one") + path.sep, "first"],
        [path.join(roots[0], "extra") + path.sep, "later"],
      ],
    );
  });

  it("reconciles watcher startup without replacing a fresh scan or missing a config edit", async () => {
    const loading = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    const operation = list.activeOperation;
    const readyDuringScan = list.reloadConfig(true);
    assert.equal(list.activeOperation, operation);
    await readyDuringScan;
    tasks[0].deliver(["discovered"]);
    await loading;
    const readyAfterScan = list.reloadConfig(true);
    assert.equal(list.activeOperation, null);
    await readyAfterScan;
    assert.equal(tasks.length, 1);
    writeConfig("New configuration");
    const replacement = list.reloadConfig(true);
    await conditionPromise(() => tasks.length === 2);
    tasks[1].deliver(["updated"]);
    await replacement;
    assert.deepEqual(
      list.items.map((item) => item.title),
      ["New configuration", "updated"],
    );
  });

  it("drops an unfinished root if its last pattern fails", async () => {
    writeRoots(1);
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    tasks[0].deliver(["partial"]);
    await conditionPromise(() => tasks.length === 2);
    tasks[1].failNative(new Error("worker exited"));
    const result = await pending;
    assert.equal(result.status.type, "error");
    assert.deepEqual(
      result.items.map((item) => item.title),
      ["First", "Later"],
    );
    assert.equal(fs.existsSync(cachePath), false);
  });

  it("publishes a large directory once with ordered, unique entries across batches", async () => {
    const sizes = [];
    const pending = list.loadProjects({
      loadCache: false,
      publish: ({ items }) => sizes.push(items.length),
    });
    await conditionPromise(() => tasks.length === 1);
    const entries = Array.from({ length: 1025 }, (_, i) => "project-" + i);
    tasks[0].deliver([...entries, entries[0]]);
    const { items, status } = await pending;
    assert.equal(status, null);
    assert.deepEqual(sizes, [1, entries.length + 1]);
    assert.deepEqual(
      items.map((item) => item.title),
      ["Original", ...entries],
    );
  });

  if (process.platform === "win32") {
    it("resolves Windows aliases in catalogue order with bounded asynchronous lookups", async (t) => {
      const active = path.join(directory, "active");
      const first = path.join(directory, "alias-first") + path.sep;
      const second = path.join(directory, "alias-second") + path.sep;
      const originalStat = fs.promises.stat;
      const gate = deferred();
      t.after(gate.resolve);
      t.mock.method(lumine.project, "getPaths", () => [active]);
      const sync = t.mock.method(fs, "statSync");
      const reads = [];
      t.mock.method(fs.promises, "stat", async (root, options) => {
        if (!options?.bigint || !root.startsWith?.(directory)) return originalStat(root, options);
        reads.push(root);
        if (root === first) await gate.promise;
        const alias = root === first || root === second || root === active + path.sep;
        return { isDirectory: () => true, dev: 1n, ino: alias ? 42n : 19n };
      });
      const pending = service.ensureIndex();
      await conditionPromise(() => tasks.length === 1);
      const others = Array.from({ length: 64 }, (_, i) => "other-" + i);
      tasks[0].deliver(["alias-first", "alias-second", ...others]);
      await conditionPromise(() => reads.includes(second));
      assert.equal(service.getCurrentProject(), null);
      assert.ok(reads.length <= 17); // active root and one batch of candidates
      gate.resolve();
      assert.equal((await pending).title, "alias-first");
      assert.ok(reads.length <= 17);
      assert.equal(
        sync.mock.calls.some(
          ({ arguments: [root, options] }) => options?.bigint && root.startsWith?.(directory),
        ),
        false,
      );
    });

    it("retires the index without waiting for a slow Windows identity lookup", async (t) => {
      const gate = deferred();
      t.after(gate.resolve);
      const active = path.join(directory, "active");
      t.mock.method(lumine.project, "getPaths", () => [active]);
      const originalStat = fs.promises.stat;
      let reads = 0;
      t.mock.method(fs.promises, "stat", async (root, options) => {
        if (!options?.bigint || !root.startsWith?.(directory)) return originalStat(root, options);
        reads++;
        return gate.promise;
      });
      const committed = list.items;
      const pending = service.ensureIndex();
      await conditionPromise(() => tasks.length === 1);
      tasks[0].deliver(["candidate"]);
      await conditionPromise(() => reads === 1);
      list.clearCache();
      assert.equal(await Promise.race([pending, yieldToWindow("still waiting")]), undefined);
      gate.resolve();
      await flush();
      assert.equal(reads, 1);
      assert.equal(list.items, committed);
      assert.equal(service.getCurrentProject(), null);
    });
  }

  for (const stop of ["supersede", "deactivate", "failure"]) {
    it(`discards queued scans and a partially prepared directory on ${stop}`, async (t) => {
      writeRoots(32);
      const pending = list.updateView(false);
      await conditionPromise(() => tasks.length === 4);
      const operation = list.activeOperation;
      const prepare = t.mock.method(list, "prepareItem");
      const entries = Array.from({ length: 4096 }, (_, i) => "old-" + i);
      tasks[0].deliver(entries);
      const prepared = prepare.mock.callCount();
      assert.ok(prepared > 0 && prepared < entries.length);
      assert.equal(operation.items.length, 2);
      if (stop === "failure") tasks[1].failNative(new Error("worker exited"));
      if (stop === "deactivate") await lumine.packages.deactivatePackage("project-list");
      if (stop === "supersede") {
        writeConfig("Replacement");
        const replacement = list.updateView(false);
        await conditionPromise(() => tasks.length === 5);
        tasks[4].deliver(["new"]);
        await replacement;
      }
      const result = await pending;
      if (stop === "failure") assert.equal(result.status.type, "error");
      else assert.equal(result, undefined);
      for (const task of tasks.slice(0, 4)) {
        task.deliver(["late"]);
        assert.equal(task.terminate.mock.callCount(), 1);
      }
      await yieldToWindow();
      assert.equal(operation.tasks.size, 0);
      assert.equal(operation.items.length, 2);
      assert.equal(tasks.length, stop === "supersede" ? 5 : 4);
      if (stop === "supersede") {
        const saved = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        assert.deepEqual(
          saved.items.map((item) => item.title),
          ["Replacement", "new"],
        );
        assert.equal(lumine.window.broadcast.mock.callCount(), 1);
      } else {
        assert.equal(fs.existsSync(cachePath), false);
        assert.equal(lumine.window.broadcast.mock.callCount(), 0);
      }
    });
  }

  it("retires siblings and leaves queued scans untouched when a fork fails", async () => {
    writeRoots(32);
    const error = new Error("Cannot start scan");
    list.createScanTask.mock.mockImplementationOnce(() => {
      throw error;
    }, 1);
    const { status } = await list.updateView(false);
    assert.equal(status.message, `buildCache: ${error}`);
    assert.equal(list.createScanTask.mock.callCount(), 2);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].terminate.mock.callCount(), 1);
    assert.equal(fs.existsSync(cachePath), false);
    assert.equal(lumine.window.broadcast.mock.callCount(), 0);
  });

  it("handles a synchronous send error on a reused worker", async (t) => {
    writeRoots(8);
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 4);
    t.mock.method(tasks[0], "start", () => {
      throw new Error("Cannot send to terminated process");
    });
    tasks[0].deliver(["done"]);
    const { status } = await pending;
    assert.match(status.message, /Cannot send to terminated process/);
    assert.equal(tasks.length, 4);
    for (const task of tasks) assert.equal(task.terminate.mock.callCount(), 1);
    assert.equal(fs.existsSync(cachePath), false);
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
    assert.equal(operation.clients.size, 0);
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

  it("preserves the real Task scan protocol and cache format", async (t) => {
    list.createScanTask.mock.restore();
    const start = t.mock.method(Task.prototype, "start");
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
      start.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [directory + path.sep, "scan-*"]),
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
