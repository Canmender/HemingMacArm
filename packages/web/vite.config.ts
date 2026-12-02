// 从 vitest/config 导 defineConfig：vitest 5 起不再给 vite 的 UserConfig 补 test 字段，
// 继续从 "vite" 导会让 `test` 报 TS2769「'test' does not exist in type UserConfigExport」。
// vitest 的 defineConfig 同时接受 vite 配置项（plugins/build/server 等），行为不变。
import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import appPkg from "../desktop/package.json" with { type: "json" };

/**
 * REQ-009：KaTeX 的 CSS 为每个字体同时声明 woff2 / woff / ttf 三个 src
 * （60 条 url() → 59 个产物文件、~1048 KB）。现代桌面/Electron 只认 woff2，
 * 这里在 CSS 进入 Vite 资源管线前删掉 woff/ttf 回退项：
 * 1) transform(enforce:"pre") 改 CSS 源码，Vite 因此根本不会发出这两种资源；
 * 2) generateBundle 兜底删掉任何漏网的 KaTeX woff/ttf（防止其他插件再引入）。
 * 保留 woff2 src，字体文件仍在、CSS 里没有指向已删文件的 url，运行时不会 404。
 */
function katexWoff2Only(): Plugin {
  // @font-face src: ... url(fonts/X.woff2) format("woff2"),url(fonts/X.woff) format("woff"),url(fonts/X.ttf) format("truetype")
  const legacySrcRe = /,url\([^)]*\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g;

  return {
    name: "katex-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("katex") || !id.endsWith(".css")) return null;
      const next = code.replace(legacySrcRe, "");
      return next === code ? null : { code: next, map: null };
    },
    generateBundle(_options, bundle) {
      for (const [fileName, output] of Object.entries(bundle)) {
        if (
          output.type === "asset" &&
          /\.(?:woff|ttf)$/i.test(fileName) &&
          /katex/i.test(fileName)
        ) {
          delete bundle[fileName];
        }
      }
    },
  };
}

// 缓存落工作区 .tmp：默认写系统临时目录在沙箱下会 EPERM（见 shared/server 同理）
//
// 关于 TMPDIR/TEMP/TMP：**刻意不改**。
// WorkBuddy 的 fs 代理会拦截对临时目录的 writeFile，表现为
// 「测试全过但退出码非 0」的 EPERM unhandled error。
// 这个拦截是**随机的**（同一命令连跑三次，命中与否各不相同），
// 且与路径无关——指到工作区 .tmp/tmp 一样被拦。
// 所以它属于环境噪音，不要在这里试各种绕法；server/shared 两包同理。


/**
 * 浏览器 dev/构建下剔除 `@heming/agent-core` 的 Node 专用桥。
 *
 * 背景（8e2d16f4「引擎下沉」遗留的回归）：agent-core 的根 barrel 里
 * `export * from "./bridge/nodeFsBridge.js"`，而那个模块顶层
 * `import { constants } from "node:fs"` / `node:fs/promises` / `node:path`。
 * Vite 在浏览器环境把 node 内建模块换成会**取值即抛**的 external proxy，
 * 于是整包一被求值就 `Cannot access "node:fs/promises.access"`，
 * React 还没挂载整页就白屏（首屏、design:audit 全部打不开）。
 *
 * 为什么在 web 侧兜：那三个桥只给 CLI / 评测在 Node 里用，web 从不引用
 * （全仓 web 侧对 `nodeFsBridge/nodeToolBridge/shellBridgeRunner` 零引用）。
 * 它们属于别的包的边界，不在本仓 v2 施工允许改动的范围内，
 * 所以在 web 的打包配置里把这三行出口摘掉，最窄地解掉浏览器求值。
 */
