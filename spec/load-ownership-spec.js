const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const { Disposable, Task } = require("lumine");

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

  beforeEach(async () => {
    list = (await lumine.packages.activatePackage("project-list")).mainModule.projectList;
    let watcher;
    await conditionPromise(() => {
      watcher = [...list.disposables.disposables].find((resource) => resource.ready?.then);
      return watcher;
    });
    await watcher.ready;
    advanceClock(100);
    await flush();

    directory = fs.realpathSync.native(temp.mkdirSync("project-list-owned-"));
    configPath = path.join(directory, "projects.json");
    cachePath = path.join(directory, "cache", "projects.json");
    writeConfig("Original");
    list.configPath = configPath;
    spyOn(list, "getCacheDirectoryPath").and.returnValue(path.dirname(cachePath));
    spyOn(list, "getCachePath").and.returnValue(cachePath);
    spyOn(lumine.window, "broadcast").and.resolveTo();
    lumine.config.set("project-list.checkExists", false);
    tasks = [];
    spyOn(Task, "once").and.callFake(() => {
      const callbacks = new Map();
      const task = {
        on(name, callback) {
          callbacks.set(name, callback);
          if (name === "project-list:entries") task.queuedEntries = callback;
          return new Disposable(() => callbacks.delete(name));
        },
        terminate: jasmine.createSpy("terminate").and.returnValue(true),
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

  it("prepares the current project through the service without opening a picker", async () => {
    lumine.project.setPaths([directory]);
    const changed = jasmine.createSpy("current project changed");
    const observation = service.onDidChangeCurrentProject(changed);
    try {
      expect(service.getCurrentProject()).toBeNull();
      expect(tasks.length).toBe(0);

      const controller = new AbortController();
      const cancelled = service.ensureIndex({ signal: controller.signal });
      await conditionPromise(() => tasks.length === 1);
      const operation = list.activeOperation;
      const pending = service.ensureIndex();
      expect(operation.clients.size).toBe(2);
      controller.abort();
      expect(await cancelled).toBeUndefined();
      expect(operation.controller.signal.aborted).toBe(false);

      tasks[0].deliver([]);
      const project = await pending;
      expect(project?.title).toBe("Original");
      expect(service.getCurrentProject()).toBe(project);
      expect(changed).toHaveBeenCalledOnceWith(project);
      expect(await service.ensureIndex()).toBe(project);
      expect(tasks.length).toBe(1);
      expect(list.windowLists.size).toBe(0);
    } finally {
      observation.dispose();
    }
  });

  it("joins a forced refresh and stops reporting results when the provider retires", async () => {
    const refresh = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    const operation = list.activeOperation;
    const pending = service.ensureIndex();
    expect(list.activeOperation).toBe(operation);
    expect(operation.clients.size).toBe(2);

    await lumine.packages.deactivatePackage("project-list");
    expect(await pending).toBeUndefined();
    expect(await service.ensureIndex()).toBeUndefined();
    await refresh;
    expect(tasks.length).toBe(1);
    expect(tasks[0].terminate).toHaveBeenCalledTimes(1);
  });

  it("settles and stops a scan on deactivation without changing cache or committed entries", async () => {
    const committed = list.items;
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    await lumine.packages.deactivatePackage("project-list");
    tasks[0].deliver(["late-folder"]);
    await expectAsync(pending).toBeResolved();

    expect(list.items).toBe(committed);
    expect(tasks[0].terminate).toHaveBeenCalled();
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(lumine.window.broadcast).not.toHaveBeenCalled();
  });

  it("keeps a newer refresh and ignores the previous worker's queued result", async () => {
    const first = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    writeConfig("Newest");
    list.clearCache();
    const second = list.updateView(false);
    await flush();
    expect(tasks.length).toBe(2);
    if (tasks[1]) tasks[1].deliver(["new-folder"]);
    else tasks[0].deliver(["old-folder"]);
    await second;
    tasks[0].deliver(["late-old-folder"]);
    await first;

    expect(list.items.map((item) => item.title)).toEqual(["Newest", "new-folder"]);
    expect(JSON.parse(fs.readFileSync(cachePath, "utf8")).items.map((item) => item.title)).toEqual([
      "Newest",
      "new-folder",
    ]);
  });

  it("shares scan keys across workers without copying progress for title-only consumers", async () => {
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
    const slice = spyOn(items, "slice").and.callThrough();
    const key = spyOn(list, "projectKey").and.callThrough();
    tasks[0].deliver(["one-folder"]);
    await conditionPromise(() => tasks.length === 2);
    const first = items.find((item) => item.title === "one-folder");
    tasks[1].deliver(["one-folder", "two-folder"]);
    await pending;
    expect(list.items.map((item) => item.title)).toEqual([
      "First",
      "Second",
      "one-folder",
      "two-folder",
    ]);
    expect(key.calls.allArgs().filter(([item]) => item === first)).toHaveSize(1);
    expect(slice).not.toHaveBeenCalled();
  });

  it("does not expose partial worker data as the committed cache", async () => {
    const committed = list.items;
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);

    expect(list.items).toBe(committed);
    expect(fs.existsSync(cachePath)).toBe(false);
    tasks[0].deliver(["ready-folder"]);
    await pending;
    expect(list.items.map((item) => item.title)).toEqual(["Original", "ready-folder"]);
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
        expect(operation.items.map(({ title }) => title)).toEqual(["Original"]);
      }
      task.failNative(error);
      if (operation.tasks.has(task))
        throw new Error("Native worker failure did not settle the scan.");
      const publication = await pending;
      task.deliver(["late"]);

      expect(publication.status).toEqual({
        type: "error",
        message: `buildCache: ${error}`,
        sticky: true,
      });
      expect(list.items.map(({ title }) => title)).toEqual(["Original"]);
      expect(list.activeOperation).toBeNull();
      expect(task.terminate).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(cachePath)).toBe(false);
      expect(lumine.window.broadcast).not.toHaveBeenCalled();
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
    expect(tasks.length).toBe(2);
    if (tasks[1]) tasks[1].deliver(["current"]);
    else tasks[0].deliver(["outdated"]);
    await current;
    tasks[0].deliver(["late-outdated"]);
    await pending;

    expect(list.getCurrentProject()?.title).toBe("current");
    expect(list.items.some((item) => item.title.includes("outdated"))).toBe(false);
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
    expect(list.activeOperation).toBe(operation);
    firstController.abort();
    expect(await first).toBeUndefined();
    expect(operation.controller.signal.aborted).toBe(false);
    tasks[0].deliver(["shared-folder"]);
    const result = await second;
    expect(result.items.some((item) => item.title === "shared-folder")).toBe(true);
    expect(tasks.length).toBe(1);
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
    expect(operation.clients.size).toBe(0);
    expect(operation.controller.signal.aborted).toBeTrue();
    tasks[0].deliver(["late-folder"]);
    await expectAsync(pending).toBeResolved();

    expect(tasks[0].terminate).toHaveBeenCalled();
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(lumine.window.broadcast).not.toHaveBeenCalled();
  });

  it("rejects changed configuration contents before a queued worker can write cache", async () => {
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    writeConfig("A different configuration with a different size");
    tasks[0].deliver(["obsolete"]);
    await pending;

    expect(list.items).toEqual([]);
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(lumine.window.broadcast).not.toHaveBeenCalled();
  });

  it("does not commit instance state after a cache broadcast outlives disposal", async () => {
    const committed = list.items;
    const broadcast = deferred();
    lumine.window.broadcast.and.returnValue(broadcast.promise);
    const pending = list.updateView(false);
    await conditionPromise(() => tasks.length === 1);
    tasks[0].deliver(["finished"]);
    await conditionPromise(() => lumine.window.broadcast.calls.count() === 1);
    const saved = fs.readFileSync(cachePath, "utf8");
    await lumine.packages.deactivatePackage("project-list");

    broadcast.resolve();
    await pending;
    expect(list.items).toBe(committed);
    expect(fs.readFileSync(cachePath, "utf8")).toBe(saved);
  });

  it("preserves the real Task scan protocol and cache format", async () => {
    Task.once.and.callThrough();
    fs.mkdirSync(path.join(directory, "scan-alpha"));
    fs.mkdirSync(path.join(directory, "scan-beta"));
    fs.writeFileSync(
      configPath,
      JSON.stringify([{ title: "Scanned", paths: [directory], scan: "scan-*" }]),
    );

    await list.updateView(false);

    expect(list.items.map((item) => item.title).sort()).toEqual([
      "Scanned",
      "scan-alpha",
      "scan-beta",
    ]);
    const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    expect(cache.version).toBe(1);
    expect(JSON.stringify(cache.items)).toBe(JSON.stringify(list.items));
    expect(Task.once).toHaveBeenCalledWith(
      path.join(__dirname, "../lib/scan.js"),
      directory + path.sep,
      "scan-*",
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

    expect(publication.status.type).toBe("error");
    expect(tasks[0].terminate).toHaveBeenCalled();
    expect(tasks[1].terminate).toHaveBeenCalled();
    expect(list.items).toEqual(committed);
    expect(fs.existsSync(cachePath)).toBe(false);
  });
});
