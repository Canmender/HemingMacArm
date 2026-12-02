import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { firstRegressedDigit } from "./versionGuard.mjs";

const here = dirname(fileURLToPath(import.meta.url));

describe("firstRegressedDigit", () => {
  const cur = { channel: "d", feature: 5, breaking: 1, revision: 2, build: 5 };

  it("feature 上涨不能掩盖低位归零", () => {
    assert.equal(firstRegressedDigit(cur, { ...cur, feature: 6, build: 0 }), "build");
    assert.equal(firstRegressedDigit(cur, { ...cur, feature: 6, revision: 0, build: 0 }), "revision");
  });

  it("所有计数位不减时放行", () => {
    assert.equal(firstRegressedDigit(cur, { ...cur, revision: 3, build: 7 }), null);
    assert.equal(firstRegressedDigit(cur, { ...cur, feature: 6, breaking: 2, revision: 3, build: 6 }), null);
  });

  it("不同通道不比较；dev 后缀不算累计位", () => {
    assert.equal(firstRegressedDigit(cur, { ...cur, channel: "c", build: 0 }), null);
    assert.equal(firstRegressedDigit({ ...cur, dev: 3 }, { ...cur, dev: null }), null);
  });
});

describe("bump-version.mjs 降级守卫", () => {
  const syncPackages = [
    "package.json",
    "packages/desktop/package.json",
    "packages/web/package.json",
    "packages/server/package.json",
    "packages/shared/package.json",
    "packages/setup/package.json",
    "packages/cli/package.json",
    "packages/agent-core/package.json",
  ];

  function sandbox() {
    const root = mkdtempSync(join(tmpdir(), "heming-version-guard-"));
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(join(here, "bump-version.mjs"), join(root, "scripts", "bump-version.mjs"));
    copyFileSync(join(here, "versionGuard.mjs"), join(root, "scripts", "versionGuard.mjs"));
    for (const rel of syncPackages) {
      const path = join(root, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ name: rel, hemingVersion: "d.5.1.2.5", version: "5.1.2" }, null, 2) + "\n");
    }
    writeFileSync(join(root, "README.md"), "**当前版本**：`d.5.1.2.5`\n");
    return root;
  }

  function run(root, target) {
    return spawnSync(process.execPath, [join(root, "scripts", "bump-version.mjs"), target], {
      cwd: root,
      encoding: "utf8",
    });
  }

  it("目标高位更大但构建位归零：拒绝且不写任何文件", () => {
    const root = sandbox();
    try {
      const result = run(root, "d.5.1.3.0");
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /build 位只能增不能减/);
      for (const rel of syncPackages) {
        const pkg = JSON.parse(readFileSync(join(root, rel), "utf8"));
        assert.equal(pkg.hemingVersion, "d.5.1.2.5", `${rel} 不应被改写`);
      }
      assert.match(readFileSync(join(root, "README.md"), "utf8"), /d\.5\.1\.2\.5/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("所有位递增的目标仍可写入", () => {
    const root = sandbox();
    try {
      const result = run(root, "d.5.1.3.7");
      assert.equal(result.status, 0, result.stderr);
      const pkg = JSON.parse(readFileSync(join(root, "packages/desktop/package.json"), "utf8"));
      assert.equal(pkg.hemingVersion, "d.5.1.3.7");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
