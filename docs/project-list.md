# project-list

Identifies the current project, observes changes to it, prepares the project index, and opens the project picker.

|             |                                   |
| ----------- | --------------------------------- |
| Version     | `1.0.0`                           |
| Provided by | `provideProjectList()`            |
| Consumed by | `consumeProjectList(projectList)` |
| Owner       | `project-list`                    |

A window's "current project" is a `project-list` concept, not a core one: core knows only about project _folders_. This service is how a title template, a status tile, or a session-scoped feature learns which named project those folders belong to.

## Registration

In your `package.json`:

```json
{
  "consumedServices": {
    "project-list": {
      "versions": { "^1.0.0": "consumeProjectList" }
    }
  }
}
```

## Contract

```ts
type ProjectList = {
  getCurrentProject(): Project | null;
  onDidChangeCurrentProject(callback: (project: Project | null) => void): Disposable;
  ensureIndex?(options?: { signal?: AbortSignal }): Promise<Project | null | undefined>;
  openPicker(window: EditorWindow): Promise<void>;
};
```

| Member                                | Description                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------- |
| `getCurrentProject()`                 | The project matching the window's current paths, or `null` when the folders match no entry. |
| `onDidChangeCurrentProject(callback)` | Fires when the resolved project changes, including to `null`. Returns a `Disposable`.       |
| `ensureIndex({ signal })`             | Prepares the current project and returns it without opening the picker.                     |
| `openPicker(window)`                  | Shows the picker in the supplied editor window. Leaves it visible if it is already open.    |

## Minimal example

```js
const { CompositeDisposable, Disposable } = require("lumine");

module.exports = {
  consumeProjectList(projectList) {
    const disposables = new CompositeDisposable();
    this.render(projectList.getCurrentProject());
    disposables.add(
      projectList.onDidChangeCurrentProject((project) => this.render(project)),
      new Disposable(() => this.render(null)),
    );
    return disposables;
  },
};
```

To open the picker from a button using the current service connection, pass the button's editor window.

```js
const window = lumine.workspace.getWindowForElement(button);
if (window) await projectList.openPicker(window);
```

## Behavior

The current project is **resolved from the window's project folders**, not stored: `project-list` compares the open paths against its configured entries. Adding or removing a folder can therefore change the answer, and a window whose folders match nothing resolves to `null`.

`onDidChangeCurrentProject` fires only when the resolved project actually changes, not on every folder change, and the comparison is by identity of the entry rather than by object — so a re-read of the config that produces an equal entry does not fire.

It does **not** replay the current value on subscribe. Read `getCurrentProject()` yourself for the initial state, as the example does.

Call `ensureIndex?.({ signal })` when your UI needs the current project before someone opens the picker. It shares a running load and reuses an up-to-date index. The promise resolves to `null` when the index is ready and the folders match no entry, or to `undefined` when the request is aborted, superseded or made through a retired service. Aborting one request leaves other callers waiting for the same load.

Pass the editor window that owns the initiating UI to `openPicker`. The promise resolves when the picker finishes opening. Requests for a destroyed window or through a retired service leave the workspace alone.

## Teardown

Return a `Disposable` that unsubscribes, clears the service reference, and resets any UI that depends on it. Consuming the service is passive.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. A change that breaks this shape gets a new service name rather than a new major version, and both sides move in the same release.