function browserSafeAgentCore(): Plugin {
  const BRIDGE_EXPORTS =
    /^export \* from "\.\/bridge\/(?:nodeFsBridge|nodeToolBridge|shellBridgeRunner)\.js";\s*$/gm;

  return {
    name: "browser-safe-agent-core",
    enforce: "pre",
    transform(code, id) {
      // 只认 agent-core 的根入口（dev 下是 /@fs/.../dist/index.js，构建下是绝对路径）
      if (!/[\\/]agent-core[\\/]dist[\\/]index\.js$/.test(id)) return null;
      const next = code.replace(BRIDGE_EXPORTS, "");
      return next === code ? null : { code: next, map: null };
    },
  };
}

function desktopNativeOffice(): Plugin {
  const STUB_ID = "\0heming-desktop-officeparser-stub";
  return {
    name: "desktop-native-office",
    enforce: "pre",
    resolveId(source) {
      if (process.env.HEMING_DESKTOP_BUILD === "1" && source === "officeparser/slim") {
        return STUB_ID;
      }
      return null;
    },
    load(id) {
      if (id === STUB_ID) {
        return `
          export async function convert() { throw new Error("桌面端 Office 解析由 Rust 原生核心提供"); }
          export async function parseOffice() { throw new Error("桌面端 Office 预览由 Rust 原生核心提供"); }
        `;
      }
      return null;
    },
  };
}

export default defineConfig({
  cacheDir: "../../.tmp/vite/web",
  plugins: [desktopNativeOffice(), browserSafeAgentCore(), katexWoff2Only(), react()],
  define: {
    // 注入**应用**版本（5 段 d.x.y.z.w），不是 web 包自己的 version。
    // 早先这里读 `./package.json`，拿到的是 @heming/web 的版本，主页徽标因此
    // 永远显示「版本 v0.0.1」，跟设置区、CHANGELOG、安装包对不上。
    // 文件路径是构建期静态读入，不进浏览器包，也就不存在 file:// 下 fetch 不到的问题。
    __APP_VERSION__: JSON.stringify(appPkg.hemingVersion ?? appPkg.version),
  },
  server: {
    proxy: {
      // 本机可能同时跑着别的服务（8787 被占时用 HEMING_DEV_API 指到临时端口自测）
      "/api": {
        target: process.env.HEMING_DEV_API ?? "http://127.0.0.1:8787",
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    // 单入口：历史桌宠已从主窗拆出，当前主窗产物不再包含 pet 入口 / pixi / Live2D。
    // 桌面端明确运行在 Electron 45 (Chromium 134+)，直接产出 chrome130 现代语法更小更快。
    target: process.env.HEMING_DESKTOP_BUILD === "1" ? "chrome130" : "es2022",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("react-dom") || /[\\/]react[\\/]/.test(id)) return "react-vendor";
          if (id.includes("katex") || id.includes("marked") || id.includes("dompurify")) return "markdown-vendor";
          if (id.includes("@codemirror") || id.includes("@lezer")) return "editor-vendor";
          return undefined;
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test-setup.ts"],
    // vitest 5 把 clearMocks 的默认值改成了 true（每例前清空所有 mock 的调用记录）。
    // 本项目既有用例里存在「在 beforeAll / 模块顶层记录调用、在具体用例断言次数」的写法，
    // 吃新默认值等于批量改语义。这里显式关掉，保持 vitest 1.x 的原有语义；
    // 全仓 526 处 vi.fn 因此不需要为迁就新默认值而改。
    clearMocks: false,
    // 限制并发 worker：这台机器 32 逻辑核，vitest 默认会把 worker 开到接近核数，
    // 而 214 个 jsdom 文件同时跑时，**懒加载 chunk 的解析会被饿死**——
    // d39 的 `settleRoutedPage`（等 `page-fallback` 消失，5s 预算）与 App 的
    // 「关弹窗后 Ctrl+K 开命令面板」在满并发下会稳定超时，单跑或低并发必过。
    // 这不是产品缺陷：树莓派级 CPU 争用下，动态 import 与 React 提交都变慢。
    // 8 个 worker 给渲染线程留出余量，全量 web 用例从 ~30s 变成 ~60s，门禁因此可复现。
    maxWorkers: 8,
  },
});
