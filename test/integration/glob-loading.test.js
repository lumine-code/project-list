const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("project-list glob loading", () => {
  let loader, list;

  beforeEach(async () => {
    const pack = await lumine.packages.activatePackage("project-list");
    list = pack.mainModule.projectList;
    loader = require("../../lib/glob-loader");
  });

  it("shares concurrent first requests for the native glob module", async (t) => {
    const runtime = { glob() {}, isDynamicPattern() {} };
    const mockResult = runtime;
    const imports = t.mock.fn(async () => mockResult);
    const load = loader.createGlobLoader(imports);
    const first = load();
    const second = load();

    assert.equal(first, second);
    assert.equal(imports.mock.callCount(), 0);
    await assert.deepEqual(await first, runtime);
    assert.equal(imports.mock.callCount(), 1);
  });

  it("allows another request after a failed import", async (t) => {
    const failure = new Error("glob unavailable");
    const mockFailure = failure;
    const imports = t.mock.fn(() => Promise.reject(mockFailure));
    const load = loader.createGlobLoader(imports);
    await assert.rejects(
      load(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    const mockResult2 = {};
    imports.mock.mockImplementation(async () => mockResult2);
    await assert.doesNotReject(load());
    assert.equal(imports.mock.callCount(), 2);
  });

  it("does not start a glob after cancellation during its import", async (t) => {
    let release;
    const loadGlobResult = new Promise((resolve) => {
      release = resolve;
    });
    t.mock.method(loader, "loadGlob", () => loadGlobResult);
    const mockResult3 = [];
    const glob = t.mock.fn(async () => mockResult3);
    const controller = new AbortController();
    const pending = list.expandGlobPaths(["**"], { signal: controller.signal });
    controller.abort();
    release({ glob, isDynamicPattern: () => true });

    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(glob.mock.callCount(), 0);
  });

  it("does not import when the caller has already cancelled", async (t) => {
    const controller = new AbortController();
    controller.abort();
    t.mock.method(loader, "loadGlob");
    await assert.rejects(list.expandGlobPaths(["**"], { signal: controller.signal }));
    assert.equal(loader.loadGlob.mock.callCount(), 0);
  });
});
