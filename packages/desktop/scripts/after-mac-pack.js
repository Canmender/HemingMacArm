"use strict";
/**
 * electron-builder afterPack：macOS 专属签名。
 *
 * - ad-hoc：清除 quarantine + 逐层 `codesign --sign -`；
 * - Developer ID：对嵌入的 heming-native 与主 .app 使用固定证书 + Hardened Runtime，
 *   保证跨版本 Keychain ACL 连续（不会每次升级都弹授权框）。
 * 非 macOS 宿主机一律跳过，绝不产出「看起来成功但没签名」的包。
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

function run(command, args) {
  execFileSync(command, args, { stdio: "inherit" });
}

exports.default = async function afterMacPack(context) {
  if (context.electronPlatformName !== "darwin") return;
  if (process.platform !== "darwin") {
    console.warn("[after-mac-pack] 非 macOS 宿主机，跳过签名（产物不可对外发布）");
    return;
  }

  const productName = context.packager?.appInfo?.productFilename || "和鸣";
  const appPath = path.join(context.appOutDir, `${productName}.app`);
  if (!fs.existsSync(appPath)) {
    console.warn(`[after-mac-pack] 未找到 ${appPath}，跳过签名`);
    return;
  }

  const developer = process.env.HEMING_SIGNING === "developer" && !!process.env.APPLE_DEVELOPER_ID;
  const identity = developer ? process.env.APPLE_DEVELOPER_ID : "-";

  console.log("[after-mac-pack] 清除 quarantine 扩展属性");
  run("xattr", ["-cr", appPath]);

  // 内嵌的原生二进制必须单独签：主包签名不会自动覆盖 extraResources 里的 Mach-O。
  const nativeBinary = path.join(context.appOutDir, "Resources", "bin", "heming-native");
  if (fs.existsSync(nativeBinary)) {
    console.log("[after-mac-pack] 签名 heming-native");
    const args = ["--force", "--sign", identity];
    if (developer) args.push("--options", "runtime", "--timestamp");
    args.push(nativeBinary);
    run("codesign", args);
  }

  console.log(`[after-mac-pack] 签名主应用（${developer ? "Developer ID" : "ad-hoc"}）`);
  const appArgs = ["--force", "--deep", "--sign", identity];
  if (developer) {
    const entitlements = path.join(context.projectDir, "build", "mac", "entitlements.mac.plist");
    if (fs.existsSync(entitlements)) appArgs.push("--entitlements", entitlements);
    appArgs.push("--options", "runtime", "--timestamp");
  }
  appArgs.push(appPath);
  run("codesign", appArgs);
};