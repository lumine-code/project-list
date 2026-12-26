const {
  CompositeDisposable,
  Disposable,
  Emitter,
  ServiceSelection,
  watchFile,
  Task,
  waitWithSignal,
} = require("lumine");
const fs = require("fs");
const path = require("path");
const { setImmediate: yieldToWindow } = require("node:timers/promises");
const globLoader = require("./glob-loader");
const { normalizeSeparators, withTrailingSeparator, matchProject } = require("./project-roots");

const MAX_SCAN_WORKERS = 4;
const SCAN_BATCH_SIZE = 256;

// Workers pull from one root iterator. Keep a root private until every pattern
// has finished, in configuration order so the first match decides the tags.
function* scanJobs(roots) {
  for (const [dirPath, scans] of roots) {
    const pending = [];
    let remaining = scans.size;
    for (const scan of scans.values()) {
      yield { dirPath, ...scan, pending, last: --remaining === 0 };
    }
  }
}

const CACHE_UPDATED_CHANNEL = "project-list:cache-updated";
// Older caches discarded unavailable roots and cannot describe a complete
// project safely. Rebuild them from the configuration rather than adopting one.
const CACHE_VERSION = 1;

class ProjectList {
  constructor() {
    // initialize
    this.items = [];
    this.restart = true;
    this.restarting = false;
    this.currentProject = null;
    this.cacheFingerprint = null;
    this.loadRevision = 0;
    this.activeOperation = null;
    this.activeLoad = null;
    this.emitter = new Emitter();

    this.configPath = null;
    this.selectListHost = null;
    this.selectList = null;
    this.windowLists = new Map();
    this.launcherSelection = new ServiceSelection();

    // create disposables
    this.disposables = new CompositeDisposable(this.launcherSelection);

    // watch required config
    this.disposables.add(
      lumine.config.observe("project-list.useCache", (value) => {
        this.setConfigOption("useCache", value);
      }),
      lumine.config.observe("project-list.checkExists", (value) => {
        this.setConfigOption("checkExists", value);
      }),
      lumine.config.observe("project-list.parseTitleTags", (value) => {
        this.setConfigOption("parseTitleTagsEnabled", value);
      }),
    );

    // track the project matching the current window
    this.disposables.add(
      lumine.project.onDidChangePaths(() => {
        const operation = this.activeOperation;
        if (operation) {
          this.invalidateLoad("project-changed");
          for (const record of this.windowLists.values())
            record.model.cancelSource("project-changed");
          this.restart = true;
        }
        this.findCurrentProject();
        if (operation) void this.updateView(operation.loadCache);
      }),
    );

    // sync cache updates from other windows
    this.disposables.add(
      lumine.window.onDidReceive(CACHE_UPDATED_CHANNEL, (cacheFingerprint) => {
        this.handleCacheUpdate(cacheFingerprint);
      }),
    );

    // add global & local shortcuts
    this.disposables.add(
      lumine.commands.add("lumine-workspace", {
        "project-list:toggle": (event) => this.ensureSelectList(event.context?.window).toggle(),
        "project-list:add-project": {
          description: "Save a named set of folders and tags in the project list.",
          didDispatch: (event) =>
            require("./add-project")(
              this,
              event.context?.window ?? lumine.workspace.getMainWindow(),
            ),
        },
        "project-list:edit": {
          description: "Open the configuration that decides which projects are listed.",
          didDispatch: () => this.editConfig(),
        },
      }),
    );

    // Resolving and watching the user config both touch the filesystem. They
    // are startup maintenance, not part of registering the package's public
    // commands or service, so leave them until the activation batch yields.
    queueMicrotask(() => {
      if (!this.disposables.disposed) void this.observeConfigFile();
    });
  }

