const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Project picker insertion availability", () => {
  let main, editor, other;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("project-list")).mainModule.projectList;
    editor = await lumine.workspace.open();
    other = {};
  });
  afterEach(() => main.windowLists.delete(other));
  it("uses the captured window editor rather than an unrelated active editor", () => {
    const action = main
      .projectActions(other)
      .find((action) => action.command === "project-list:insert-paths");
    main.windowLists.set(other, { editor: null });
    assert.equal(action.enabled(), false);
    main.windowLists.set(other, { editor });
    assert.equal(action.enabled(), true);
    editor.setReadOnly(true);
    assert.equal(action.enabled(), false);
  });
});
