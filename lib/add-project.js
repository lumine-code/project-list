const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { Disposable } = require("lumine");
const CSON = require("@lumine-code/season");

function parts(text, separator) {
  return [
    ...new Set(
      text
        .split(separator)
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ];
}

function save(file, project) {
  if (
    lumine.project.getBuffers().some((buffer) => buffer.getPath() === file && buffer.isModified())
  )
    throw new Error("Save edits to the project list before adding a project.");
  const target = fs.realpathSync(file);
  const original = fs.readFileSync(target, "utf8");
  const entries = CSON.readFileSync(target);
  if (!Array.isArray(entries)) throw new Error("Repair the project list before adding a project.");
  if (
    entries.some(
      (item) =>
        item?.title === project.title &&
        JSON.stringify(item.paths) === JSON.stringify(project.paths),
    )
  )
    throw new Error("This project is already listed.");
  // Keep the original text, comments and optional settings intact. Verify the
  // result with the same parser as the indexer before replacing the file.
  const bracket = original.indexOf("[");
  if (bracket < 0) throw new Error("Expected an array in the project list.");
  const entry = JSON.stringify(project, null, 2).replaceAll("\n", "\n  ");
  const contents =
    original.slice(0, bracket + 1) +
    "\n  " +
    entry +
    (entries.length ? "," : "") +
    "\n" +
    original.slice(bracket + 1);
  const staged = target + "." + randomUUID() + path.extname(target);
  try {
    fs.writeFileSync(staged, contents, { flag: "wx", mode: fs.statSync(target).mode & 0o777 });
    const parsed = CSON.readFileSync(staged);
    if (
      !Array.isArray(parsed) ||
      !require("node:util").isDeepStrictEqual(parsed, [project, ...entries])
    )
      throw new Error("Cannot preserve this configuration. Add the project in Edit Project List.");
    if (fs.readFileSync(target, "utf8") !== original)
      throw new Error("The project list changed. Try again.");
    fs.renameSync(staged, target);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

module.exports = async function addProject(list, window) {
  const owner = list.disposables;
  await list.ensureConfigFile();
  if (owner.disposed || window?.isDestroyed()) return;
  const roots = lumine.project.getPaths();
  const host = lumine.workspace.addInputDialog(
    {
      fields: [
        {
          id: "title",
          placeholderText: "Project title",
          infoMessage: "Name shown in Saved Projects.",
          validate: (value) =>
            !value.trim() || /[\r\n]/.test(value) ? "Enter a project title on one line." : null,
        },
        {
          id: "paths",
          placeholderText: "Project folders",
          infoMessage: "Separate absolute paths or glob patterns with semicolons.",
          validate: (value) => {
            const paths = parts(value, ";");
            if (
              !paths.length ||
              paths.some((item) => !path.isAbsolute(item) || /[\r\n\0]/.test(item))
            )
              return "Enter at least one absolute folder path.";
          },
        },
        { id: "tags", placeholderText: "Tags", infoMessage: "Optional comma-separated tags." },
      ],
    },
    { window, className: "project-list-add" },
  );
  const lease = new Disposable(() => host.destroy());
  owner.add(lease);
  host.onDidDestroy(() => owner.remove(lease));
  host.onDidHide(() => queueMicrotask(() => lease.dispose()));
  host.getModel().onDidConfirm(({ values, dialog }) => {
    if (!host.isVisible() || owner.disposed) return;
    const project = {
      title: values.title.trim(),
      paths: parts(values.paths, ";"),
      tags: parts(values.tags, ","),
    };
    try {
      save(list.getConfigPath(), project);
    } catch (error) {
      dialog.setStatus({ type: "error", message: error.message });
      return;
    }
    if (!lumine.workspace.popModal(window)) host.hide();
    list.updateView(false).catch((error) => {
      if (!owner.disposed)
        lumine.notifications.addWarning("Project saved, but the list could not refresh.", {
          detail: error.message,
        });
    });
  });
  return host.show({
    crumb: "Add project",
    values: { title: roots.length === 1 ? path.basename(roots[0]) : "", paths: roots.join("; ") },
  });
};