  ensureSelectList(window = lumine.workspace.getMainWindow()) {
    if (this.windowLists.has(window)) return this.windowLists.get(window).host;
    const record = { window, editor: null };

    const selectListOptions = {
      emptyMessage: "No matches found",
      items: [],
      // A project is rebuilt from the config or the cache on every scan, so no
      // object survives; its title and paths are what identify it.
      getItemId: (item) => this.projectKey(item),
      search: {
        getFilterText: (item) => item.text,
        algorithm: "fuzzaldrin",
        ignoreDiacritics: true,
        scoreModifier: (score, item) => {
          // Bonus for shorter titles (common/important projects)
          const titleBonus = 1 / Math.sqrt(item.title.length);
          // Bonus for fewer tags (general projects)
          const tagBonus = 1 / Math.sqrt((item.tags?.length || 0) + 1);
          return score * titleBonus * tagBonus;
        },
      },
      renderItem: (item, options) => this.renderItem(item, options),
      source: {
        mode: "snapshot",
        loadingMessage: "Indexing projects…",
        load: async ({ signal, publish }) => {
          let published;
          const result = await this.loadProjects({
            loadCache: this.nextLoadUsesCache !== false,
            signal,
            publish:
              publish &&
              ((progress) => {
                published = progress.items;
                return publish(progress);
              }),
            shared: true,
          });
          // The dialog drains its progress queue before applying this result.
          // Keep the last complete rows while cache writes and matching finish.
          if (
            published &&
            published.length === result?.items.length &&
            published.every((item, index) => item === result.items[index])
          )
            return { status: result.status };
          return result;
        },
      },
      commands: {
        "project-list:open": {
          description: "Choose how and where to open the selected project.",
          didDispatch: ({ detail }) => this.performAction(detail.item, "choose-opener", window),
        },
        "project-list:open-in-new-window": {
          description: "Open the project in a new window.",
          didDispatch: ({ detail }) => this.performAction(detail.item, "open-in-new-window"),
        },
        "project-list:open-in-this-window": {
          description: "Open the project here, restoring the editors it was last left with.",
          didDispatch: ({ detail }) => this.performAction(detail.item, "open-in-this-window"),
        },
        "project-list:add-to-project": {
          description: "Add the project paths to the folders of the current window.",
          didDispatch: ({ detail }) => this.performAction(detail.item, "add-to-project"),
        },
        "project-list:insert-paths": {
          description: "Insert the project paths into the active editor.",
          didDispatch: ({ detail }) => this.performAction(detail.item, "insert-paths", window),
        },
        "project-list:copy-paths": {
          description: "Copy the project paths to the clipboard.",
          didDispatch: ({ detail }) => this.performAction(detail.item, "copy-paths"),
        },
        "project-list:open-in-dev-mode": {
          description: "Open the project in a new window in dev mode.",
          didDispatch: ({ detail }) => this.performAction(detail.item, "open-in-dev-mode"),
        },
        "project-list:open-in-safe-mode": {
          description: "Open the project in a new window in safe mode.",
          didDispatch: ({ detail }) => this.performAction(detail.item, "open-in-safe-mode"),
        },
        "project-list:refresh": {
          description: "Rebuild the list from the config file, skipping the cache.",
          didDispatch: () => this.updateView(false),
        },
        "project-list:open-external": {
          description: "Open each project folder in the default external program.",
          didDispatch: ({ detail }) => this.performAction(detail.item, "open-external"),
        },
        "project-list:show-in-folder": {
          description: "Show each project folder in the system file manager.",
          didDispatch: ({ detail }) => this.performAction(detail.item, "show-in-folder"),
        },
      },
      actions: this.projectActions(window),
    };
    const host = lumine.workspace.addSelectList(selectListOptions, {
      window,
      className: "project-list",
      crumb: "Projects",
    });
    record.host = host;
    record.model = host.getModel();
    record.lease = new CompositeDisposable(
      host.onDidOpen(() => {
        record.editor = window.getEditorContainer().getActiveEmbeddedTextEditor();
        lumine.commands.invalidateAvailability({ target: host.getModel().getElement() });
      }),
      window.onWillDestroy(() => {
        this.windowLists.delete(window);
        record.lease.dispose();
        void host.destroy();
      }),
    );
    this.windowLists.set(window, record);
    if (window.isMain()) {
      this.selectListHost = host;
      this.selectList = record.model;
    }
    return host;
  }

  setOpenExternalService(service) {
    this.openExternalService = service;
    for (const { model } of this.windowLists.values())
      lumine.commands.invalidateAvailability({ target: model.getElement() });
  }

  projectActions(window = lumine.workspace.getMainWindow()) {
    const itemAction = (command, group, options = {}) => ({
      command,
      context: "item",
      group,
      disposition: "close",
      dispatch: "local",
      ...options,
    });
    return [
      itemAction("project-list:open-in-new-window", "Open", { primary: true }),
      itemAction("project-list:open", "Open", { disposition: "push" }),
      itemAction("project-list:open-in-this-window", "Open"),
      itemAction("project-list:open-in-dev-mode", "Open"),
      itemAction("project-list:open-in-safe-mode", "Open"),
      itemAction("project-list:open-external", "Open", {
        enabled: () => Boolean(this.openExternalService),
        disabledReason: "The open-external package is not available.",
      }),
      itemAction("project-list:show-in-folder", "Open", {
        enabled: () => Boolean(this.openExternalService),
        disabledReason: "The open-external package is not available.",
      }),
      itemAction("project-list:add-to-project", "Use"),
      itemAction("project-list:insert-paths", "Use", {
        enabled: () => {
          const editor = this.windowLists.get(window)?.editor;
          return Boolean(editor && !editor.isDestroyed() && !editor.isReadOnly());
        },
      }),
      itemAction("project-list:copy-paths", "Use"),
      {
        command: "project-list:refresh",
        context: "dialog",
        group: "List",
        disposition: "stay",
        dispatch: "local",
      },
      {
        command: "project-list:add-project",
        context: "dialog",
        group: "List",
        disposition: "push",
        dispatch: "workspace",
      },
      {
        command: "project-list:edit",
        context: "dialog",
        group: "List",
        disposition: "close",
        dispatch: "workspace",
      },
    ];
  }

