#!/usr/bin/env node
/**
 * 生成可直接交给 deploy/install-app.sh 的服务端部署包。
 *
 * 只带云端真正需要的内容：web/server/shared 构建产物、全部 workspace 清单、
 * 锁文件和部署脚本；桌面运行时、测试、源码缓存和本机数据都不进包。
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TMP_ROOT = resolve(ROOT, ".tmp");
const OUT_DIR = resolve(ROOT, "packages", "server", "release");
const TAR_BIN = existsSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"))
  ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
  : "tar";

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const version = String(pkg.hemingVersion ?? pkg.version);
const skipBuild = process.argv.includes("--no-build");

if (!skipBuild) {
  console.log("[server-package] 构建 workspace…");
  execFileSync("pnpm", ["-r", "build"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}

const required = [
  "packages/web/dist/index.html",
  "packages/server/dist/index.js",
  "packages/shared/dist/index.js",
];
for (const rel of required) {
  if (!existsSync(join(ROOT, rel))) {
    console.error(`[server-package] 缺少构建产物：${rel}`);
    process.exit(1);
  }
}

const stage = resolve(TMP_ROOT, `server-package-${version}`);
if (!stage.startsWith(`${TMP_ROOT}${sep}`)) {
  console.error(`[server-package] 拒绝清理工作区外目录：${stage}`);
  process.exit(1);
}
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

function copy(rel) {
  const from = join(ROOT, rel);
  const to = join(stage, rel);
  if (!existsSync(from)) return;
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true });
}

for (const rel of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "README.md"]) copy(rel);
copy("deploy");
copy("docs/OPERATIONS.md");
copy("packages/server/package.json");
copy("packages/server/dist");
copy("packages/shared/package.json");
copy("packages/shared/dist");
copy("packages/web/dist");

for (const name of readdirSync(join(ROOT, "packages"), { withFileTypes: true })) {
  if (!name.isDirectory()) continue;
  const manifest = join(ROOT, "packages", name.name, "package.json");
  if (!existsSync(manifest)) continue;
  copy(relative(ROOT, manifest));
}

mkdirSync(OUT_DIR, { recursive: true });
const out = join(OUT_DIR, `heming-server-${version}.tar.gz`);
rmSync(out, { force: true });
execFileSync(TAR_BIN, ["-czf", out, "-C", stage, "."], { stdio: "inherit" });

const listing = execFileSync(TAR_BIN, ["-tzf", out], { encoding: "utf8" });
for (const rel of required) {
  if (!listing.includes(rel)) {
    console.error(`[server-package] 归档缺少：${rel}`);
    process.exit(1);
  }
}
if (listing.includes("node_modules/") || listing.includes("packages/desktop/runtime/")) {
  console.error("[server-package] 归档混入运行时/依赖目录，拒绝交付");
  process.exit(1);
}

const sizeMb = (statSync(out).size / 1024 / 1024).toFixed(1);
console.log(`[server-package] ${out} (${sizeMb} MB)`);
