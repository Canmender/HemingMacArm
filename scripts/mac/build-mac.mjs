#!/usr/bin/env node
/**
 * macOS ARM64 打包入口。
 *
 * 内测：HEMING_SIGNING=adhoc（默认），identity=null，afterPack 做 ad-hoc 深度签名；
 * 正式：HEMING_SIGNING=developer + APPLE_DEVELOPER_ID，开启 Hardened Runtime 与公证票据装订。
 *
 * 硬性要求：本脚本必须在 Apple Silicon macOS 上运行；Windows 上调用会直接失败，
 * 避免产出无法签名、无法公证的安装包。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const desktopDir = join(root, "packages", "desktop");
const signing = process.env.HEMING_SIGNING === "developer" ? "developer" : "adhoc";

if (process.platform !== "darwin") {
  console.error("[build-mac] 必须在 Apple Silicon macOS 上打包（codesign / notarytool 依赖）");
  process.exit(1);
}
if (signing === "developer" && !process.env.APPLE_DEVELOPER_ID) {
  console.error("[build-mac] HEMING_SIGNING=developer 时必须设置 APPLE_DEVELOPER_ID");
  process.exit(1);
}

const nativeBinary = join(root, "packages", "native-core", "target", "aarch64-apple-darwin", "release", "heming-native");
if (!existsSync(nativeBinary)) {
  console.error(`[build-mac] 缺少 heming-native：请先执行 cargo build --release --target aarch64-apple-darwin\n  ${nativeBinary}`);
  process.exit(1);
}

const base = JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8")).build;
const entitlements = join(root, "build", "mac", "entitlements.mac.plist");
const config = {
  ...base,
  mac: {
    ...base.mac,
    identity: signing === "developer" ? process.env.APPLE_DEVELOPER_ID : null,
    hardenedRuntime: signing === "developer",
    gatekeeperAssess: signing === "developer",
    ...(signing === "developer" ? { entitlements, entitlementsInherit: entitlements } : {}),
    extendInfo: {
      LSMinimumSystemVersion: "14.0",
      CFBundleDevelopmentRegion: "zh_CN",
      NSAppleEventsUsageDescription: "和鸣需要通过系统自动化执行用户确认的命令与脚本。",
      NSDownloadsFolderUsageDescription: "和鸣需要访问下载目录以导入用户选择的文档。",
      NSDocumentsFolderUsageDescription: "和鸣需要访问文稿目录以读写画板知识库。",
    },
  },
};

const generated = join(root, "build", "mac", "electron-builder.generated.json");
mkdirSync(dirname(generated), { recursive: true });
writeFileSync(generated, JSON.stringify(config, null, 2), "utf8");

const args = [
  join(root, "scripts", "build-desktop.mjs"),
  "--mac", "dmg",
  "--mac", "zip",
  "--arm64",
  "--publish", "never",
  `--config=${generated}`,
];
console.log(`[build-mac] 签名模式 ${signing}，目标 dmg + zip (arm64)`);
const child = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit", env: { ...process.env, HEMING_SIGNING: signing } });
process.exit(child.status ?? 1);