  destroy() {
    this.invalidateLoad("disposed");
    this.disposables.dispose();
    this.emitter.dispose();
    for (const record of this.windowLists.values()) {
      record.lease.dispose();
      void record.host.destroy();
    }
    this.windowLists.clear();
    this.selectListHost = null;
    this.selectList = null;
  }

  // A project's identity across scans: its title and the paths it opens.
  projectKey(item) {
    return item ? JSON.stringify([item.title, ...item.paths]) : null;
  }

  getConfigPath() {
    const CSON = require("@lumine-code/season");
    return (this.configPath ??=
      CSON.resolve(path.join(lumine.getConfigDirPath(), "projects")) ||
      path.join(lumine.getConfigDirPath(), "projects.json"));
  }

  getCachePath() {
    return path.join(this.getCacheDirectoryPath(), "projects.json");
  }

  getCacheDirectoryPath() {
    return path.join(lumine.getConfigDirPath(), "compile-cache");
  }

  ensureCacheDirectory() {
    const cacheDir = this.getCacheDirectoryPath();
    if (!fs.existsSync(cacheDir)) {
      fs.mkdirSync(cacheDir, { recursive: true });
    }
    return cacheDir;
  }

  getCacheFingerprint() {
    try {
      const stat = fs.statSync(this.getCachePath());
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  async updateView(loadCache = true) {
    if (this.disposables.disposed) return;
    this.restart = true;
    this.nextLoadUsesCache = loadCache;
    const visible = [...this.windowLists.values()].filter((record) => record.host.isVisible());
    if (visible.length) {
      this.invalidateLoad("refresh");
      return Promise.all(visible.map((record) => record.model.reload()));
    }

    const publication = await this.loadProjects({ loadCache, signal: null, publish: null });
    if (!publication || this.disposables.disposed) return;
    if (this.windowLists.size)
      return Promise.all(
        [...this.windowLists.values()].map((record) => record.model.update(publication)),
      );
    return publication;
  }

  setConfigOption(name, value) {
    const previous = this[name];
    this[name] = value;
    if (previous === undefined || previous === value) return;
    const reload =
      this.activeOperation != null ||
      !this.restart ||
      [...this.windowLists.values()].some((record) => record.host.isVisible());
    this.clearCache();
    this.restart = true;
    for (const record of this.windowLists.values())
      record.model.cancelSource("configuration-changed");
    if (reload) void this.updateView(false);
  }

  invalidateLoad(reason) {
    this.loadRevision++;
    const operation = this.activeOperation;
    this.activeOperation = null;
    this.activeLoad = null;
    this.loadingPublisher = null;
    this.restarting = false;
    if (operation && !operation.controller.signal.aborted) operation.controller.abort(reason);
  }

  isCurrentLoad(operation) {
    return (
      operation != null &&
      !this.disposables.disposed &&
      this.activeOperation === operation &&
      operation.revision === this.loadRevision &&
      !operation.controller.signal.aborted &&
      this.getConfigPath() === operation.configPath &&
      (operation.configFingerprint === undefined ||
        this.getConfigFingerprint(operation.configPath) === operation.configFingerprint)
    );
  }

  assertCurrentLoad(operation) {
    if (this.isCurrentLoad(operation)) return;
    const error = new Error("Project indexing was cancelled.");
    error.name = "AbortError";
    throw error;
  }

  getConfigFingerprint(configPath = this.getConfigPath()) {
    try {
      const stat = fs.statSync(configPath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  async loadProjects({ loadCache = true, signal, publish, shared = false } = {}) {
    if (this.disposables.disposed || signal?.aborted) return;
    if (
      shared &&
      this.isCurrentLoad(this.activeOperation) &&
      this.activeOperation.loadCache === loadCache
    )
      return this.joinLoad(this.activeOperation, { signal, publish });
    if (!this.activeOperation && !this.restart && loadCache) {
      return { items: this.items ?? [], status: this.loadStatus };
    }
    this.invalidateLoad("superseded");
    const operation = {
      revision: this.loadRevision,
      controller: new AbortController(),
      loadCache,
      clients: new Set(),
      useCache: this.useCache,
      checkExists: this.checkExists,
      configPath: this.getConfigPath(),
      cachePath: this.getCachePath(),
      cacheDirectoryPath: this.getCacheDirectoryPath(),
      items: null,
      tasks: new Set(),
    };
    this.activeOperation = operation;
    this.restarting = true;
    const pending = this.performLoadProjects(operation)
      .catch((error) => {
        if (error?.name === "AbortError") return;
        throw error;
      })
      .finally(() => {
        if (this.activeOperation === operation) {
          this.activeOperation = null;
          this.activeLoad = null;
          this.restarting = false;
          this.nextLoadUsesCache = true;
        }
      });
    this.activeLoad = operation.promise = pending;
    return this.joinLoad(operation, { signal, publish });
  }

  async ensureIndex({ signal } = {}) {
    const loadCache = this.activeOperation?.loadCache ?? this.nextLoadUsesCache !== false;
    const publication = await this.loadProjects({ loadCache, signal, shared: true });
    if (publication && !signal?.aborted && !this.disposables.disposed)
      return this.getCurrentProject();
  }

  joinLoad(operation, { signal, publish }) {
    const client = { signal, publish };
    operation.clients.add(client);
    const release = () => {
      if (!operation.clients.delete(client)) return;
      if (!operation.clients.size && this.isCurrentLoad(operation))
        operation.controller.abort("no-consumers");
    };
    // Release synchronously on cancellation so a replacement scan can start immediately.
    const pending = waitWithSignal(operation.promise, signal, release).finally(release);
    if (operation.items && publish && !signal?.aborted)
      void publish({ items: operation.items.slice(), loadingBadge: operation.items.length });
    return pending;
  }

  async performLoadProjects(operation) {
    this.assertCurrentLoad(operation);
    const errors = [];

    if (operation.loadCache && operation.useCache) {
      try {
        this.loadCache(operation);
      } catch (err) {
        errors.push(`loadCache: ${err}`);
      }
    }

    if (!operation.items) {
      try {
        await this.buildCache(operation);
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        errors.push(`buildCache: ${err}`);
      }
    }

    this.assertCurrentLoad(operation);
    const items = operation.items ?? [];
    const current = await waitWithSignal(
      matchProject(items, lumine.project.getPaths(), operation.controller.signal),
      operation.controller.signal,
      () => null,
    );
    this.assertCurrentLoad(operation);
    this.items = items;
    this.indexedConfigFingerprint = operation.configFingerprint;
    if (operation.cacheFingerprint !== undefined)
      this.cacheFingerprint = operation.cacheFingerprint;
    this.restart = false;
    this.loadStatus = errors.length
      ? { type: "error", message: errors.join("\n"), sticky: true }
      : null;
    this.setCurrentProject(current);
    this.assertCurrentLoad(operation);
    return {
      items: this.items,
      // A cache failure is not an answer to the query, so it survives typing
      // rather than vanishing on the first keystroke.
      status: this.loadStatus,
    };
  }

  async updateViewSchedule() {
    this.invalidateLoad("configuration-changed");
    this.restart = true;
    if ([...this.windowLists.values()].some((record) => record.host.isVisible())) {
      await this.updateView();
    }
  }

  updateLoading(operation) {
    if (!this.isCurrentLoad(operation)) return;
    const clients = [...operation.clients].filter(
      (client) => client.publish && !client.signal?.aborted,
    );
    const visible = clients.length
      ? []
      : [...this.windowLists.values()].filter((record) => record.host.isVisible());
    // A title-only service client needs the final result, not a copy of the
    // growing catalogue after every worker response.
    if (!clients.length && !visible.length) return;
    const publication = { items: operation.items.slice(), loadingBadge: operation.items.length };
    if (clients.length) return Promise.all(clients.map((client) => client.publish(publication)));
    return Promise.all(visible.map((record) => record.model.update(publication)));
  }

  throwIfAborted(signal) {
    if (!signal?.aborted) return;
    const error = new Error("Project indexing was cancelled.");
    error.name = "AbortError";
    throw error;
  }

  async ensureConfigFile() {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) {
      await fs.promises.mkdir(path.dirname(configPath), { recursive: true });
      if (this.disposables.disposed) return;
      try {
        await fs.promises.writeFile(configPath, "[]", { flag: "wx" });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
  }

  async reloadConfig(initial = false) {
    if (this.disposables.disposed) return;
    // Watcher readiness reconciles a potentially stale startup cache. It
    // must not cancel an opening picker already reading this configuration
    // or replace its finished results with the start of a duplicate scan.
    const operation = this.activeOperation;
    if (initial && !this.configReloadNeeded) {
      if (
        operation &&
        this.isCurrentLoad(operation) &&
        (operation.items === null || operation.configFingerprint !== undefined)
      )
        return;
      if (
        !operation &&
        !this.restart &&
        this.indexedConfigFingerprint != null &&
        this.indexedConfigFingerprint === this.getConfigFingerprint()
      )
        return;
    }
    const needed = this.configReloadNeeded || operation != null || !this.restart;
    this.configReloadNeeded = false;
    this.clearCache();
    this.restart = true;
    if (needed || [...this.windowLists.values()].some((record) => record.host.isVisible()))
      await this.updateView(false);
  }

  async observeConfigFile() {
    await this.ensureConfigFile();
    if (this.disposables.disposed) return;
    const watcher = watchFile(this.getConfigPath());
    const reload = debounce((initial) => this.reloadConfig(initial), 100);
    const changed = () => {
      this.configReloadNeeded ||= this.activeOperation != null || !this.restart;
      this.invalidateLoad("configuration-changed");
      for (const record of this.windowLists.values())
        record.model.cancelSource("configuration-changed");
      this.restart = true;
      reload();
    };
    this.disposables.add(
      watcher,
      watcher.onDidChange(changed),
      watcher.onDidInvalidate(changed),
      new Disposable(() => reload.cancel()),
      watcher.onDidError((error) => console.error("Unable to watch project configuration", error)),
    );
    watcher.ready.then(
      () => reload(true),
      () => {},
    );
  }

  async handleCacheUpdate(cacheFingerprint) {
    if (this.restarting) {
      return;
    }
    if (!this.useCache) {
      return;
    }
    if (cacheFingerprint === this.cacheFingerprint) {
      return;
    }
    try {
      if (this.loadCache()) {
        this.findCurrentProject();
        await Promise.all(
          [...this.windowLists.values()].map(({ model }) => model.setItems(this.items)),
        );
      }
    } catch {
      // A stale or malformed cache is rebuilt on the next update. Matching
      // failures are already reported by the affected list.
    }
  }

  renderItem(item, { matchIndices, highlight }) {
    // Text format: "Title #tag1 #tag2"
    let li = document.createElement("li");
    li.classList.add("two-lines");
    let e1 = document.createElement("div");
    e1.classList.add("primary-line");
    const indices = matchIndices || [];

    // Render tags first (visual order) - offset: 0 (tags are first in text)
    let tagOffset = 0;
    if (item.tags) {
      for (let tag of item.tags) {
        let et = document.createElement("span");
        et.classList.add("tag");
        tagOffset += 1; // for #
        et.appendChild(
          highlight(
            tag,
            indices.map((x) => x - tagOffset),
          ),
        );
        tagOffset += tag.length + 1; // tag + space
        e1.appendChild(et);
      }
    }

    // Parse and render [tag] patterns from title (if enabled) - offset: after tags
    if (this.parseTitleTagsEnabled) {
      let titleOffset = tagOffset;
      const titleParts = this.parseTitleTags(item.title);
      for (let part of titleParts) {
        if (part.isTag) {
          let et = document.createElement("span");
          et.classList.add("square");
          let text = "[" + part.text + "]";
          et.appendChild(
            highlight(
              text,
              indices.map((x) => x - titleOffset),
            ),
          );
          titleOffset += text.length;
          e1.appendChild(et);
        } else {
          e1.appendChild(
            highlight(
              part.text,
              indices.map((x) => x - titleOffset),
            ),
          );
          titleOffset += part.text.length;
        }
      }
    } else {
      // Render title as-is - offset: after tags
      e1.appendChild(
        highlight(
          item.title,
          indices.map((x) => x - tagOffset),
        ),
      );
    }

    li.appendChild(e1);
    for (let dirPath of item.paths) {
      let ep = document.createElement("div");
      ep.classList.add("secondary-line");
      const icon = item.devMode
        ? "beaker"
        : item.safeMode
          ? "shield"
          : item.icon
            ? item.icon
            : null;
      const iconTarget = icon
        ? {
            name: icon.startsWith("icon-") ? icon.slice("icon-".length) : icon,
            context: "project-list",
          }
        : {
            path: dirPath,
            context: "project-list",
            hints: { directory: true },
          };
      lumine.icons.applyTo(ep, iconTarget, { classes: ["icon-line"], setData: false });
      let ei = document.createElement("span");
      ei.textContent = dirPath;
      ep.appendChild(ei);
      li.appendChild(ep);
    }
    return li;
  }

  performAction(item, mode = "open-in-new-window", window = lumine.workspace.getMainWindow()) {
    if (!item) return false;
    const data = this.prepareData(item);
    if (mode === "choose-opener" && data.errs.length)
      throw new Error("Every project folder must be available to use Launcher.");
    if (!data.pathsToOpen.length) {
      return false;
    }
    if (mode === "choose-opener") {
      const launcher = this.launcherSelection.current;
      if (!launcher) throw new Error("The Launcher package is not available.");
      const project = { paths: data.pathsToOpen };
      if (item.devMode) project.devMode = true;
      if (item.safeMode) project.safeMode = true;
      return launcher.open({
        pane: window.getEditorContainer().getActivePane(),
        project,
      });
    } else if (mode === "open-in-new-window") {
      lumine.application.openWindow({ ...data, newWindow: true });
    } else if (mode === "open-in-dev-mode") {
      lumine.application.openWindow({ ...data, newWindow: true, devMode: true });
    } else if (mode === "open-in-safe-mode") {
      lumine.application.openWindow({ ...data, newWindow: true, safeMode: true });
    } else if (mode === "open-in-this-window") {
      // Switching only part of a multi-folder project would restore a different
      // session. Leave this window alone until all requested folders exist.
      if (data.errs.length) return false;
      // A mode already active in this window needs no replacement. Opening a
      // window is a request, not an acknowledgement that it loaded successfully,
      // so keep the outgoing window and its work available.
      if (
        (item.devMode && !lumine.window.isDevMode()) ||
        (item.safeMode && !lumine.window.isSafeMode())
      ) {
        lumine.application.openWindow({ ...data, newWindow: true });
        return true;
      }
      return lumine.project.setState(data.pathsToOpen);
    } else if (mode === "add-to-project") {
      lumine.project.addPaths(data.pathsToOpen, { mustExist: true });
    } else if (mode === "open-external") {
      if (!this.openExternalService) {
        lumine.notifications.addWarning("The `open-external` package is not available");
        return false;
      }
      return Promise.all(
        data.pathsToOpen.map((projectPath) => this.openExternalService.openExternal(projectPath)),
      );
    } else if (mode === "show-in-folder") {
      if (!this.openExternalService) {
        lumine.notifications.addWarning("The `open-external` package is not available");
        return false;
      }
      return Promise.all(
        data.pathsToOpen.map((projectPath) => this.openExternalService.showInFolder(projectPath)),
      );
    } else if (mode === "insert-paths") {
      const editor =
        this.windowLists.get(window)?.editor ??
        window.getEditorContainer().getActiveEmbeddedTextEditor();
      // No editor behind the picker is already on screen, and nothing failed.
      if (!editor || editor.isDestroyed() || editor.isReadOnly()) return false;
      editor.insertText(data.pathsToOpen.join("\n"), { selection: true });
    } else if (mode === "copy-paths") {
      lumine.clipboard.write(data.pathsToOpen.join("\n"));
    }
    return true;
  }

  async saveCache(operation = null) {
    if (this.disposables.disposed) return;
    if (operation) this.assertCurrentLoad(operation);
    const cachePath = operation?.cachePath ?? this.getCachePath();
    const cacheDir = operation?.cacheDirectoryPath ?? this.getCacheDirectoryPath();
    fs.mkdirSync(cacheDir, { recursive: true });
    const tempPath = path.join(
      cacheDir,
      `projects-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json.tmp`,
    );
    try {
      fs.writeFileSync(
        tempPath,
        JSON.stringify({ version: CACHE_VERSION, items: operation?.items ?? this.items }),
      );
      if (operation) this.assertCurrentLoad(operation);
      fs.renameSync(tempPath, cachePath);
    } finally {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    }
    const fingerprint = this.getCacheFingerprint();
    if (operation) operation.cacheFingerprint = fingerprint;
    else this.cacheFingerprint = fingerprint;
    await lumine.window.broadcast(CACHE_UPDATED_CHANNEL, fingerprint);
    if (operation) this.assertCurrentLoad(operation);
  }

  loadCache(operation = null) {
    if (this.disposables.disposed) return false;
    if (operation) this.assertCurrentLoad(operation);
    const cachePath = operation?.cachePath ?? this.getCachePath();
    if (!fs.existsSync(cachePath)) {
      return false;
    }
    const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (cache?.version !== CACHE_VERSION || !Array.isArray(cache.items)) {
      return false;
    }
    const items = cache.items.map((item) => this.prepareItem(item));
    if (operation) {
      operation.items = items;
      operation.cacheFingerprint = this.getCacheFingerprint();
    } else {
      this.items = items;
      this.indexedConfigFingerprint = undefined;
      this.cacheFingerprint = this.getCacheFingerprint();
    }
    return true;
  }

  clearCache() {
    this.invalidateLoad("cache-invalidated");
    try {
      fs.rmSync(this.getCachePath(), { force: true });
    } catch {
      // cache file may be gone already
    }
    this.cacheFingerprint = null;
  }

  async buildCache(operation) {
    if (!operation?.controller) {
      await this.loadProjects({
        loadCache: false,
        signal: operation?.signal,
        publish: operation?.publish,
      });
      return;
    }
    this.assertCurrentLoad(operation);
    await this.ensureConfigFile();
    this.assertCurrentLoad(operation);
    operation.configFingerprint = this.getConfigFingerprint(operation.configPath);
    const configData = require("@lumine-code/season").readFileSync(operation.configPath);
    if (configData instanceof Error) {
      throw new Error(configData.message);
    }
    const configured = [];
    const directories = new Map();
    for (const configuredItem of configData) {
      this.assertCurrentLoad(operation);
      try {
        const item = { ...configuredItem, paths: [...configuredItem.paths] };
        item.paths = await this.expandGlobPaths(item.paths, {
          signal: operation.controller.signal,
        });
        this.assertCurrentLoad(operation);
        if (operation.checkExists) {
          let found = false;
          for (const root of item.paths) {
            if (!directories.has(root)) {
              const stat = await fs.promises.stat(root).catch(() => null);
              this.assertCurrentLoad(operation);
              directories.set(root, stat?.isDirectory() ?? false);
            }
            if (directories.get(root)) {
              found = true;
              break;
            }
          }
          if (!found) continue;
          // Keep missing roots visible to action validation. Silently dropping
          // one here would turn a later switch into a different saved session.
        }
        configured.push(this.prepareItem(item));
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        // skip malformed config entries
      }
    }
    operation.items = configured;
    this.updateLoading(operation);
    const scans = new Map();
    for (const item of operation.items) {
      if (item.scan) {
        for (let dirPath of item.paths) {
          let rootScans = scans.get(dirPath);
          if (!rootScans) scans.set(dirPath, (rootScans = new Map()));
          const patterns = item.scan === true ? "*/" : item.scan;
          const key = JSON.stringify(Array.isArray(patterns) ? patterns : [patterns]);
          if (!rootScans.has(key)) rootScans.set(key, { tags: item.tags, patterns });
        }
      }
    }
    if (scans.size) await this.scanRoots(scans, operation);
    this.assertCurrentLoad(operation);
    if (operation.useCache) {
      await this.saveCache(operation);
    }
  }

  createScanTask() {
    return new Task(path.join(__dirname, "scan.js"));
  }

  scanRoots(scans, operation) {
    this.assertCurrentLoad(operation);
    const { tasks, controller } = operation;
    const roots = scans.entries();
    return new Promise((resolve, reject) => {
      const subscriptions = new CompositeDisposable();
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener("abort", abort);
        subscriptions.dispose();
        for (const task of tasks) {
          try {
            task.terminate();
          } catch (cleanupError) {
            error ??= cleanupError;
          }
        }
        tasks.clear();
        if (error) reject(error);
        else resolve();
      };
      const abort = () => {
        const error = new Error("Project indexing was cancelled.");
        error.name = "AbortError";
        finish(error);
      };
      const fail = (error) => {
        if (this.isCurrentLoad(operation)) finish(error);
        else abort();
      };
      const startWorker = () => {
        const jobs = scanJobs(roots);
        const task = this.createScanTask();
        tasks.add(task);
        let job, entries;
        const next = () => {
          if (settled) return;
          this.assertCurrentLoad(operation);
          entries = undefined;
          job = jobs.next().value;
          if (!job) {
            tasks.delete(task);
            task.terminate();
            if (!tasks.size) finish();
            return;
          }
          task.start(job.dirPath, job.patterns);
        };
        subscriptions.add(
          task.on("project-list:entries", (results) => {
            if (settled) return;
            if (!this.isCurrentLoad(operation)) return abort();
            entries = results;
          }),
          task.on("task:completed", async () => {
            if (settled) return;
            try {
              this.assertCurrentLoad(operation);
              await this.appendScanEntries(entries ?? [], job, operation, task);
              next();
            } catch (error) {
              fail(error);
            }
          }),
          task.on("task:cancelled", abort),
          task.on("task:failed", fail),
          // A handler exception reports task:error without exiting.
          task.on("task:error", (error) => fail(new Error(String(error)))),
        );
        next();
      };
      controller.signal.addEventListener("abort", abort, { once: true });
      try {
        for (let i = 0; i < Math.min(scans.size, MAX_SCAN_WORKERS) && !settled; i++) startWorker();
      } catch (error) {
        fail(error);
      }
    });
  }

  async appendScanEntries(entries, { dirPath, tags, pending, last }, operation, task) {
    const keys = (operation.itemKeys ??= new Set(
      operation.items.map((item) => this.projectKey(item)),
    ));
    for (let i = 0; i < entries.length; i++) {
      if (i && i % SCAN_BATCH_SIZE === 0) {
        await yieldToWindow();
        if (!operation.tasks.has(task)) return;
        this.assertCurrentLoad(operation);
      }
      const title = entries[i];
      const item = this.prepareItem({ title, tags, paths: [path.join(dirPath, title)] });
      const key = this.projectKey(item);
      if (!keys.has(key)) {
        keys.add(key);
        pending.push(item);
      }
    }
    if (!last) return;
    for (const item of pending) operation.items.push(item);
    this.updateLoading(operation);
  }

  findCurrentProject() {
    return this.setCurrentProject(matchProject(this.items, lumine.project.getPaths()));
  }

  setCurrentProject(current) {
    const changed = this.projectKey(current) !== this.projectKey(this.currentProject);
    this.currentProject = current;
    if (changed) {
      this.emitter.emit("did-change-current-project", current);
    }
    return current;
  }

  getCurrentProject() {
    return this.currentProject;
  }

  onDidChangeCurrentProject(callback) {
    return this.emitter.on("did-change-current-project", callback);
  }

  parseTitleTags(title) {
    const parts = [];
    let lastIndex = 0;
    const regex = /\[([^\]]+)\]/g;
    let match;

    while ((match = regex.exec(title)) !== null) {
      // Add text before the tag
      if (match.index > lastIndex) {
        parts.push({
          text: title.substring(lastIndex, match.index),
          isTag: false,
        });
      }

      // Add the tag content
      parts.push({
        text: match[1],
        isTag: true,
      });

      lastIndex = regex.lastIndex;
    }

    // Add remaining text after the last tag
    if (lastIndex < title.length) {
      parts.push({
        text: title.substring(lastIndex),
        isTag: false,
      });
    }

    return parts;
  }

  async expandGlobPaths(paths, { signal } = {}) {
    this.throwIfAborted(signal);
    const { glob, isDynamicPattern } = await globLoader.loadGlob();
    this.throwIfAborted(signal);
    const expanded = await Promise.all(
      paths.map((p) => {
        // Globs speak `/`. On Windows the config may use `\`, which glob syntax
        // reads as an escape character, so normalize the separators there
        // first — but never on POSIX, where a backslash is an ordinary
        // character in a filename.
        //
        // Not `convertPathToPattern()`: that one *escapes* glob symbols so a
        // literal path matches itself, which is the opposite of what a user's
        // `projects.cson` pattern means.
        const pattern = path.sep === "\\" ? p.replaceAll("\\", "/") : p;
        return isDynamicPattern(pattern)
          ? glob(pattern, {
              absolute: true,
              onlyDirectories: true,
              expandDirectories: false,
            })
          : Promise.resolve([p]);
      }),
    );
    // Literals arrive however the user wrote them and matches arrive
    // `/`-separated with a trailing slash, so settle on one form before
    // sorting. `prepareItem` re-adds the trailing separator later.
    this.throwIfAborted(signal);
    return expanded.flat().map(normalizeSeparators).sort();
  }

  editConfig() {
    return lumine.workspace.open(this.getConfigPath());
  }

  prepareItem(item) {
    // Format: "#tag1 #tag2 Title" - tags first for better fuzzy matching
    item.text = (item.tags ? item.tags.map((x) => `#${x}`).join(" ") + " " : "") + item.title;
    item.paths =
      item.paths.length === 1
        ? [withTrailingSeparator(item.paths[0])]
        : [...new Set(item.paths.map(withTrailingSeparator))];
    return item;
  }

  prepareData(item) {
    const pathsToOpen = [];
    const errs = [];
    for (let projectPath of item.paths) {
      try {
        // Follow directory links, just as the project's directory provider does.
        // One stat also avoids the exists/lstat race and catches access failures.
        if (!fs.statSync(projectPath).isDirectory()) throw new Error("Not a directory");
        pathsToOpen.push(normalizeSeparators(projectPath));
      } catch {
        errs.push(projectPath);
      }
    }
    if (errs.length) {
      const multiple = errs.length > 1;
      const message = multiple
        ? `${errs.length} project directories are unavailable`
        : "Project directory is unavailable";
      lumine.notifications.addError(message, {
        detail: errs.join("\n"),
        detailCollapsed: multiple,
        ...(multiple ? { dismissable: true } : {}),
      });
    }
    let params = { pathsToOpen: pathsToOpen, errs: errs };
    if (item.devMode) {
      params.devMode = true;
    }
    if (item.safeMode) {
      params.safeMode = true;
    }
    return params;
  }
}

function debounce(func, timeout) {
  let timer;
  const schedule = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      func.apply(this, args);
    }, timeout);
  };
  schedule.cancel = () => {
    clearTimeout(timer);
    timer = null;
  };
  return schedule;
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "project-list",
      tips: ["You can switch to another project with {{ 'project-list:toggle' | keystroke }}"],
    };
  },

  activate() {
    this.openExternalConnections = new Set();
    this.projectList = new ProjectList();
  },

  deactivate() {
    this.openExternalConnections?.clear();
    this.projectList?.destroy();
    this.projectList = null;
  },

  provideProjectList() {
    const list = this.projectList;
    return {
      getCurrentProject: () => list.getCurrentProject(),
      onDidChangeCurrentProject: (callback) => list.onDidChangeCurrentProject(callback),
      ensureIndex: (options) => list.ensureIndex(options),
      openPicker: async (window) => {
        if (list.disposables.disposed || !window || window.isDestroyed()) return;
        await list.ensureSelectList(window).show();
      },
    };
  },

  consumeLauncher(service, delivery) {
    return this.projectList?.launcherSelection.add(service, delivery) ?? new Disposable();
  },

  consumeOpenExternal(service) {
    const projectList = this.projectList;
    const connections = this.openExternalConnections;
    if (!projectList || !connections) return new Disposable();
    const edge = { service };
    connections.add(edge);
    projectList.setOpenExternalService(service);
    return new Disposable(() => {
      if (!connections.delete(edge)) return;
      if (this.projectList !== projectList || this.openExternalConnections !== connections) return;
      const current = [...connections].at(-1)?.service ?? null;
      if (projectList.openExternalService !== current) projectList.setOpenExternalService(current);
    });
  },
};
