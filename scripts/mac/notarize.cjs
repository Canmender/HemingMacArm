"use strict";
/**
 * electron-builder afterSign：App Store Connect API Key 模式公证 + 票据装订。
 * Apple ID 密码模式已淘汰，CI 只注入 APPLE_API_KEY / APPLE_API_KEY_ID / APPLE_API_ISSUER。
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

exports.default = async function afterSign(context) {
  if (context.electronPlatformName !== "darwin") return;
  if (process.env.HEMING_SIGNING !== "developer") return;
  if (process.platform !== "darwin") {
    console.warn("[notarize] 非 macOS 宿主机，跳过公证");
    return;
  }
  const { APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER } = process.env;
  if (!APPLE_API_KEY || !APPLE_API_KEY_ID || !APPLE_API_ISSUER) {
    throw new Error("正式发布必须提供 APPLE_API_KEY / APPLE_API_KEY_ID / APPLE_API_ISSUER");
  }
  if (!fs.existsSync(APPLE_API_KEY)) throw new Error(`APPLE_API_KEY 指向的 .p8 文件不存在：${APPLE_API_KEY}`);

  const productName = context.packager?.appInfo?.productFilename || "和鸣";
  const appPath = path.join(context.appOutDir, `${productName}.app`);
  console.log("[notarize] 提交 Apple Notary Service 并等待结果");
  execFileSync(
    "xcrun",
    [
      "notarytool", "submit", appPath,
      "--key", APPLE_API_KEY,
      "--key-id", APPLE_API_KEY_ID,
      "--issuer", APPLE_API_ISSUER,
      "--wait",
    ],
    { stdio: "inherit" },
  );
  console.log("[notarize] 装订公证票据");
  execFileSync("xcrun", ["stapler", "staple", appPath], { stdio: "inherit" });
};