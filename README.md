# project-list

Quick access and switching between projects.

## Features

- **Project list**: choose **File > Projects > Add Project…** to save the current folders with a title and optional tags, then open them from Saved Projects.
- **Directory scanning**: auto-discover subdirectories as projects with glob patterns.
- **Glob paths**: wildcard patterns in `paths` expand to all matching directories at load time.
- **Tags support**: organize and filter projects by tags; a `#tag` query targets tags explicitly.
- **Multiple open modes**: open in a new window, open here restoring the project's own editors, or add to the current window.
- **Performance cache**: the built list is cached and kept in sync across windows.

![Choose a named project from the configured project list.](.github/demo.png)

## Installation

To install `project-list` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/project-list`.

## Commands

Commands available in `lumine-workspace`:

- `project-list:toggle`: toggle the project list,
- `project-list:add-project`: save the project title, semicolon-separated folder paths and optional comma-separated tags,
- `project-list:edit`: open the configuration file.

Commands available in `.project-list`:

- `project-list:open-in-new-window`: open the selected project in a new window,
- `project-list:open-in-this-window`: open the selected project here, restoring the editors it was last left with,
- `project-list:open`: choose how and where to open the selected project,
- `project-list:add-to-project`: add the selected project's folders to the current window,
- `project-list:insert-paths`: insert the project paths into the active text editor,
- `project-list:open-in-dev-mode`: open the selected project in a new window in dev mode,
- `project-list:open-in-safe-mode`: open the selected project in a new window in safe mode,
- `project-list:open-external`: open the project folders externally (via open-external),
- `project-list:show-in-folder`: show the project folders in the system file manager (via open-external),
- `project-list:refresh`: rebuild the project list, skipping the cache.

Opening in this window keeps the same renderer, so packages, themes and grammars stay loaded. The current project's editors are saved before the new project's are restored, unsaved changes included, so returning to a project finds it as you left it. Only the workspace center changes — a tree view, a terminal or any other dock keeps running. Every configured folder must be available before switching; an incomplete project leaves the current session alone. Directory links and filesystem roots are supported. Each window keeps its own project sessions and can adopt another window's saved session only while that project is closed there. A project configured for `devMode` or `safeMode` opens a new window if that mode is not already active, leaving the source window open.

## Configuration

Projects are defined in `projects.json` in the Lumine config directory — open it with `project-list:edit`. The file holds an array of project objects:

| Setting    | Type                        | Description                                                                                 | Default                 |
| ---------- | --------------------------- | ------------------------------------------------------------------------------------------- | ----------------------- |
| `title`    | `string`                    | Project title shown in the list. `[tag]` patterns are styled as tags.                       | _mandatory_             |
| `paths`    | `string[]`                  | Project directories. Glob wildcards (`*`, `**`, `?`, `[...]`, `{...}`) expand at load time. | _mandatory_             |
| `tags`     | `string[]`                  | Tags used to organize and find projects.                                                    | `[]`                    |
| `scan`     | `boolean\|string\|string[]` | Scan paths and add matching subdirectories as projects. `true` is equal to `"*/"`.          | `false`                 |
| `icon`     | `string`                    | Custom icon of the project, e.g. `"icon-star"`.                                             | `"icon-file-directory"` |
| `devMode`  | `boolean`                   | Open the project in dev mode.                                                               | `false`                 |
| `safeMode` | `boolean`                   | Open the project in safe mode.                                                              | `false`                 |

Example `projects.json`:

```json
[
  {
    "title": "My Library",
    "paths": ["C:/Work/library/"],
    "tags": ["work"],
    "scan": true
  },
  {
    "title": "Packages",
    "paths": ["C:/Work/packages/*"],
    "tags": ["work"]
  }
]
```

The search query is matched against a combined text string in the format `#tag1 #tag2 Title`, so a `#`-prefixed term ranks tag matches higher. Match scores favor shorter titles and projects with fewer tags.

## Customization

Tweak the appearance of the list by adding CSS to your `styles.css`:

```css
.project-list .tag {
  color: var(--accent-link-color);
}

.project-list .list-group {
  max-height: 20em;
}
```

## Services

- [`project-list`](docs/project-list.md): provided to identify and observe the current project and open the project picker in a specified editor window.
- `launcher`: consumed to choose how and where to open a project with all its folders and launch modes.
- `open-external`: consumed to open project folders externally or show them in the system file manager. For multi-path projects, the action is applied to each path.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
