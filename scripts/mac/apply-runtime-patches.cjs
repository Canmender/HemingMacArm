"use strict";
/** stdio MCP / shell 的 macOS 运行时补丁（幂等，可重复执行）。 */
const fs = require("node:fs");
const path = require("node:path");

const desktop = path.join(__dirname, "..", "..", "packages", "desktop");

function patch(file, patches) {
  const target = path.join(desktop, file);
  let text = fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n");
  for (const [needle, replacement, label] of patches) {
    if (text.includes(replacement)) continue;
    if (!text.includes(needle)) throw new Error(`${file}: 找不到锚点 ${label}`);
    text = text.replace(needle, replacement);
    console.log(`[patch] ${file}: ${label}`);
  }
  fs.writeFileSync(target, text, "utf8");
}

patch("mcp-stdio.js", [
  [
    'function buildChildEnv(base) {\n  const pathKey =',
    'function buildChildEnv(base) {\n' +
      '  if (process.platform === "darwin") {\n' +
      '    return require("./platform/darwin/shell-env").buildChildEnv({\n' +
      '      env: base,\n' +
      '      loginPath: base.HEMING_LOGIN_PATH || "",\n' +
      '      home: base.HOME || "",\n' +
      '      pathImpl: path,\n' +
      '    });\n' +
      '  }\n' +
      '  const pathKey =',
    "macOS 跳过 Windows PATH 后缀",
  ],
  [
    '  const candidates = [`${cmd}.exe`, `${cmd}.cmd`, `${cmd}.bat`, cmd];',
    '  const candidates =\n' +
      '    process.platform === "darwin" ? [cmd] : [`${cmd}.exe`, `${cmd}.cmd`, `${cmd}.bat`, cmd];',
    "macOS 使用无后缀可执行名",
  ],
]);

const preloadPath = path.join(desktop, "preload.js");
let preloadText = fs.readFileSync(preloadPath, "utf8").replace(/\r\n/g, "\n");
if (!preloadText.includes('"__heming_power"')) {
  preloadText += `
// App Nap 防护桥：渲染层在长任务/中继期间 acquire，结束时 release。
// 非 macOS 主进程收到消息也是空操作，所以 web 端无需判断平台。
contextBridge.exposeInMainWorld("__heming_power", Object.freeze({
  acquire: (reason) => ipcRenderer.send("power:acquire", typeof reason === "string" ? reason : "agent"),
  release: () => ipcRenderer.send("power:release"),
  status: () => ipcRenderer.invoke("power:status"),
}));
`;
  fs.writeFileSync(preloadPath, preloadText, "utf8");
  console.log("[patch] preload.js: App Nap 防休眠桥");
}

patch("shell-run.js", [
  [
    'const { isInsideRoot, checkAbsoluteInside, assertNoSymlinkAncestor } = require("./path-guard.js");',
    'const { isInsideRoot, checkAbsoluteInside, assertNoSymlinkAncestor } = require("./path-guard.js");\n' +
      'const darwinProcessGroup = require("./platform/darwin/process-group");',
    "进程组工具导入",
  ],
  [
    'function killTree(child) {\n  if (!child || child.killed) return;\n  const pid = child.pid;',
    'function killTree(child) {\n  if (!child || child.killed) return;\n  const pid = child.pid;\n' +
      '  if (process.platform === "darwin" && pid) {\n' +
      '    try {\n' +
      '      darwinProcessGroup.killGroup(pid, "SIGTERM");\n' +
      '      setTimeout(() => {\n' +
      '        try {\n' +
      '          darwinProcessGroup.killGroup(pid, "SIGKILL");\n' +
      '        } catch {\n' +
      '          /* 进程组已消失 */\n' +
      '        }\n' +
      '      }, 200).unref?.();\n' +
      '    } catch {\n' +
      '      /* 进程可能已经退出 */\n' +
      '    }\n' +
      '  }',
    "macOS 整组回收",
  ],
  [
    '            env: process.env,\n            stdio: ["ignore", "pipe", "pipe"],\n            shell: true,',
    '            env: process.env,\n' +
      '            stdio: ["ignore", "pipe", "pipe"],\n' +
      '            shell: process.platform === "darwin" ? "/bin/zsh" : true,\n' +
      '            detached: process.platform === "darwin",',
    "前台命令使用 zsh 且独立进程组",
  ],
  [
    '      env: process.env,\n      stdio: ["ignore", "pipe", "pipe"],\n      shell: true,',
    '      env: process.env,\n' +
      '      stdio: ["ignore", "pipe", "pipe"],\n' +
      '      shell: process.platform === "darwin" ? "/bin/zsh" : true,\n' +
      '      detached: process.platform === "darwin",',
    "后台命令使用 zsh 且独立进程组",
  ],
]);
