const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const PACKAGE_NAME = "project-list";
const PACKAGE_PATH = path.join(__dirname, "../..");

describe("project-list bootstrap activation", () => {
  let pack;
  let workspaceElement;

  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.unloadPackage(PACKAGE_NAME);
    }
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    pack = await lumine.packages.startPackage(PACKAGE_PATH);
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.unloadPackage(PACKAGE_NAME);
    }
  });

  it("keeps the select-list DOM out of activation", () => {
    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.equal(pack.mainModule.projectList.selectListHost, null);
    assert.equal(pack.mainModule.projectList.selectList, null);
  });

  it("creates the select list when its toggle command is used", async () => {
    await lumine.commands.dispatch(workspaceElement, "project-list:toggle");

    const { projectList } = pack.mainModule;
    assert.notEqual(projectList.selectListHost, null);
    assert.equal(projectList.selectListHost.isVisible(), true);
    projectList.selectListHost.hide();
  });
});
