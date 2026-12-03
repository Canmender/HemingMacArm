#!/usr/bin/env node
/**
 * 设计门禁（运行时版，v2 壳）。把设计验收口径做成「会红」的检查。
 *
 * 为什么要它：2026-11-13 那轮审计修掉的 S1（对比度、按钮收口、空态、动效口径）在两个月里
 * 又慢慢长回来了 —— 因为「口径」只写在文档里，没有一条会红的检查。静态口径（字号字面量、
 * font-bold、手写 kbd）已经由 packages/web/src/lib/designScales.test.ts 守住；这里补的是
 * 只能在实际渲染后才知道的部分：字号分布、对比度、有效命中区、横向溢出、标题层级。
 *
 * 2026-11 起产品换成 v2 壳（无主导航、单屏共创桌 + 灵动岛 + 浮件 + 浮层/浮窗），旧的
 * 「七页导航」量测路径整体作废。现在按「表面（surface）」组织：每个表面 = 打开方式 + 审计
 * 目标（共创桌 / 指挥舱 / 脉络浮层 / 插件浮层 / 四个浮窗 / 工坊卷宗）。任何表面打不开都记
 * 一条 failure，不静默跳过 —— 「没量到」和「量了没事」必须能区分开。
 *
 * 另外补四类 v2 专属硬检查（判据见 V2_THRESHOLDS）：
 *   1. 去 AI 味：可见文案不得出现「智能体 / 大模型 / 提示词 / Agent / AI 助手 / ✨」等；
 *   2. 禁用纯白 / 纯黑 / 紫色相（颜色一律走令牌，不许写死）；
 *   3. 底部净空：视口最后 64px 不许有常驻面板/条，左下角不许有常驻提示条；
 *   4. 禁止传统聊天气泡（bubble 类容器 / role=log 内大圆角块）。
 * `.v2-overlay-body` 里是 1.x 复用页面（知识库 / 插件），显式排除，避免把存量记成 v2 的账。
 *
 * 用法：
 *   node scripts/design-audit.mjs                 # 自己起 server + web + headless Chrome，跑完清理
 *   node scripts/design-audit.mjs --base http://localhost:5175   # 复用已在跑的前端（不启服务）
 *   node scripts/design-audit.mjs --json out.json --shots .tmp/shots
 *   node scripts/design-audit.mjs --theme dark    # 深色巡检（默认浅色）
 *   node scripts/design-audit.mjs --page cabin    # 只跑指定表面（按 SURFACES 的 id 前缀过滤）
 *   node scripts/design-audit.mjs --reduced       # 系统「减少动效」下巡检
 *
 * 需要：packages/server/dist 已构建（pnpm build）、本机装了 Chrome、Node ≥ 22（用到全局 WebSocket）。
 * 退出码 0 = 全部门槛通过，1 = 有指标越界（CI 里直接红）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const arg = (name, fallback = "") => {
  // 同时认 `--name value` 与 `--name=value`：后者写起来更短，但早期只认前者，
  // 于是 `--widths=760x900` 会静默落回默认视口列表——量测类脚本最怕这种静默兜底。
  const prefix = `--${name}=`;
  const inline = argv.find((a) => a.startsWith(prefix));
  if (inline !== undefined) return inline.slice(prefix.length) || fallback;
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const ROOT = path.resolve(import.meta.dirname, "..");
const BASE = arg("base");
const THEME = arg("theme", "light");
const JSON_OUT = arg("json");
const SHOTS = arg("shots");
const REDUCED = flag("reduced");
// --page=cabin / --page=modal / --page=desk-quick-ask：只跑指定表面或静态页，收紧门禁时用来快速迭代
const ONLY_PAGE = arg("page");
const SERVER_PORT = Number(arg("server-port", "8789"));
const WEB_PORT = Number(arg("web-port", "5177"));
const CDP_PORT = Number(arg("cdp-port", "9334"));
const USER = "design";
const PASS = "design1234";

// ---------- 门槛（§7.4） ----------
// 每个表面独立判定；数字都是「越小越好」，0 表示不允许出现。
const THRESHOLDS = {
  docOverflowX: 0, // 页面不得有横向溢出（B2 的老问题）
  contrastFail: 0, // 低于 WCAG AA 的文本节点数
  body11: 0, // 11px 且文本 >12 字的「正文冒充元信息」节点
  hitUnder32: 0, // 有效命中区（含 ::after）小于 32×32 的可点元素
  unnamedClickables: 0, // 可点元素没有可访问名（无 aria-label / 无文本 / 无 title）
  imgNoAlt: 0, // <img> 缺 alt（含 alt="" 之外的缺失；装饰图应显式 alt=""）
  emoji: 0, // 用 emoji 当图标/装饰
  fontTiers: 5, // 单表面字号档位上限（旧口径 7 已废弃：7 档意味着页面里藏着「随手加的」字号）
  headingLevels: 2, // 至少两级标题（h1 + h2/h3，级别不限字号；字号由静态守卫管）
};

/*
 * v2 壳专属门槛（spec v2 第 3 条）。四类都是硬失败，0 表示不允许出现。
 */
const V2_THRESHOLDS = {
  aiFlavor: 0, // 「智能体 / 大模型 / 提示词 / Agent / AI 助手 / ✨」等 AI 味词
  bannedColors: 0, // 纯白 / 纯黑 / 紫色相：v2 令牌里的红线
  bottomClearance: 0, // 视口最后 64px 内的常驻面板/条，以及左下角常驻提示条
  chatBubble: 0, // 传统聊天气泡样式（bubble 类容器 / role=log 内大圆角块）
};

/*
 * 观察项（只记账、不判红）。spec §4.4 要求把「<13px 的标签/状态文本」与「<44px 的主控件
 * 命中区」纳入门禁，但现网这两项都有存量：13px 是 taste_spec §2.4 的绝对下限（刚收口），
 * 44px 是触摸标准而非鼠标标准。先把它们量出来记进报告，等存量清完再转成硬门槛——
 * 门禁一上来就红，只会被当成噪声关掉。v2 里「字号档位 / 标题层级」同样先按观察项处理。
 */
const WARN_LIMITS = {
  labelUnder13: 0,
  hitUnder44: 0,
};

/*
 * 视口：默认三个断点；--widths=1440x900,1280x800 可覆盖。
 * v2 的浮件展开阈值（浮板 ≥1024、浮对话 ≥1180）都在这三个断点内，能覆盖「收起球 / 展开面板」两态。
 */
const WIDTHS = arg("widths", "1440x900,1280x800,1024x768")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const [w, h] = s.split("x").map(Number);
    return { w, h };
  })
  .filter((v) => Number.isFinite(v.w) && Number.isFinite(v.h));

if (WIDTHS.length === 0) {
  // 参数写错时不要静默跑空：直接报错，免得「全绿」其实是没量。
  console.error("[audit] --widths 解析为空，示例：--widths=1440x900,1280x800");
  process.exit(2);
}

// ---------- v2 选择器（集中一处：组件改 testid 时只动这里） ----------
const SELECTORS = {
  shell: '[data-testid="v2-shell"]',
  island: '[data-testid="dynamic-island"]',
  cabinTrigger: '[data-testid="island-dormant"], [data-testid="island-compact"], [data-testid="island-minimal"]',
  cabin: '[data-testid="island-cabin"]',
  knowledgeOverlay: '[data-testid="knowledge-overlay"]',
  pluginsOverlay: '[data-testid="plugins-overlay"]',
  anyOverlay: '[data-testid$="-overlay"]',
  overlayBody: ".v2-overlay-body",
  overlayClose: ".v2-overlay-close",
  overlayPanel: ".v2-overlay-panel",
  modalRoot: '[data-testid="vm-overlay"]',
  modalDialog: '[data-testid="vm-overlay"] [role="dialog"]',
  modalClose: ".vm-modal__close",
  dossier: '[data-testid="dossier"]',
  // 节点卡：v2 目前是 blueprint-node-<id>；同时兼容规格里写的 node- 前缀，卡片改名不用改审计。
  nodeCard: '[data-testid^="node-"], [data-testid^="blueprint-node-"]',
  desk: '[data-testid="blueprint-desk"]',
  floatBoard: '[data-testid="floating-team-board"]',
  floatDialogue: '[data-testid="floating-dialogue"]',
  boardOrb: '[data-testid="team-board-orb"]',
  dialogueOrb: '[data-testid="dialogue-orb"]',
};

/*
 * 四个浮窗各自的 data-testid：实现者补上后只改这里（当前 ModalFrame 只有外壳 vm-overlay，
 * 四个浮窗靠 [role="dialog"] 的 aria-labelledby 标题区分）。数组元素是 CSS 选择器，
 * 命中任意一个即认为该浮窗已打开；为空时走「外壳 + 标题文本」兜底匹配。
 */
const MODAL_TESTIDS = {
  team: [],
  model: [],
  settings: [],
  openPlatform: [],
};

/*
 * v2 表面序列：每项 = 打开方式（open）+ 就绪选择器（ready）。
 * 与旧 PAGES 的差别：不再有导航栏/快捷键，表面之间是「关掉浮层 → 从指挥舱再开」的关系，
 * 所以 opener 一律先 resetLayers 清场，保证每次量到的是干净的单屏。
 */
const SURFACES = [
  {
    id: "desk",
    name: "共创桌",
    label: "共创桌（v2 壳首屏，登录后即可）",
    ready: SELECTORS.shell,
    open: (cdp, sid) => openDeskSurface(cdp, sid),
  },
  {
    id: "knowledge-overlay",
    name: "脉络浮层",
    label: "脉络浮层（指挥舱 → 脉络）",
    ready: SELECTORS.knowledgeOverlay,
    open: (cdp, sid) => openOverlaySurface(cdp, sid, "knowledge", "脉络知识库"),
  },
  {
    id: "modal-team",
    name: "团队与好友浮窗",
    label: "团队与好友浮窗（指挥舱 → 团队与好友）",
    ready: SELECTORS.modalDialog,
    open: (cdp, sid) => openModalSurface(cdp, sid, "team", "团队与好友"),
  },
  {
    id: "modal-model",
    name: "API 设置浮窗",
    label: "API 设置浮窗（指挥舱 → API 设置）",
    ready: SELECTORS.modalDialog,
    open: (cdp, sid) => openModalSurface(cdp, sid, "model", "API 设置"),
  },
  {
    id: "modal-settings",
    name: "设置浮窗",
    label: "设置浮窗（指挥舱 → 设置）",
    ready: SELECTORS.modalDialog,
    open: (cdp, sid) => openModalSurface(cdp, sid, "settings", "设置"),
  },
  {
    id: "modal-open-platform",
    name: "开放平台浮窗",
    label: "开放平台浮窗（指挥舱 → 开放平台）",
    ready: SELECTORS.modalDialog,
    open: (cdp, sid) => openModalSurface(cdp, sid, "openPlatform", "开放平台"),
  },
  {
    id: "dossier",
    name: "工坊卷宗",
    label: "工坊卷宗（双击桌上节点卡进入，Esc 关闭）",
    ready: SELECTORS.dossier,
    open: (cdp, sid) => openDossierSurface(cdp, sid),
    close: (cdp, sid) => closeDossierSurface(cdp, sid),
  },
];

/*
 * 静态页目标：这三页不在 web 路由里，却是用户见到产品的第一屏（随手问浮窗、启动闪屏、
 * 自绘安装器）。它们此前完全没有自动化视觉门禁——历史遗留问题正是这样长出来的：
 * 冷白底、10px 小字、深色托盘上 1.6:1 的图标，都是「没人量」而不是「量了没修」。
 * 用 file:// 打开，注入 浅/深 主题与 prefers-reduced-motion，跑同一套 pageAudit。
 * 这三页与 v2 壳无关，检查逻辑保持不变。
 * fontTiers 是逐页上限：自绘安装器有 36px 标题 + 38px 度量值 + 13/14/15 正文，天然比
 * 应用内路由多一档，写死 5 会逼着把标题压成正文。
 */
const STATIC_TARGETS = [
  { id: "desk-quick-ask", label: "随手问浮窗", file: "packages/desktop/quick-ask.html", fontTiers: 5 },
  { id: "desk-splash", label: "启动闪屏", file: "packages/desktop/splash.html", fontTiers: 5 },
  { id: "setup-installer", label: "自绘安装器", file: "packages/setup/renderer/index.html", fontTiers: 6 },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const pad = (s, n) => String(s).padEnd(n);

// 报告对象：判定函数与流程函数都要写它（原来的局部 const 改成模块级，方便 evaluate* 复用）。
let report = null;

// ---------- 极简 CDP 客户端（Node ≥22 的全局 WebSocket，不引依赖） ----------
class CDP {
  #ws;
  #id = 0;
  #pending = new Map();
  #listeners = new Map();

  async connect(wsUrl) {
    this.#ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      this.#ws.addEventListener("open", () => res(), { once: true });
      this.#ws.addEventListener("error", (e) => rej(e), { once: true });
    });
    this.#ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
      if (msg.id && this.#pending.has(msg.id)) {
        const { resolve, reject } = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const fn of this.#listeners.get(msg.method) ?? []) fn(msg.params, msg.sessionId);
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.#id;
    this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.#pending.set(id, { resolve, reject }));
  }

  on(method, fn) {
    this.#listeners.set(method, [...(this.#listeners.get(method) ?? []), fn]);
  }

  once(method, timeoutMs = 15000, sessionId) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting ${method}`)), timeoutMs);
      const list = this.#listeners.get(method) ?? [];
      const fn = (params, sid) => {
        if (sessionId && sid !== sessionId) return;
        clearTimeout(timer);
        this.#listeners.set(method, (this.#listeners.get(method) ?? []).filter((x) => x !== fn));
        resolve(params);
      };
      this.#listeners.set(method, [...list, fn]);
    });
  }

  close() {
    try { this.#ws.close(); } catch {}
  }
}

const httpGet = (url) =>
  new Promise((resolve, reject) => {
    import("node:http").then(({ default: http }) => {
      const req = http.get(url, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      });
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    });
  });

// 前端首页是 HTML，不是 JSON；这里只要求「能连上且返回 2xx/3xx」。
const httpJson = async (url) => {
  const { status, body } = await httpGet(url);
  if (status >= 400) throw new Error(`HTTP ${status}`);
  try { return JSON.parse(body); } catch { return { ok: true, status }; }
};

async function waitHttp(url, timeoutMs = 40000, label = url) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try { return await httpJson(url); } catch (e) { last = e; await sleep(400); }
  }
  throw new Error(`${label} 在 ${timeoutMs}ms 内没有起来：${last?.message ?? ""}`);
}

// ---------- 起服务 / Chrome ----------
const children = [];
function track(child, name) {
  children.push({ child, name });
  child.on("exit", (code, sig) => {
    if (!flag("verbose") && code && code !== 0) log(`[audit] ${name} 退出 code=${code} sig=${sig}`);
  });
  return child;
}

function startServer() {
  const dbDir = path.join(ROOT, ".tmp", "design-audit");
  fs.mkdirSync(dbDir, { recursive: true });
  const db = path.join(dbDir, `gate-${Date.now()}.db`);
  const child = spawn(process.execPath, [path.join(ROOT, "packages/server/dist/index.js")], {
    cwd: path.join(ROOT, "packages/server"),
    env: { ...process.env, PORT: String(SERVER_PORT), HEMING_DB_PATH: db, HEMING_SEED_USERS: `${USER}:${PASS}` },
    stdio: flag("verbose") ? "inherit" : "ignore",
  });
  return track(child, "server");
}

function startWeb() {
  const child = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--port", String(WEB_PORT), "--strictPort"], {
    cwd: path.join(ROOT, "packages/web"),
    env: {
      ...process.env,
      // vite 的 /api 代理默认指 8787（vite.config.ts:32）；server 换端口时必须显式覆盖，
      // 否则登录页报「服务器暂时不可用」，量测会卡在登录上超时。
      HEMING_DEV_API: `http://127.0.0.1:${SERVER_PORT}`,
    },
    stdio: flag("verbose") ? "inherit" : "ignore",
  });
  return track(child, "vite");
}

function startChrome() {
  const candidates = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ];
  const bin = candidates.find((p) => fs.existsSync(p));
  if (!bin) throw new Error("找不到 Chrome，可设 CHROME_PATH 环境变量指向可执行文件");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "heming-audit-"));
  const child = spawn(
    process.env.CHROME_PATH || bin,
    [
      "--headless=new",
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--hide-scrollbars",
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  return track(child, "chrome");
}

// ---------- 页面内量测（注入后立即求值；不依赖页面里的任何全局） ----------
function pageAudit() {
  const parseColor = (value) => {
    const m = /^rgba?\(([^)]+)\)$/.exec(value || "");
    if (!m) return null;
    const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  };
  const blend = (top, bottom) => ({
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  });
  const channel = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = (c) => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
  const contrast = (a, b) => {
    const [hi, lo] = lum(a) > lum(b) ? [lum(a), lum(b)] : [lum(b), lum(a)];
    return (hi + 0.05) / (lo + 0.05);
  };
  const effectiveBg = (el) => {
    let node = el;
    let acc = { r: 255, g: 255, b: 255, a: 1 };
    const stack = [];
    while (node && node !== document.documentElement) {
      const bg = parseColor(getComputedStyle(node).backgroundColor);
      if (bg && bg.a > 0) stack.push(bg);
      node = node.parentElement;
    }
    while (stack.length) acc = blend(stack.pop(), acc);
    return acc;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05;
  };
  const isIconOnly = (el) => {
    const text = (el.innerText || "").trim();
    const hasIcon = !!el.querySelector("svg,img");
    return hasIcon && text.length === 0;
  };

  /*
   * 可访问名：能说出「这个按钮是什么」才算。没有 aria-label、没有可见文本、
   * 没有 title、也没有带 alt 的图片时，读屏只会念「按钮」——这是 D2 同类的坑，
   * 静态 grep（aria-label）抓不到，只有挂着 DOM 才看得见。
   */
  const accessibleName = (el) => {
    const aria = (el.getAttribute("aria-label") || "").trim();
    if (aria) return aria;
    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) {
      const target = labelledby
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((n) => (n.innerText || n.textContent || "").trim())
        .join(" ")
        .trim();
      if (target) return target;
    }
    // 用 textContent 而不是 innerText：innerText 依赖布局，Chrome 在元素被移出
    // 合成层/离屏时可能返回空串——首版用它误判了 22 个「有字但被判无名字」的按钮
    // （「规约」「保存分组」「应用」都中招）。可访问名关心的是「有没有文本」，不是「此刻画没画出来」。
    const text = (el.textContent || "").trim();
    if (text) return text;
    const title = (el.getAttribute("title") || "").trim();
    if (title) return title;
    const imgAlt = [...el.querySelectorAll("img[alt]")].map((i) => i.getAttribute("alt").trim()).join(" ").trim();
    return imgAlt;
  };
  // v2 壳没有 <main>（单屏画桌），整块壳就是量测根；静态页仍回落到 main / body。
  const main =
    document.querySelector('[data-testid="v2-shell"]') ||
    document.querySelector("main") ||
    document.body;
  const textNodes = [];
  // 只给读屏器看的文字（Tailwind 的 sr-only = 1px + clip）不参与字号/对比度统计：
  // 它继承 body 的字号（16px）却永远不画出来，会把「字号档位」凭空算多一档、
  // 也会把「<13px 标签」的观察项记成噪声。第 104 轮收紧门槛时 16px 档就是这么冒出来的。
  const screenReaderOnly = (el) => {
    const cs = getComputedStyle(el);
    if (cs.position !== "absolute") return false;
    const w = parseFloat(cs.width);
    const h = parseFloat(cs.height);
    const clipped = Boolean(cs.clipPath) && cs.clipPath !== "none";
    return (w <= 2 && h <= 2) || (clipped && w <= 2);
  };
  let hiddenText = 0;
  const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const p = n.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      if (p.closest("script,style,svg")) return NodeFilter.FILTER_REJECT;
      if (screenReaderOnly(p)) {
        hiddenText += 1;
        return NodeFilter.FILTER_REJECT;
      }
      return visible(p) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement;
    const cs = getComputedStyle(el);
    const size = parseFloat(cs.fontSize);
    const text = n.nodeValue.trim();
    const fg = parseColor(cs.color) || { r: 26, g: 26, b: 26, a: 1 };
    const bg = effectiveBg(el);
    const ratio = contrast(fg.a < 1 ? blend(fg, bg) : fg, bg);
    const bold = Number(cs.fontWeight) >= 700;
    const large = size >= 24 || (bold && size >= 18.66);
    textNodes.push({
      text: text.slice(0, 60),
      size,
      weight: cs.fontWeight,
      // 收紧档位/地板时用来定位到具体元素：标签 + 头两个类名
      where: el.tagName.toLowerCase() +
        (typeof el.className === "string" && el.className.trim()
          ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
          : ""),
      ratio: Math.round(ratio * 100) / 100,
      fail: !large && ratio < 4.5,
    });
  }

  const tierCount = new Map();
  for (const t of textNodes) tierCount.set(t.size, (tierCount.get(t.size) || 0) + 1);
  const fontTiers = [...tierCount.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([size, count]) => ({ size, count }));
  // 每档给两个样例：收紧 fontTiers 上限时，先要知道 7 档里到底哪一档是「不该有的」。
  const fontTierSamples = fontTiers.map((t) => ({
    size: t.size,
    count: t.count,
    samples: textNodes
      .filter((n) => n.size === t.size)
      .slice(0, 2)
      .map((n) => `${n.text} @ ${n.where}`),
  }));

  // 可点元素：可见按钮/链接，命中区 = 自身盒子与 ::after 伪元素取大者
  const clickables = [];
  for (const el of main.querySelectorAll("button, a[href], [role=button], [role=tab], [role=menuitem]")) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    const after = getComputedStyle(el, "::after");
    let w = r.width;
    let h = r.height;
    if (after && (after.position === "absolute" || after.content !== "none")) {
      const aw = parseFloat(after.width);
      const ah = parseFloat(after.height);
      if (Number.isFinite(aw) && Number.isFinite(ah)) { w = Math.max(w, aw); h = Math.max(h, ah); }
    }
    const name = accessibleName(el);
    clickables.push({
      label: (el.getAttribute("aria-label") || el.innerText || "").trim().slice(0, 30),
      tag: el.tagName.toLowerCase() + (el.getAttribute("role") ? `[role=${el.getAttribute("role")}]` : ""),
      w: Math.round(w),
      h: Math.round(h),
      iconOnly: isIconOnly(el),
      hasLabel: !!name,
      name,
      html: el.outerHTML.replace(/\s+/g, " ").slice(0, 120),
      textContent: (el.textContent || "").trim().slice(0, 40),
      innerTextLen: (el.innerText || "").length,
      disabled: !!el.disabled,
    });
  }

  const unnamedClickables = clickables
    .filter((c) => !c.name)
    .map((c) => ({ label: c.label || c.tag, w: c.w, h: c.h, html: c.html, textContent: c.textContent, innerTextLen: c.innerTextLen, disabled: c.disabled }));

  const imgNoAlt = [...main.querySelectorAll("img")].filter((img) => {
    if (!visible(img)) return false;
    return !img.hasAttribute("alt");
  }).length;

  const headings = [...main.querySelectorAll("h1,h2,h3")].filter(visible).map((el) => ({
    level: el.tagName.toLowerCase(),
    size: Math.round(parseFloat(getComputedStyle(el).fontSize)),
    text: (el.innerText || "").trim().slice(0, 30),
  }));

  const emoji = [...main.querySelectorAll("body *")].length >= 0 ? (main.innerText.match(/\p{Extended_Pictographic}/gu) || []).length : 0;
  // emoji 的样例：收紧到 0 之后光知道「有 2 个」不够，还得知道是哪个字符，方便直接定位改文案。
  const emojiSample = [...new Set(main.innerText.match(/\p{Extended_Pictographic}/gu) || [])].slice(0, 4);

  return {
    docOverflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    fontTiers,
    fontTiersSample: fontTierSamples,
    fontTierCount: fontTiers.length,
    contrastFail: textNodes.filter((t) => t.fail).length,
    contrastWorst: textNodes.slice().sort((a, b) => a.ratio - b.ratio)[0] || null,
    // 只报「最差一条」不够：门禁红了要能直接定位是哪几个文本节点，故按对比度从低到高给样例。
    contrastSample: textNodes
      .filter((t) => t.fail)
      .sort((a, b) => a.ratio - b.ratio)
      .slice(0, 5)
      .map((t) => `${t.ratio}:1「${t.text}」@ ${t.where}`),
    // 聚合视图：一条红往往来自同一个样式类（几十个节点），按元素归并后才是可执行的修复清单。
    contrastFailTop: (() => {
      const byWhere = new Map();
      for (const t of textNodes) {
        if (!t.fail) continue;
        const cur = byWhere.get(t.where) || { where: t.where, count: 0, ratio: t.ratio, text: t.text };
        cur.count += 1;
        if (t.ratio < cur.ratio) { cur.ratio = t.ratio; cur.text = t.text; }
        byWhere.set(t.where, cur);
      }
      return [...byWhere.values()].sort((a, b) => b.count - a.count).slice(0, 8);
    })(),
    body11: textNodes.filter((t) => t.size <= 11 && t.text.length > 12).length,
    body11Sample: textNodes.filter((t) => t.size <= 11 && t.text.length > 12).slice(0, 4).map((t) => t.text),
    hitUnder32: clickables.filter((c) => c.w < 32 || c.h < 32),
    // 44 是触摸标准，桌面鼠标场景不硬判；只把「主控件小于 44」记进观察项。
    hitUnder44Count: clickables.filter((c) => c.w < 44 || c.h < 44).length,
    hitUnder44Sample: clickables
      .filter((c) => c.w < 44 || c.h < 44)
      .slice(0, 4)
      .map((c) => `${c.label || c.tag} ${c.w}x${c.h}`),
    // 13px 是 taste_spec §2.4 的绝对下限：低于它的文本一律记账（标签/状态/元信息都算）。
    labelUnder13Count: textNodes.filter((t) => t.size < 13).length,
    labelUnder13Sample: textNodes
      .filter((t) => t.size < 13)
      .slice(0, 4)
      .map((t) => `${t.size}px ${t.text}`),
    // 减少动效时这里必须是 0：还在跑的动画说明 prefers-reduced-motion 没被尊重。
    runningAnimations: document.getAnimations().filter((a) => a.playState === "running").length,
    iconOnlyNoLabel: clickables.filter((c) => c.iconOnly && !c.hasLabel).length,
    unnamedClickables,
    imgNoAlt,
    clickableCount: clickables.length,
    headings,
    emoji,
    emojiSample,
    textNodeCount: textNodes.length,
    hiddenTextCount: hiddenText,
  };
}

/*
 * v2 专属检查（页面内注入）。范围严格限定在「v2 自有区域」：
 *   v2 壳 / 灵动岛 / 指挥舱 / 两个浮件与它们的收起球 / 大浮层外框 / 浮窗外壳。
 * `.v2-overlay-body` 里是 1.x 复用页面（知识库、插件），整棵子树跳过——否则「智能体」
 * 「纯白卡片」会从存量页面里混进来，把产品债记成 v2 的失败。
 *
 * 返回 { roots, unavailable, scanned, violations }；每类 violations 是 { total, items }，
 * items 截断到 40 条（报告里要知道「有多少」和「头几个长什么样」，不需要全量）。
 */
function v2SurfaceAudit() {
  const MAX_ITEMS = 40;
  const parseColor = (value) => {
    const m = /^rgba?\(([^)]+)\)$/.exec(value || "");
    if (!m) return null;
    const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) return null;
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05;
  };
  const selectorOf = (el) => {
    if (!el || el.nodeType !== 1) return "";
    const partOf = (node) => {
      const testid = node.getAttribute("data-testid");
      const cls = typeof node.className === "string" ? node.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
      return (
        node.tagName.toLowerCase() +
        (testid ? '[data-testid="' + testid + '"]' : "") +
        (!testid && cls.length ? "." + cls.join(".") : "")
      );
    };
    const self = partOf(el);
    const p = el.parentElement;
    if (!p || p === document.body || p === document.documentElement) return self;
    return partOf(p) + " > " + self;
  };
  const textOf = (el) => (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
  const excluded = (el) => !!(el.closest && el.closest(".v2-overlay-body"));

  const AI_PATTERNS = [
    ["智能体", /智能体/g],
    ["大模型", /大模型/g],
    ["提示词", /提示词/g],
    ["Agent", /\bagents?\b/gi],
    ["AI 助手", /AI\s*助手/gi],
    ["✨", /✨/g],
  ];

  const ROOT_SELECTORS = [
    '[data-testid="v2-shell"]',
    '[data-testid="dynamic-island"]',
    '[data-testid="island-cabin"]',
    '[data-testid="floating-team-board"]',
    '[data-testid="floating-dialogue"]',
    '[data-testid="team-board-orb"]',
    '[data-testid="dialogue-orb"]',
    '[data-testid$="-overlay"]',
    '[data-testid="vm-overlay"]',
  ];

  const roots = [];
  const seenRoots = new Set();
  for (const sel of ROOT_SELECTORS) {
    for (const el of document.querySelectorAll(sel)) {
      if (seenRoots.has(el) || excluded(el)) continue;
      seenRoots.add(el);
      roots.push(el);
    }
  }

  const empty = (total = 0) => ({ total, items: [] });
  if (roots.length === 0) {
    return {
      roots: 0,
      unavailable: true,
      scanned: { elements: 0 },
      violations: { aiFlavor: empty(), bannedColors: empty(), bottomClearance: empty(), chatBubble: empty() },
    };
  }

  // 收集 v2 自有区域内的所有元素（多个根去重；浮层套在壳里时不会重复扫）。
  const elements = [];
  const seen = new Set();
  for (const root of roots) {
    for (const el of [root, ...root.querySelectorAll("*")]) {
      if (seen.has(el) || excluded(el)) continue;
      seen.add(el);
      elements.push(el);
    }
  }

  // ── a. 去 AI 味 ─────────────────────────────────────────────────────────
  // 只看「元素自己的直接文本子节点」：嵌套文字由内层元素负责，避免同一句被记多次。
  const aiFlavor = [];
  const seenAi = new Set();
  for (const el of elements) {
    if (!visible(el)) continue;
    for (const node of el.childNodes) {
      if (node.nodeType !== 3) continue;
      const raw = (node.nodeValue || "").replace(/\s+/g, " ").trim();
      if (!raw) continue;
      for (const [pattern, re] of AI_PATTERNS) {
        re.lastIndex = 0;
        const m = re.exec(raw);
        if (!m) continue;
        const key = pattern + "|" + m[0] + "|" + selectorOf(el);
        if (seenAi.has(key)) continue;
        seenAi.add(key);
        aiFlavor.push({ pattern, match: m[0], text: raw.slice(0, 80), selector: selectorOf(el) });
      }
    }
  }

  // ── b. 禁用纯白 / 纯黑 / 紫色相 ────────────────────────────────────────
  const toHsl = (c) => {
    const r = c.r / 255;
    const g = c.g / 255;
    const b = c.b / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const d = max - min;
    if (d === 0) return { h: 0, s: 0, l };
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
    return { h, s, l };
  };
  const colorKind = (c) => {
    const r = Math.round(c.r);
    const g = Math.round(c.g);
    const b = Math.round(c.b);
    if (r === 255 && g === 255 && b === 255) return "纯白";
    if (r === 0 && g === 0 && b === 0) return "纯黑";
    const hsl = toHsl({ r, g, b });
    // 紫色相：色相 255–330、饱和 >0.25、明度 15%–90%。令牌里的靛蓝（~200°）与朱砂（~8°）不在区间内。
    if (hsl.h >= 255 && hsl.h <= 330 && hsl.s > 0.25 && hsl.l >= 0.15 && hsl.l <= 0.9) return "紫色相";
    return "";
  };
  const bannedColors = [];
  const seenColor = new Set();
  const BORDER_SIDES = ["top", "right", "bottom", "left"];
  for (const el of elements) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    const probes = [
      ["color", cs.color],
      ["background-color", cs.backgroundColor],
    ];
    for (const side of BORDER_SIDES) {
      // 未渲染的边框（width=0 / style=none）不参与判定：computed 颜色可能是默认黑，但没有像素画出来。
      const w = parseFloat(cs["border" + side[0].toUpperCase() + side.slice(1) + "Width"]);
      const style = cs["border" + side[0].toUpperCase() + side.slice(1) + "Style"];
      if (!Number.isFinite(w) || w <= 0 || style === "none" || style === "hidden") continue;
      probes.push(["border-" + side + "-color", cs["border" + side[0].toUpperCase() + side.slice(1) + "Color"]]);
    }
    for (const [prop, value] of probes) {
      const color = parseColor(value);
      if (!color || color.a === 0) continue; // 全透明不算「出现」
      const kind = colorKind(color);
      if (!kind) continue;
      const key = selectorOf(el) + "|" + prop + "|" + value;
      if (seenColor.has(key)) continue;
      seenColor.add(key);
      bannedColors.push({ property: prop, value, kind, selector: selectorOf(el), text: textOf(el) });
    }
  }

  // ── c. 底部净空 ────────────────────────────────────────────────────────
  // 视口最后 64px 内不许有「常驻面板/条」；左下 240×80 不许有常驻提示条。
  // 例外（都不算「底部常驻栏」）：
  //   - 瞬时层：dialog / 浮层 / 卷宗 / 指挥舱 / 浮窗（它们本来就可能铺满视口，关掉就没了）；
  //   - 浮件（团队板 / 对话 / 两个球 / 浮件槽）：左右缘触发式控件，规格明确不算违规；
  //   - 画桌内部件（缩放条、空态提示等）：属于内容画布，不是全局底栏；
  //   - 整屏背景层（v2-shell / v2-stage）：铺满视口的底不算「底栏」。
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const bandTop = vh - 64;
  const isTransient = (el) =>
    !!el.closest(
      '[role="dialog"], [data-testid$="-overlay"], [data-testid="dossier"], [data-testid="island-cabin"], [data-testid="vm-overlay"]',
    );
  const isFloat = (el) =>
    !!el.closest(
      '[data-testid="floating-team-board"], [data-testid="floating-dialogue"], [data-testid="team-board-orb"], [data-testid="dialogue-orb"], .v2-float-slot, .fl-orb',
    );
  const inDesk = (el) => !!el.closest('[data-testid="blueprint-desk"]');
  const bottomClearance = [];
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  for (const el of elements) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.position !== "fixed" && cs.position !== "absolute") continue;
    if (cs.pointerEvents === "none") continue;
    if (isTransient(el) || isFloat(el) || inDesk(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom < bandTop) continue;
    if (r.width >= vw * 0.95 && r.height >= vh * 0.95) continue; // 整屏背景层
    if (cs.position !== "fixed" && r.width < vw * 0.4) continue; // absolute 的小件不是「面板/条」
    bottomClearance.push({ kind: "底部区域内常驻面板/条", selector: selectorOf(el), rect: rectOf(el), text: textOf(el) });
  }
  const INTERACTIVE = "button, a[href], [role=button], [role=tab], input, select, textarea";
  for (const el of elements) {
    if (!el.matches || !el.matches(INTERACTIVE)) continue;
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.position !== "fixed" && cs.position !== "absolute") continue;
    if (cs.pointerEvents === "none") continue;
    if (isTransient(el) || isFloat(el) || inDesk(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.left > 240 || r.bottom < vh - 80 || r.top > vh - 8) continue;
    bottomClearance.push({ kind: "常驻左下角提示条", selector: selectorOf(el), rect: rectOf(el), text: textOf(el) });
  }

  // ── d. 禁止传统聊天气泡 ────────────────────────────────────────────────
  const singleRadius = (cs) => {
    const raw = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius];
    const values = raw.map((v) => parseFloat(v));
    if (values.some((v) => !Number.isFinite(v))) return null;
    if (Math.max(...values) - Math.min(...values) > 0.5) return null; // 四角不一致的不是「单值圆角气泡」
    return values[0];
  };
  const chatBubble = [];
  for (const el of elements) {
    if (!visible(el)) continue;
    const cls = typeof el.className === "string" ? el.className : "";
    if (/(?:^|[\s_-])(?:message-)?bubble(?:$|[\s_-])/i.test(cls)) {
      chatBubble.push({ kind: "气泡样式容器", selector: selectorOf(el), radius: singleRadius(getComputedStyle(el)), text: textOf(el) });
      continue;
    }
    if (el.closest && el.closest('[role="log"]')) {
      const radius = singleRadius(getComputedStyle(el));
      if (radius !== null && radius >= 16) {
        chatBubble.push({ kind: "role=log 内的圆角块", selector: selectorOf(el), radius, text: textOf(el) });
      }
    }
  }

  const cap = (arr) => ({ total: arr.length, items: arr.slice(0, MAX_ITEMS) });
  return {
    roots: roots.length,
    unavailable: false,
    scanned: { elements: elements.length },
    violations: {
      aiFlavor: cap(aiFlavor),
      bannedColors: cap(bannedColors),
      bottomClearance: cap(bottomClearance),
      chatBubble: cap(chatBubble),
    },
  };
}

// ---------- CDP 求值 / 等待 ----------
async function evalJs(cdp, sid, expression) {
  const { result, exceptionDetails } = await cdp.send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true, userGesture: true },
    sid,
  );
  if (exceptionDetails) throw new Error(exceptionDetails.text || "evaluate failed");
  return result.value;
}

async function waitFor(cdp, sid, expression, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (await evalJs(cdp, sid, expression)) return true;
    } catch {}
    await sleep(250);
  }
  throw new Error(`等待「${label}」超时`);
}

async function waitForSelector(cdp, sid, selector, timeoutMs, label) {
  try {
    return await waitFor(cdp, sid, `!!document.querySelector(${JSON.stringify(selector)})`, timeoutMs, label);
  } catch {
    // 超时文案里必须带选择器：产品侧改 testid 时，一眼能看出是「选择器过期」还是「功能没开」。
    throw new Error(`等待「${label}」超时（选择器 ${selector}）`);
  }
}

async function shoot(cdp, sid, file) {
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(data, "base64"));
}

// ---------- v2 交互助手 ----------

// 当前还开着的「层」：大浮层 / 浮窗 / 卷宗 / 指挥舱。用可见性判定，淡出中的不算。
const LAYER_STATE_EXPR = `(() => {
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none";
  };
  const sels = ['[data-testid$="-overlay"]', '[data-testid="vm-overlay"]', '[data-testid="dossier"]', '[data-testid="island-cabin"]'];
  const labels = new Set();
  for (const sel of sels) {
    for (const el of document.querySelectorAll(sel)) {
      if (vis(el)) labels.add(el.getAttribute('data-testid') || sel);
    }
  }
  return [...labels];
})()`;

async function pressEscape(cdp, sid) {
  // 三种 Esc 监听要分别喂到：
  //   - useModalA11y 在 document 上 capture（浮窗/卷宗）；
  //   - OverlayHost 的 Esc 是 panel 上的 React onKeyDown（要派发到 panel 子树）；
  //   - DynamicIslandHost 的指挥舱 Esc 在 document 上 bubble。
  // 所以「派发到当前焦点（或最内层面板）+ 再派发一次到 document」，三条路径都能命中。
  await evalJs(
    cdp,
    sid,
    `(() => {
      const panel = document.querySelector('.v2-overlay-panel, .vm-modal, [data-testid="dossier"], [data-testid="island-cabin"]');
      const active = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
      const target = active || panel || document.body;
      const init = { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true };
      target.dispatchEvent(new KeyboardEvent("keydown", init));
      document.dispatchEvent(new KeyboardEvent("keydown", init));
      return true;
    })()`,
  );
  await sleep(220);
}

/*
 * 清场：把上一表面留下的浮层/浮窗/卷宗/指挥舱全部关掉。
 * 先点确定的关闭按钮（产品路径），点不到再退回 Esc；每轮 260ms，最多 12 轮。
 * 返回 { ok, layers }：ok=false 表示还有层没关掉，auditSurface 会把它记成「表面打开」失败
 * 而不是「量测通过」——残留的旧层会让后续表面量到错的东西。
 */
async function resetLayers(cdp, sid) {
  let remaining = [];
  for (let i = 0; i < 12; i += 1) {
    remaining = await evalJs(cdp, sid, LAYER_STATE_EXPR);
    if (!remaining.length) return { ok: true, layers: [] };
    const clicked = await evalJs(
      cdp,
      sid,
      `(() => {
        const vis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const cs = getComputedStyle(el);
          return cs.visibility !== "hidden" && cs.display !== "none";
        };
        const pick = (sels) => {
          for (const sel of sels) {
            const el = [...document.querySelectorAll(sel)].find(vis);
            if (el) return el;
          }
          return null;
        };
        const btn = pick([
          '.v2-overlay-close[aria-label^="收起"]',
          '[data-testid="vm-overlay"] button[aria-label^="关闭"]',
          '[data-testid="dossier"] button[aria-label^="收起"]',
          '.vm-modal__close',
          'button[aria-label="收起指挥舱"]',
          'button[aria-label^="收起"]',
          '.v2-overlay-close',
        ]);
        if (!btn) return false;
        btn.click();
        return true;
      })()`,
    );
    if (!clicked) await pressEscape(cdp, sid);
    await sleep(260);
  }
  remaining = await evalJs(cdp, sid, LAYER_STATE_EXPR);
  return { ok: remaining.length === 0, layers: remaining };
}

// v2 壳缺失是「一票否决」：缓存后后续表面立刻失败，不逐个空等 8s。
let shellMissing = false;
let bootRevealChecked = false;
async function requireShell(cdp, sid) {
  if (shellMissing) {
    throw new Error('v2 壳不可用（已判定 [data-testid="v2-shell"] 缺失），跳过本表面交互');
  }
  try {
    await waitFor(cdp, sid, `!!document.querySelector(${JSON.stringify(SELECTORS.shell)})`, 8000, "v2 壳");
  } catch {
    shellMissing = true;
    throw new Error(
      '找不到 [data-testid="v2-shell"]：可能没登录成功，或 v2 壳尚未接管已登录渲染（见上面的登录现场）',
    );
  }
  if (!bootRevealChecked) {
    bootRevealChecked = true;
    // BootWave 可能比 shell 晚半拍挂载。短线探测几次，确认它出现过就等它卸载；
    // 否则真实鼠标会点在 ripple 上，而不是卡片。
    for (let i = 0; i < 5; i += 1) {
      const visible = await evalJs(cdp, sid, `!!document.querySelector('.boot-wave')`);
      if (visible) {
        await waitFor(cdp, sid, `!document.querySelector('.boot-wave')`, 12000, "启动揭示层卸载").catch(() => undefined);
        break;
      }
      await sleep(250);
    }
  }
}

// 等壳内文本长度与节点卡数量连续 3 次不变：种子数据/懒加载都在这段时间里落定。
async function waitForStableRegion(cdp, sid) {
  let last = -1;
  let stable = 0;
  for (let i = 0; i < 30; i += 1) {
    let signature;
    try {
      signature = await evalJs(
        cdp,
        sid,
        `(() => {
          const shell = document.querySelector('[data-testid="v2-shell"]');
          const text = shell ? shell.innerText.length : document.body.innerText.length;
          const cards = document.querySelectorAll('[data-testid^="node-"], [data-testid^="blueprint-node-"]').length;
          return text + ":" + cards;
        })()`,
      );
    } catch {
      signature = last;
    }
    if (signature === last && last !== -1) {
      stable += 1;
      if (stable >= 3) return;
    } else {
      stable = 0;
      last = signature;
    }
    await sleep(150);
  }
}

async function openCabinForEntry(cdp, sid) {
  const already = await evalJs(cdp, sid, `!!document.querySelector('[data-testid="island-cabin"]')`);
  if (already) return;

  // 2.0 的协同舱入口在「集成与更多功能」菜单里；个人画桌与团队画桌都可进入。
  const clickIntegration = `(() => {
    const trigger = document.querySelector('[data-testid="island-seg-integrations"]');
    if (!trigger) return "no-integration";
    trigger.click();
    return "ok";
  })()`;
  let res = await evalJs(cdp, sid, clickIntegration);
  if (res !== "ok") {
    await pressEscape(cdp, sid);
    await sleep(400);
    res = await evalJs(cdp, sid, clickIntegration);
  }
  if (res === "ok") {
    await sleep(300);
    const opened = await evalJs(
      cdp,
      sid,
      `(() => {
        const hit = document.querySelector('[data-testid="island-cabin-entry"]');
        if (!hit) return false;
        hit.click();
        return true;
      })()`,
    );
    if (opened) {
      await waitForSelector(cdp, sid, SELECTORS.cabin, 5000, "指挥舱");
      return;
    }
  }

  // 兼容旧入口：岛本体 → 看板/集成面板 → 协同舱。
  const clickTrigger = `(() => {
    const trigger = document.querySelector('[data-testid="island-dormant"], [data-testid="island-compact"], [data-testid="island-minimal"]');
    if (!trigger) return "no-trigger";
    trigger.click();
    return "ok";
  })()`;
  await evalJs(cdp, sid, clickTrigger);
  await sleep(320);
  const openedFallback = await evalJs(
    cdp,
    sid,
    `(() => {
      const hit = [...document.querySelectorAll("button")].find((el) => (el.innerText || el.textContent || "").includes("协同舱"));
      if (!hit) return false;
      hit.click();
      return true;
    })()`,
  );
  if (!openedFallback) {
    throw new Error("找不到协同舱入口（island-seg-integrations / island-cabin-entry）");
  }
  await waitForSelector(cdp, sid, SELECTORS.cabin, 5000, "指挥舱");
}

async function clickCabinEntry(cdp, sid, label) {
  const result = await evalJs(
    cdp,
    sid,
    `(() => {
      const cabin = document.querySelector('[data-testid="island-cabin"]');
      if (!cabin) return { ok: false, reason: "指挥舱不在 DOM 里", available: [] };
      const buttons = [...cabin.querySelectorAll("button, a[href], [role=button]")];
      const aria = (el) => (el.getAttribute("aria-label") || "").trim();
      const text = (el) => (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
      let hit = buttons.find((el) => aria(el).includes(${JSON.stringify(label)}));
      if (!hit) hit = buttons.find((el) => text(el).includes(${JSON.stringify(label)}));
      if (!hit) return { ok: false, retrySwitcher: true };
      hit.click();
      return { ok: true };
    })()`,
  );
  if (!result.ok && result.retrySwitcher) {
    await evalJs(cdp, sid, `document.querySelector('[data-workspace-switcher] button')?.click()`);
    await sleep(160);
    const fallback = await evalJs(
      cdp,
      sid,
      `(() => {
        const aria = (el) => (el.getAttribute("aria-label") || "").trim();
        const text = (el) => (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
        const all = [...document.querySelectorAll('button, a[href], [role=button]')];
        let hit = all.find((el) => aria(el).includes(${JSON.stringify(label)}));
        if (!hit) hit = all.find((el) => text(el).includes(${JSON.stringify(label)}));
        if (!hit) {
          return {
            ok: false,
            reason: "指挥舱与空间切换器里都没有「" + ${JSON.stringify(label)} + "」入口",
            available: all.map((el) => aria(el) || text(el)).filter(Boolean).slice(0, 16),
          };
        }
        hit.click();
        return { ok: true };
      })()`,
    );
    if (!fallback.ok) {
      const available = fallback.available && fallback.available.length ? `；当前入口：${fallback.available.join(" / ")}` : "";
      throw new Error(`打开指挥舱入口失败：${fallback.reason}${available}`);
    }
  } else if (!result.ok) {
    const available = result.available && result.available.length ? `；当前入口：${result.available.join(" / ")}` : "";
    throw new Error(`打开指挥舱入口失败：${result.reason}${available}`);
  }
  await sleep(240);
}

async function openDeskSurface(cdp, sid) {
  const reset = await resetLayers(cdp, sid);
  if (!reset.ok) throw new Error(`清场失败，仍有浮层未关闭：${reset.layers.join(", ")}`);
  await requireShell(cdp, sid);
  // 共创桌就是 v2 壳首屏：等壳里真的画出了东西（画桌 / 岛 / 浮件任一），而不是空 DOM。
  await waitFor(
    cdp,
    sid,
    `(() => {
      const shell = document.querySelector('[data-testid="v2-shell"]');
      if (!shell) return false;
      const painted = shell.innerText.replace(/\\s+/g, "").length > 0;
      const hasRegion = !!shell.querySelector('[data-testid="blueprint-desk"], [data-testid="dynamic-island"]');
      return painted || hasRegion;
    })()`,
    10000,
    "共创桌首屏",
  );
}

async function openCabinSurface(cdp, sid) {
  const reset = await resetLayers(cdp, sid);
  if (!reset.ok) throw new Error(`清场失败，仍有浮层未关闭：${reset.layers.join(", ")}`);
  await requireShell(cdp, sid);
  await openCabinForEntry(cdp, sid);
}

async function clickIslandEntry(cdp, sid, triggerTestId, label) {
  const trigger = `(() => {
    const el = document.querySelector('[data-testid=${JSON.stringify(triggerTestId)}]');
    if (!el) return false;
    el.click();
    return true;
  })()`;
  if (!(await evalJs(cdp, sid, trigger))) throw new Error(`找不到灵动岛入口：${triggerTestId}`);
  await sleep(260);
  const clicked = await evalJs(
    cdp,
    sid,
    `(() => {
      const hit = document.querySelector('[data-island-entry=${JSON.stringify(label)}]');
      if (!hit) return false;
      hit.click();
      return true;
    })()`,
  );
  if (!clicked) throw new Error(`灵动岛面板里找不到入口：${label}`);
  await sleep(160);
}

async function clickIntegrationEntry(cdp, sid, label) {
  await clickIslandEntry(cdp, sid, "island-seg-integrations", label);
}

async function openOverlaySurface(cdp, sid, kind, label) {
  const ready = kind === "knowledge" ? SELECTORS.knowledgeOverlay : SELECTORS.pluginsOverlay;
  const reset = await resetLayers(cdp, sid);
  if (!reset.ok) throw new Error(`清场失败，仍有浮层未关闭：${reset.layers.join(", ")}`);
  await requireShell(cdp, sid);
  await clickIntegrationEntry(cdp, sid, label);
  try {
    await waitForSelector(cdp, sid, ready, 8000, `${label}浮层`);
  } catch {
    throw new Error(`点了指挥舱「${label}」入口，但 ${ready} 没出现（浮层可能没挂载或 testid 变了）`);
  }
}

async function openModalSurface(cdp, sid, kind, title) {
  const reset = await resetLayers(cdp, sid);
  if (!reset.ok) throw new Error(`清场失败，仍有浮层未关闭：${reset.layers.join(", ")}`);
  await requireShell(cdp, sid);
  if (kind === "team") await clickIslandEntry(cdp, sid, "island-dormant", "团队与好友");
  else await clickIntegrationEntry(cdp, sid, title);
  try {
    await waitForSelector(cdp, sid, SELECTORS.modalDialog, 6000, `${title}浮窗`);
  } catch {
    throw new Error(
      `点了指挥舱「${title}」入口，但 ${SELECTORS.modalRoot} 里没有 [role="dialog"]（浮窗可能没挂载，或 testid 变了）`,
    );
  }
  // 标题核对：四个浮窗共用 ModalFrame，只有标题不同。标题对不上说明点错了入口，
  // 后面量到的会是别的浮窗——这种「串台」必须红，不能当通过。
  const seen = await evalJs(
    cdp,
    sid,
    `(() => {
      const dialog = document.querySelector(${JSON.stringify(SELECTORS.modalDialog)});
      if (!dialog) return "";
      const ids = (dialog.getAttribute("aria-labelledby") || "").split(/\\s+/).filter(Boolean);
      const byIds = ids
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((n) => (n.textContent || "").trim())
        .join(" ");
      const heading = dialog.querySelector("h1,h2,h3");
      return (byIds || (heading ? heading.textContent : "") || (dialog.getAttribute("aria-label") || "")).trim();
    })()`,
  );
  const extraSelectors = MODAL_TESTIDS[kind] || [];
  let testidHit = false;
  for (const sel of extraSelectors) {
    testidHit = await evalJs(cdp, sid, `!!document.querySelector(${JSON.stringify(sel)})`);
    if (testidHit) break;
  }
  if (extraSelectors.length && !testidHit) {
    throw new Error(`浮窗「${title}」的 data-testid 没命中：试过 ${extraSelectors.join(" / ")}`);
  }
  if (!seen.includes(title)) {
    throw new Error(`浮窗标题不匹配：期望「${title}」，实际「${seen || "(空)"}」——入口可能串台`);
  }
}

async function openDossierSurface(cdp, sid) {
  const reset = await resetLayers(cdp, sid);
  if (!reset.ok) throw new Error(`清场失败，仍有浮层未关闭：${reset.layers.join(", ")}`);
  await requireShell(cdp, sid);
  const cardCount = await evalJs(
    cdp,
    sid,
    `document.querySelectorAll('[data-testid^="node-"], [data-testid^="blueprint-node-"]').length`,
  );
  if (cardCount === 0) {
    // 新开箱是空桌：右键空白处选“新建万能卡”，再双击卡片验证卷宗路径。
    await evalJs(
      cdp,
      sid,
      `(() => {
        const desk = document.querySelector('[data-testid="blueprint-desk"]');
        if (!desk) return false;
        const r = desk.getBoundingClientRect();
        desk.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: Math.round(r.left + r.width / 2),
          clientY: Math.round(r.top + r.height / 2),
        }));
        return true;
      })()`,
    );
    await sleep(150);
    await evalJs(
      cdp,
      sid,
      `(() => {
        const hit = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.getAttribute('aria-label') === '新建万能卡' || (el.textContent || '').includes('万能卡'));
        hit?.click();
        return !!hit;
      })()`,
    );
    await waitForSelector(cdp, sid, SELECTORS.nodeCard, 5000, "新建后的节点卡");
    await waitForSelector(cdp, sid, SELECTORS.dossier, 3000, "新建后的卷宗").catch(() => undefined);
    if (await evalJs(cdp, sid, `!!document.querySelector('[data-testid="dossier"]')`)) {
      await evalJs(cdp, sid, `document.querySelector('[data-testid="dossier"] button[aria-label^="收起卷宗"]')?.click()`);
      await waitFor(cdp, sid, `!document.querySelector(${JSON.stringify(SELECTORS.dossier)})`, 2500, "卷宗关闭");
      await sleep(350);
    }
  }
  // 选第一张可双击的卡（work/review 才有 onDoubleClick），并检查它没被浮件挡住。
  const meta = await evalJs(
    cdp,
    sid,
    `(() => {
      const cards = [...document.querySelectorAll('[data-testid^="node-"], [data-testid^="blueprint-node-"]')];
      if (!cards.length) return { ok: false, reason: "画桌上没有节点卡" };
      const doubleable = cards.filter((el) => ["work", "review"].includes(el.getAttribute("data-kind") || ""));
      const pick = doubleable[0] || cards[0];
      const r = pick.getBoundingClientRect();
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + r.height / 2);
      const hit = document.elementFromPoint(cx, cy);
      return {
        ok: true,
        x: cx,
        y: cy,
        count: cards.length,
        doubleable: doubleable.length,
        kind: pick.getAttribute("data-kind") || "",
        testid: pick.getAttribute("data-testid") || "",
        covered: !!hit && !(pick === hit || pick.contains(hit)),
        hitTag: hit ? hit.tagName.toLowerCase() : "",
        hitClass: hit ? String(hit.className || "") : "",
        hitTestid: hit ? String(hit.getAttribute("data-testid") || "") : "",
      };
    })()`,
  );
  if (!meta.ok) throw new Error(`工坊卷宗打不开：${meta.reason}`);
  if (meta.covered) {
    throw new Error(`工坊卷宗打不开：第一张节点卡（${meta.testid}）被其它元素遮挡（${meta.hitTag} ${meta.hitClass} ${meta.hitTestid}）`);
  }
  // 真鼠标事件（而不是 JS dispatch dblclick）：这样「点不到」也算失败，门禁才可信。
  for (const clickCount of [1, 2]) {
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: meta.x, y: meta.y, button: "left", clickCount },
      sid,
    );
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: meta.x, y: meta.y, button: "left", clickCount },
      sid,
    );
  }
  let opened = await evalJs(cdp, sid, `!!document.querySelector(${JSON.stringify(SELECTORS.dossier)})`);
  if (!opened) {
    // 真事件偶尔会被 headless 的输入队列吞掉：补一次 JS dblclick，仍然打不开才算失败。
    await evalJs(
      cdp,
      sid,
      `(() => {
        const cards = [...document.querySelectorAll('[data-testid^="node-"], [data-testid^="blueprint-node-"]')];
        const pick = cards.find((el) => ["work", "review"].includes(el.getAttribute("data-kind") || "")) || cards[0];
        if (!pick) return false;
        pick.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, view: window }));
        return true;
      })()`,
    );
    try {
      await waitForSelector(cdp, sid, SELECTORS.dossier, 3000, "工坊卷宗");
      opened = true;
    } catch {}
  }
  if (!opened) {
    throw new Error(
      `双击节点卡（${meta.testid}，kind=${meta.kind}，可双击卡 ${meta.doubleable}/${meta.count} 张）后 ${SELECTORS.dossier} 没出现`,
    );
  }
}

async function closeDossierSurface(cdp, sid) {
  await pressEscape(cdp, sid);
  try {
    await waitFor(cdp, sid, `!document.querySelector(${JSON.stringify(SELECTORS.dossier)})`, 2500, "卷宗关闭");
    return { ok: true };
  } catch {}
  const clicked = await evalJs(
    cdp,
    sid,
    `(() => {
      const btn = document.querySelector('[data-testid="dossier"] button[aria-label^="收起"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`,
  );
  if (clicked) {
    try {
      await waitFor(cdp, sid, `!document.querySelector(${JSON.stringify(SELECTORS.dossier)})`, 2500, "卷宗关闭");
      return { ok: true };
    } catch {}
  }
  return { ok: false, detail: "Esc 与关闭按钮都没能收起卷宗" };
}

// ---------- 登录 / 主题 ----------
/*
 * 页面内异常/报错捕获：v2 壳是 SPA，模块图里任何一处 import 崩掉都会让 #root 停在空白，
 * 登录判据只能看到 "blank"。把浏览器侧的异常与 console.error 收集进报告，门禁才能说清
 * 「是产品没渲染（哪条异常）」还是「audit 自己等太短」，而不是只报一句空白。
 */
const pageErrors = [];
function attachPageErrorCapture(cdp, sid) {
  const push = (entry) => {
    if (pageErrors.length >= 30) return;
    pageErrors.push({ ...entry, at: new Date().toISOString() });
  };
  cdp.on("Runtime.exceptionThrown", (params, eventSid) => {
    if (eventSid && eventSid !== sid) return;
    const d = params.exceptionDetails ?? {};
    push({
      kind: "uncaught-exception",
      text: String(d.exception?.description || d.text || "").replace(/\s+/g, " ").slice(0, 600),
      url: d.url || "",
      line: d.lineNumber,
      column: d.columnNumber,
    });
  });
  cdp.on("Runtime.consoleAPICalled", (params, eventSid) => {
    if (eventSid && eventSid !== sid) return;
    if (params.type !== "error" && params.type !== "assert") return;
    push({
      kind: `console-${params.type}`,
      text: params.args
        .map((a) => (typeof a.value === "string" ? a.value : a.description || a.type))
        .join(" ")
        .replace(/\s+/g, " ")
        .slice(0, 600),
      url: "",
    });
  });
  cdp.on("Log.entryAdded", (params, eventSid) => {
    if (eventSid && eventSid !== sid) return;
    const entry = params.entry ?? {};
    if (entry.level !== "error") return;
    // 资源 404（常见 favicon.ico、sourcemap）是噪声，不是页面崩溃信号，直接跳过。
    if (entry.source === "network") return;
    const text = String(entry.text || "").replace(/\s+/g, " ");
    if (/^Failed to load resource\b/i.test(text)) return;
    push({ kind: "log-error", text: text.slice(0, 600), url: entry.url || "" });
  });
}

async function loginDiagnostics(cdp, sid) {
  try {
    return await evalJs(
      cdp,
      sid,
      `(() => {
        const root = document.getElementById("root") || document.querySelector("#app");
        const overlay = document.querySelector("vite-error-overlay");
        return {
          url: location.href,
          readyState: document.readyState,
          hasV2Shell: !!document.querySelector('[data-testid="v2-shell"]'),
          hasTopbar: !!document.querySelector('[data-testid="topbar"]'),
          inputCount: document.querySelectorAll("input").length,
          bodyText: (document.body.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 240),
          rootHtmlLen: root ? root.innerHTML.length : -1,
          rootHtmlHead: root ? root.innerHTML.replace(/\\s+/g, " ").slice(0, 200) : "",
          viteOverlay: overlay
            ? String(overlay.shadowRoot && overlay.shadowRoot.textContent ? overlay.shadowRoot.textContent : overlay.textContent || "")
                .replace(/\\s+/g, " ")
                .slice(0, 400)
            : null,
          dialogs: [...document.querySelectorAll('[role="dialog"]')]
            .map((d) => (d.getAttribute("aria-label") || d.textContent || "").trim().slice(0, 40))
            .slice(0, 5),
        };
      })()`,
    );
  } catch (e) {
    return { error: e?.message ?? String(e) };
  }
}

function pageErrorSummary(limit = 3) {
  if (pageErrors.length === 0) return "";
  return pageErrors
    .slice(0, limit)
    .map((e) => `[${e.kind}] ${e.text}${e.url ? ` @ ${e.url}` : ""}`)
    .join(" ｜ ");
}

/*
 * 登录（v2 判据：`[data-testid="v2-shell"]`，不再看 TopBar）。
 * 失败时返回 { ok:false, detail, diag }，由 run() 打印「现场」并继续跑静态页——
 * 门禁要能说清「是产品没到 v2 壳，还是 audit 自己坏了」，而不是抛栈退出了事。
 */
async function ensureLogin(cdp, sid, base) {
  const detect = `(() => {
    if (document.querySelector('[data-testid="v2-shell"]')) return "logged";
    if (document.querySelector('[data-testid="topbar"]')) return "legacy-shell";
    return document.querySelectorAll("input").length >= 2 ? "login-form" : "blank";
  })()`;
  const state = await evalJs(cdp, sid, detect);
  if (state === "logged") {
    await sleep(600);
    return { ok: true, state };
  }
  if (state === "legacy-shell") {
    // 已登录，但渲染的是旧壳（TopBar 还在）：等 v2 壳接管；等不到就明确报「壳缺失」。
    try {
      await waitFor(cdp, sid, `!!document.querySelector('[data-testid="v2-shell"]')`, 20000, "v2 壳");
      await sleep(600);
      return { ok: true, state: "logged-after-legacy" };
    } catch {
      return {
        ok: false,
        state,
        detail:
          '已登录（[data-testid="topbar"] 还在），但 20s 内没出现 [data-testid="v2-shell"]：v2 壳尚未接管已登录渲染' +
          (pageErrorSummary() ? `；页面异常：${pageErrorSummary()}` : ""),
        diag: await loginDiagnostics(cdp, sid),
      };
    }
  }
  if (state === "blank") {
    // 首屏还在渲染 / 还在连后端 / vite 正在按需编译模块图：冷启动给到 45s。
    try {
      await waitFor(
        cdp,
        sid,
        `(() => document.querySelector('[data-testid="v2-shell"]') || document.querySelectorAll("input").length >= 2)()`,
        45000,
        "登录表单或 v2 壳",
      );
    } catch {}
  }
  const again = await evalJs(cdp, sid, detect);
  if (again === "logged") {
    await sleep(600);
    return { ok: true, state: "logged" };
  }
  if (again !== "login-form") {
    return {
      ok: false,
      state: again,
      detail:
        `登录页没有出现：既没有 [data-testid="v2-shell"]，也没有两个输入框（state=${again}）` +
        (pageErrorSummary() ? `；页面异常：${pageErrorSummary()}` : ""),
      diag: await loginDiagnostics(cdp, sid),
    };
  }
  const filled = await evalJs(
    cdp,
    sid,
    `(async () => {
      const setValue = (el, v) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      const inputs = [...document.querySelectorAll("input")];
      setValue(inputs[0], ${JSON.stringify(USER)});
      setValue(inputs[1], ${JSON.stringify(PASS)});
      const btn = [...document.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === "登录" || ["登录", "入桌"].includes(b.innerText.trim()),
      );
      if (!btn) return "no-button";
      btn.click();
      return "clicked";
    })()`,
  );
  if (filled !== "clicked") {
    return {
      ok: false,
      state: "login-form",
      detail: '登录按钮没找到（可访问名或文案不为登录/入桌）',
      diag: await loginDiagnostics(cdp, sid),
    };
  }
  try {
    // 登录成功后还有一次启动波光（≤3s）和首屏渲染：必须等 v2 壳挂载，否则后续交互全落空。
    await waitFor(cdp, sid, `!!document.querySelector('[data-testid="v2-shell"]')`, 30000, "v2 壳");
    await sleep(800);
    return { ok: true, state: "logged-after-submit" };
  } catch {
    return {
      ok: false,
      state: "login-submitted",
      detail: '点了「登录」，等 30s 也没等到 [data-testid="v2-shell"]' + (pageErrorSummary() ? `；页面异常：${pageErrorSummary()}` : ""),
      diag: await loginDiagnostics(cdp, sid),
    };
  }
}

/*
 * 主题：优先走产品路径（指挥舱 → 设置 → 主题模式按钮），校验 <html data-theme> 真的变了；
 * 产品路径失败才兜底直接写 data-theme（只保证量测跑在目标主题下，切换路径本身的问题
 * 由真实点击失败暴露，报告里记一条「走了兜底」的观察项）。
 */
async function setTheme(cdp, sid, theme) {
  if (theme !== "dark" && theme !== "light") {
    await evalJs(cdp, sid, `document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)})`);
    return { applied: theme, via: "兜底：直接写 data-theme（未知主题名）" };
  }
  const wantLabel = theme === "dark" ? "主题模式 深色" : "主题模式 浅色";
  try {
    await openCabinForEntry(cdp, sid);
    await clickCabinEntry(cdp, sid, "设置");
    await waitForSelector(cdp, sid, SELECTORS.modalDialog, 6000, "设置浮窗");
    const found = await evalJs(
      cdp,
      sid,
      `(() => {
        const btn = [...document.querySelectorAll("button[aria-label]")].find(
          (el) => el.getAttribute("aria-label") === ${JSON.stringify(wantLabel)},
        );
        if (!btn) return false;
        btn.click();
        return true;
      })()`,
    );
    if (found) {
      await sleep(600);
      for (let i = 0; i < 3; i += 1) {
        const applied = await evalJs(cdp, sid, `document.documentElement.getAttribute("data-theme") || ""`);
        if (applied === theme) {
          await resetLayers(cdp, sid);
          return { applied, via: "指挥舱→设置→主题模式" };
        }
        await sleep(400);
      }
      const last = await evalJs(cdp, sid, `document.documentElement.getAttribute("data-theme") || ""`);
      await resetLayers(cdp, sid);
      return { applied: last, via: `指挥舱→设置→主题模式（data-theme 未写入 ${theme}）` };
    }
  } catch (e) {
    // 产品路径打不开（例如设置浮窗还没挂载）→ 兜底；错误信息带进 via，报告里能看到原因。
    await resetLayers(cdp, sid).catch(() => {});
    await evalJs(cdp, sid, `document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)})`);
    return { applied: theme, via: `兜底：直接写 data-theme（产品路径失败：${e?.message ?? e}）` };
  }
  await resetLayers(cdp, sid).catch(() => {});
  await evalJs(cdp, sid, `document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)})`);
  return { applied: theme, via: "兜底：直接写 data-theme（主题按钮没找到）" };
}

// ---------- 判定 ----------
const V2_CHECKS = [
  {
    key: "aiFlavor",
    name: "去 AI 味",
    limit: V2_THRESHOLDS.aiFlavor,
    describe: (v) => `命中「${v.pattern}」：${v.text} @ ${v.selector}`,
  },
  {
    key: "bannedColors",
    name: "禁用纯白/纯黑/紫色",
    limit: V2_THRESHOLDS.bannedColors,
    describe: (v) => `${v.property}=${v.value}（${v.kind}）@ ${v.selector}`,
  },
  {
    key: "bottomClearance",
    name: "底部净空",
    limit: V2_THRESHOLDS.bottomClearance,
    describe: (v) => `${v.kind} @ ${v.selector}（${v.rect?.w ?? "?"}×${v.rect?.h ?? "?"}）`,
  },
  {
    key: "chatBubble",
    name: "禁止传统聊天气泡",
    limit: V2_THRESHOLDS.chatBubble,
    describe: (v) => `${v.kind} radius=${v.radius ?? "?"} @ ${v.selector}`,
  },
];

const v2Counts = (record) =>
  V2_CHECKS.map((def) => record.checks.find((c) => c.name === def.name)?.actual ?? 0).join("/");

const staticTargetOf = (slug) => STATIC_TARGETS.find((t) => slug.startsWith(`${t.id}-`)) || null;

function evaluateMetrics(record, metrics, opts) {
  const m = metrics;
  const mode = opts.mode; // "surface" | "static"
  const width = opts.width ?? null;
  const slug = opts.slug ?? null;
  const isReduced = opts.reduced === true;
  const staticTarget = opts.staticTarget ?? null;

  const pushFailure = (checkName, actual, limit, detail) => {
    const failure = {
      slug,
      surface: mode === "static" ? null : record.id ?? null,
      name: record.name,
      width,
      check: checkName,
      actual,
      limit,
      detail,
      selector: "",
      text: detail,
    };
    record.failures.push(failure);
    report.failures.push(failure);
  };
  const pushWarning = (checkName, actual, limit, sample) => {
    const warning = { surface: mode === "static" ? null : record.id ?? null, name: record.name, width, check: checkName, actual, limit, sample };
    record.warnings.push(warning);
    report.warnings.push({ slug, ...warning });
  };

  const worst = m.contrastWorst
    ? `${m.contrastWorst.ratio}:1「${m.contrastWorst.text}」@ ${m.contrastWorst.where}`
    : "";
  // 失败明细优先给「最差 4 条」的完整定位（比例 + 文本片段 + 元素选择器），再给按元素聚合的集中度。
  const contrastSample = [
    ...(m.contrastSample || []).slice(0, 4),
    ...((m.contrastFailTop || []).slice(0, 4).map((g) => `${g.where} ×${g.count}（最差 ${g.ratio}:1「${g.text}」）`)),
  ].join("；") || worst;
  const hitSample = m.hitUnder32.slice(0, 3).map((c) => `${c.label || c.tag} ${c.w}x${c.h}`).join(" / ");
  const unnamedSample = m.unnamedClickables.slice(0, 2).map((c) => c.html).join(" | ");
  const tierSample = (m.fontTiersSample || [])
    .slice(0, 3)
    .map((t) => `${t.size}px×${t.count}（如「${t.samples[0] ?? ""}」）`)
    .join(" / ");

  const hard = [
    ["横向溢出", m.docOverflowX, THRESHOLDS.docOverflowX, "=", ""],
    ["对比度不合格", m.contrastFail, THRESHOLDS.contrastFail, "=", contrastSample],
    ["11px 正文", m.body11, THRESHOLDS.body11, "=", (m.body11Sample || []).join(" / ")],
    ["有效命中区<32", m.hitUnder32.length, THRESHOLDS.hitUnder32, "=", hitSample],
    ["无名字可点", m.unnamedClickables.length, THRESHOLDS.unnamedClickables, "=", unnamedSample],
    ["图片缺 alt", m.imgNoAlt, THRESHOLDS.imgNoAlt, "=", ""],
    ["emoji", m.emoji, THRESHOLDS.emoji, "=", (m.emojiSample || []).join(" ")],
  ];
  // 减少动效时不许有还在跑的动画：占了媒体查询却不动，是最常见的「假装支持」。
  if (isReduced) hard.push(["运行中动画", m.runningAnimations, 0, "="]);
  // 静态页各有一条字号档位上限（安装器天然多一档）。
  if (mode === "static") hard.push(["字号档位", m.fontTierCount, staticTarget.fontTiers, "<=", tierSample]);

  for (const [checkName, actual, limit, op, detail = ""] of hard) {
    const ok = op === "=" ? actual === limit : op === "<=" ? actual <= limit : actual >= limit;
    record.checks.push({ name: checkName, actual, limit, op, ok });
    if (!ok) pushFailure(checkName, actual, limit, detail);
  }

  if (mode === "surface") {
    // spec v2 第 3e 条：字体层级、标题层级、label<13px、热区<44px 只观察、不判红。
    if (m.fontTierCount > THRESHOLDS.fontTiers) pushWarning("字号档位", m.fontTierCount, THRESHOLDS.fontTiers, tierSample);
    const levels = new Set(m.headings.map((h) => h.level)).size;
    if (levels < THRESHOLDS.headingLevels) {
      pushWarning(
        "标题层级",
        levels,
        THRESHOLDS.headingLevels,
        m.headings.map((h) => `${h.level}:${h.text}`).slice(0, 4).join(" / "),
      );
    }
  }
}

function evaluateV2Checks(record, v2, surface, width) {
  if (!v2 || v2.unavailable) {
    const detail = '没有找到 v2 自有区域（[data-testid="v2-shell"] 等），无法检查去 AI 味/配色/底部净空/气泡';
    const failure = {
      slug: surface.id,
      surface: surface.id,
      name: surface.name,
      width,
      check: "v2 自有区域",
      actual: 0,
      limit: 1,
      detail,
      selector: SELECTORS.shell,
      text: detail,
    };
    record.checks.push({ name: "v2 自有区域", actual: 0, limit: 1, op: "=", ok: false });
    record.failures.push(failure);
    report.failures.push(failure);
    return;
  }
  for (const def of V2_CHECKS) {
    const bucket = v2.violations[def.key] || { total: 0, items: [] };
    report.checks[def.key].total += bucket.total;
    for (const item of bucket.items) {
      report.checks[def.key].violations.push({ surface: surface.id, name: surface.name, width, theme: THEME, ...item });
    }
    const ok = bucket.total <= def.limit;
    record.checks.push({ name: def.name, actual: bucket.total, limit: def.limit, op: "<=", ok });
    if (!ok) {
      const first = bucket.items[0] || {};
      const detail = def.describe(first);
      const failure = {
        slug: surface.id,
        surface: surface.id,
        name: surface.name,
        width,
        check: def.name,
        actual: bucket.total,
        limit: def.limit,
        detail,
        selector: first.selector || "",
        text: String(first.text || first.match || first.value || "").slice(0, 120),
      };
      record.failures.push(failure);
      report.failures.push(failure);
    }
  }
}

// ---------- 单个表面 ----------
async function auditSurface(cdp, sid, surface, vp) {
  const width = vp.w;
  const height = vp.h;
  const slug = width === WIDTHS[0].w ? surface.id : `${surface.id}@${width}`;
  const record = {
    name: surface.name,
    id: surface.id,
    label: surface.label,
    width,
    height,
    theme: THEME,
    reduced: REDUCED,
    opened: false,
    metrics: null,
    v2: null,
    checks: [],
    warnings: [],
    failures: [],
  };
  report.surfaces[slug] = record;
  // 兼容旧报告：每个表面当成一条 page 记录（字段沿用 name/width/theme/failures/warnings）。
  report.pages[slug] = record;

  try {
    await surface.open(cdp, sid);
    record.opened = true;
  } catch (e) {
    const detail = e?.message ?? String(e);
    const failure = {
      slug,
      surface: surface.id,
      name: surface.name,
      width,
      check: "表面打开",
      actual: 0,
      limit: 1,
      detail,
      selector: surface.ready || "",
      text: detail,
    };
    record.checks.push({ name: "表面打开", actual: 0, limit: 1, op: "=", ok: false });
    record.failures.push(failure);
    report.failures.push(failure);
    log(`[audit] ${pad(slug, 24)} ✗ 表面打不开：${detail}`);
    try { await resetLayers(cdp, sid); } catch {}
    return record;
  }

  try {
    await waitForStableRegion(cdp, sid);
    const metrics = await evalJs(cdp, sid, `(${pageAudit.toString()})()`);
    record.metrics = metrics;
    evaluateMetrics(record, metrics, { mode: "surface", width, reduced: REDUCED, slug });
    const v2 = await evalJs(cdp, sid, `(${v2SurfaceAudit.toString()})()`);
    record.v2 = { roots: v2.roots, scanned: v2.scanned, unavailable: v2.unavailable };
    evaluateV2Checks(record, v2, surface, width);
  } catch (e) {
    const detail = e?.message ?? String(e);
    const failure = {
      slug,
      surface: surface.id,
      name: surface.name,
      width,
      check: "表面量测",
      actual: 0,
      limit: 1,
      detail,
      selector: surface.ready || "",
      text: detail,
    };
    record.failures.push(failure);
    report.failures.push(failure);
    log(`[audit] ${pad(slug, 24)} ✗ 量测失败：${detail}`);
    return record;
  }

  const m = record.metrics;
  log(
    `[audit] ${pad(slug, 24)} 打开✓ 对比=${m.contrastFail} 命中<32=${m.hitUnder32.length} 无名=${m.unnamedClickables.length} ` +
      `溢出=${m.docOverflowX} emoji=${m.emoji} 档位=${m.fontTierCount} v2(去AI味/配色/底部/气泡)=${v2Counts(record)} ` +
      (record.failures.length ? `✗ ${record.failures.length} 项` : "✓"),
  );

  if (SHOTS) {
    const file = path.join(SHOTS, `${surface.id}-${THEME}-${width}x${height}${REDUCED ? "-reduce" : ""}.png`);
    try { await shoot(cdp, sid, file); } catch {}
  }

  if (surface.close) {
    try {
      const closed = await surface.close(cdp, sid);
      if (!closed.ok) {
        record.warnings.push({ surface: surface.id, name: surface.name, width, check: "表面关闭", actual: 0, limit: 0, sample: closed.detail });
      }
    } catch (e) {
      record.warnings.push({
        surface: surface.id,
        name: surface.name,
        width,
        check: "表面关闭",
        actual: 0,
        limit: 0,
        sample: e?.message ?? String(e),
      });
    }
  }
  return record;
}

// ---------- 主流程 ----------
async function run() {
  let webBase = BASE;
  if (!webBase) {
    log(`[audit] 构建检查：packages/server/dist 存在=${fs.existsSync(path.join(ROOT, "packages/server/dist/index.js"))}`);
    if (!fs.existsSync(path.join(ROOT, "packages/server/dist/index.js"))) {
      throw new Error("没有 packages/server/dist，先跑 pnpm build（或 pnpm --filter @heming/server build）");
    }
    log("[audit] 启动 server + vite …");
    startServer();
    startWeb();
    await waitHttp(`http://127.0.0.1:${SERVER_PORT}/api/health`, 45000, "server /api/health");
    await waitHttp(`http://localhost:${WEB_PORT}/`, 60000, "vite dev");
    webBase = `http://localhost:${WEB_PORT}`;
  }

  log("[audit] 启动 headless Chrome …");
  startChrome();
  await waitHttp(`http://127.0.0.1:${CDP_PORT}/json/version`, 30000, "chrome devtools");

  const version = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
  const cdp = new CDP();
  await cdp.connect(version.webSocketDebuggerUrl);
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId: sid } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Page.enable", {}, sid);
  await cdp.send("Runtime.enable", {}, sid);
  await cdp.send("Log.enable", {}, sid);
  attachPageErrorCapture(cdp, sid);
  await cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { width: WIDTHS[0].w, height: WIDTHS[0].h, deviceScaleFactor: 1, mobile: false },
    sid,
  );

  report = {
    base: webBase,
    theme: THEME,
    reduced: REDUCED,
    at: new Date().toISOString(),
    surfaces: {},
    pages: {},
    checks: {
      aiFlavor: { name: "去 AI 味", total: 0, violations: [] },
      bannedColors: { name: "禁用纯白/纯黑/紫色", total: 0, violations: [] },
      bottomClearance: { name: "底部净空", total: 0, violations: [] },
      chatBubble: { name: "禁止传统聊天气泡", total: 0, violations: [] },
    },
    warnings: [],
    failures: [],
    pageErrors: [],
  };

  const loaded = cdp.once("Page.loadEventFired", 30000, sid);
  await cdp.send("Page.navigate", { url: webBase }, sid);
  await loaded;

  const login = await ensureLogin(cdp, sid, webBase);
  if (!login.ok) {
    const failure = {
      slug: "auth",
      surface: "auth",
      name: "登录 / v2 壳",
      width: WIDTHS[0].w,
      check: "登录",
      actual: 0,
      limit: 1,
      detail: login.detail,
      selector: SELECTORS.shell,
      text: login.detail,
    };
    report.failures.push(failure);
    report.pageErrors = pageErrors.slice();
    log(`\n[audit] ✗ 登录/壳判据失败：${login.detail}`);
    log(`[audit] 现场：${JSON.stringify(login.diag ?? {})}`);
    if (pageErrors.length > 0) {
      log(`[audit] 页面异常 ${pageErrors.length} 条（按发生顺序，最多列 5 条）：`);
      for (const err of pageErrors.slice(0, 5)) {
        log(`  - [${err.kind}] ${err.text}${err.url ? ` @ ${err.url}` : ""}`);
      }
    }
    if (login.diag && login.diag.hasTopbar) {
      log(
        '[audit] 提示：页面里还有旧 [data-testid="topbar"]。这是预期的中间态（v2 壳可能还没接管已登录渲染），' +
          "本次报告据此判定 audit 自身可运行、产品未达标，不建议放宽门槛。",
      );
    }
  }

  if (login.ok && THEME !== "light") {
    const applied = await setTheme(cdp, sid, THEME);
    log(`[audit] 主题=${applied.applied || "unset"}（${applied.via}）`);
    if (/兜底/.test(applied.via)) {
      report.warnings.push({ slug: "theme", surface: null, name: "主题切换", width: null, check: "主题切换", actual: 0, limit: 0, sample: applied.via });
    }
  }
  if (REDUCED) {
    // 系统「减少动效」是运行期可切换的，审计也要能切：切完这个媒体查询，页面里的
    // @media (prefers-reduced-motion: reduce) 才会生效，runningAnimations 才说明问题。
    await cdp.send(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-reduced-motion", value: "reduce" }] },
      sid,
    );
    log("[audit] 媒体=prefers-reduced-motion:reduce");
  }

  const surfaceMatches = (s) => !ONLY_PAGE || s.id === ONLY_PAGE || s.id.startsWith(`${ONLY_PAGE}-`);
  const staticMatches = (t) => !ONLY_PAGE || ONLY_PAGE.startsWith(t.id) || t.id === ONLY_PAGE;
  const matchedSurfaces = SURFACES.filter(surfaceMatches);
  const matchedStatic = STATIC_TARGETS.filter(staticMatches);
  if (ONLY_PAGE && matchedSurfaces.length === 0 && matchedStatic.length === 0) {
    throw new Error(
      `--page=${ONLY_PAGE} 没有匹配任何表面或静态页；可用：${[...SURFACES.map((s) => s.id), ...STATIC_TARGETS.map((t) => t.id)].join(", ")}`,
    );
  }

  for (const vp of WIDTHS) {
    if (vp.w !== WIDTHS[0].w || vp.h !== WIDTHS[0].h) {
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width: vp.w, height: vp.h, deviceScaleFactor: 1, mobile: false },
        sid,
      );
      await sleep(700); // 等媒体查询重排（v2 的浮件展开/收起阈值就在这一拍发生）
      log(`[audit] 视口 ${vp.w}×${vp.h}`);
    }
    if (matchedSurfaces.length === 0) continue;
    if (!login.ok) {
      // 登录/壳不可用时不要逐个空等：每个表面明确记一条「未执行」，
      // 报告里能看出「表面没量」的原因，而不是把 9 个表面伪装成通过。
      for (const surface of matchedSurfaces) {
        const slug = vp.w === WIDTHS[0].w ? surface.id : `${surface.id}@${vp.w}`;
        const detail = "登录或 v2 壳未就绪，未执行交互审计";
        const record = {
          name: surface.name,
          id: surface.id,
          label: surface.label,
          width: vp.w,
          height: vp.h,
          theme: THEME,
          reduced: REDUCED,
          opened: false,
          metrics: null,
          v2: null,
          checks: [],
          warnings: [],
          failures: [],
        };
        const failure = {
          slug,
          surface: surface.id,
          name: surface.name,
          width: vp.w,
          check: "表面打开",
          actual: 0,
          limit: 1,
          detail,
          selector: surface.ready || "",
          text: detail,
        };
        record.checks.push({ name: "表面打开", actual: 0, limit: 1, op: "=", ok: false });
        record.failures.push(failure);
        report.surfaces[slug] = record;
        report.pages[slug] = record;
        report.failures.push(failure);
      }
      continue;
    }
    for (const surface of matchedSurfaces) {
      await auditSurface(cdp, sid, surface, vp);
    }
  }

  // ---------- 静态页：随手问浮窗 / 启动闪屏 / 自绘安装器 ----------
  /*
   * 三页都是自包含 HTML（不 import web 令牌，令牌内联了一份），不能当路由跑；
   * 用 file:// + 媒体模拟打开，浅/深 × 常规/减少动效 各量一次。
   * 这三页与 v2 壳无关，检查逻辑保持原样：判「版式与可读性」，标题层级不判。
   */
  const auditStatic = async (target, theme, motion) => {
    const slug = `${target.id}-${theme}${motion === "reduce" ? "-reduce" : ""}`;
    const url = "file:///" + path.resolve(ROOT, target.file).replace(/\\/g, "/");
    const { targetId: fsTargetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId: fsid } = await cdp.send("Target.attachToTarget", { targetId: fsTargetId, flatten: true });
    await cdp.send("Page.enable", {}, fsid);
    await cdp.send("Runtime.enable", {}, fsid);
    // 媒体查询必须在导航前注入，否则页面已经按系统偏好算过一轮样式了。
    await cdp.send(
      "Emulation.setEmulatedMedia",
      {
        features: [
          { name: "prefers-color-scheme", value: theme },
          { name: "prefers-reduced-motion", value: motion },
        ],
      },
      fsid,
    );
    const fileLoaded = cdp.once("Page.loadEventFired", 20000, fsid);
    await cdp.send("Page.navigate", { url }, fsid);
    await fileLoaded;
    // 三页都认显式 data-theme（闪屏由 ?theme= 写，随手问继承主窗），直接设属性最稳，
    // 不必猜 @media (prefers-color-scheme) 里哪条分支赢了。
    await evalJs(cdp, fsid, `document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)})`);
    await evalJs(cdp, fsid, "document.fonts.ready.then(() => true)");
    await sleep(250);
    const metrics = await evalJs(cdp, fsid, `(${pageAudit.toString()})()`);
    await cdp.send("Target.closeTarget", { targetId: fsTargetId });

    const record = {
      name: target.label,
      id: target.id,
      label: `${target.label}（${theme}${motion === "reduce" ? "·减少动效" : ""}）`,
      width: null,
      height: null,
      theme,
      reduced: motion === "reduce",
      opened: true,
      metrics,
      v2: null,
      checks: [],
      warnings: [],
      failures: [],
    };
    report.pages[slug] = record;
    evaluateMetrics(record, metrics, {
      mode: "static",
      width: null,
      slug,
      reduced: motion === "reduce",
      staticTarget: target,
    });
    log(
      `[audit] ${pad(slug, 30)} 字号档=${String(metrics.fontTierCount).padEnd(2)} <13px=${String(metrics.labelUnder13Count).padEnd(3)} ` +
        `对比度=${metrics.contrastFail} 命中区<32=${metrics.hitUnder32.length} 无名字可点=${metrics.unnamedClickables.length} ` +
        `溢出=${metrics.docOverflowX} 动画=${metrics.runningAnimations} ${record.failures.length ? `✗ ${record.failures.length} 项` : "✓"}`,
    );
  };
  for (const target of matchedStatic) {
    for (const theme of ["light", "dark"]) {
      await auditStatic(target, theme, "no-preference");
      await auditStatic(target, theme, "reduce");
    }
  }

  // ---------- 观察项（不判红，记账） ----------
  for (const [slug, page] of Object.entries(report.pages)) {
    const m = page.metrics;
    if (!m) continue;
    if (m.labelUnder13Count > WARN_LIMITS.labelUnder13) {
      report.warnings.push({ slug, surface: page.id ?? null, name: page.name, width: page.width ?? null, check: "<13px 文本", actual: m.labelUnder13Count, limit: WARN_LIMITS.labelUnder13, sample: m.labelUnder13Sample });
    }
    if (m.hitUnder44Count > WARN_LIMITS.hitUnder44) {
      report.warnings.push({ slug, surface: page.id ?? null, name: page.name, width: page.width ?? null, check: "命中区<44", actual: m.hitUnder44Count, limit: WARN_LIMITS.hitUnder44, sample: m.hitUnder44Sample });
    }
  }

  report.pageErrors = pageErrors.slice();
  if (JSON_OUT) {
    fs.mkdirSync(path.dirname(path.resolve(ROOT, JSON_OUT)), { recursive: true });
    fs.writeFileSync(path.resolve(ROOT, JSON_OUT), JSON.stringify(report, null, 1));
  }

  // ---------- 打印汇总 ----------
  for (const def of V2_CHECKS) {
    const bucket = report.checks[def.key];
    log(`\n[audit] v2 检查 · ${def.name}：${bucket.total} 处${bucket.total ? "" : " ✓"}`);
    for (const v of bucket.violations.slice(0, 5)) {
      log(`  - ${v.name}@${v.width ?? "-"} ${def.describe(v)}`);
    }
    if (bucket.total > 5) log(`  - 其余 ${bucket.total - 5} 处见 JSON 明细`);
  }

  const surfaceSlugs = Object.keys(report.surfaces);
  if (surfaceSlugs.length) {
    log("\n[audit] 表面总览（失败项数见行尾）");
    for (const slug of surfaceSlugs) {
      const rec = report.surfaces[slug];
      const m = rec.metrics;
      if (!m) {
        log(`  ${pad(slug, 26)} ${rec.opened ? "✗ 量测缺失" : "✗ 未打开"}`);
        continue;
      }
      log(
        `  ${pad(slug, 26)} 对比=${m.contrastFail} 命中<32=${m.hitUnder32.length} 无名=${m.unnamedClickables.length} ` +
          `溢出=${m.docOverflowX} emoji=${m.emoji} 档位=${m.fontTierCount} v2=${v2Counts(rec)} ` +
          (rec.failures.length ? `✗ ${rec.failures.length} 项` : "✓"),
      );
    }
  }

  const staticSlugs = Object.keys(report.pages).filter((s) => staticTargetOf(s));
  if (staticSlugs.length) {
    log("\n[audit] 静态页（file://，浅/深 × 常规/减少动效）");
    for (const slug of staticSlugs) {
      const rec = report.pages[slug];
      const m = rec.metrics;
      log(
        `  ${pad(slug, 30)} 字号档=${m.fontTierCount} <13px=${m.labelUnder13Count} 命中区<32=${m.hitUnder32.length} ` +
          `对比度=${m.contrastFail} 溢出=${m.docOverflowX} 动画=${m.runningAnimations} ` +
          (rec.failures.length ? `✗ ${rec.failures.length} 项` : "✓"),
      );
    }
  }

  report.pageErrors = pageErrors.slice();
  if (report.pageErrors.length) {
    log(`\n[audit] ⚠ 浏览器侧异常/报错 ${report.pageErrors.length} 条（见 JSON report.pageErrors）：`);
    for (const err of report.pageErrors.slice(0, 5)) {
      log(`  - [${err.kind}] ${err.text}${err.url ? ` @ ${err.url}` : ""}`);
    }
  }

  if (report.warnings.length) {
    log(`\n[audit] ⚠ ${report.warnings.length} 项观察项（不判红，见 JSON 明细）：`);
    for (const w of report.warnings.slice(0, 12)) {
      const sample = w.sample && w.sample.length ? `（如「${Array.isArray(w.sample) ? w.sample[0] : w.sample}」）` : "";
      log(`  - ${w.slug ?? w.name}${w.width ? `@${w.width}` : ""} / ${w.check ?? w.name}: ${w.actual}${sample}`);
    }
    if (report.warnings.length > 12) log(`  - 其余 ${report.warnings.length - 12} 项省略`);
  }

  if (JSON_OUT) log(`\n[audit] 明细写入 ${JSON_OUT}`);

  if (report.failures.length) {
    log(`\n[audit] ✗ ${report.failures.length} 项越界：`);
    for (const f of report.failures) {
      const where = f.surface ? `${f.surface}@${f.width ?? "-"}` : f.slug;
      log(`  - ${where} / ${f.check ?? f.name}: 实际 ${f.actual}，要求 ${f.limit}${f.detail ? `｜${String(f.detail).slice(0, 160)}` : ""}`);
    }
    return 1;
  }
  log("\n[audit] ✓ 全部门槛通过");
  return 0;
}

function cleanup() {
  for (const { child } of children.reverse()) {
    if (child && child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch {}
    }
  }
}

let exitCode = 1;
try {
  exitCode = await run();
} catch (e) {
  console.error("[audit] 失败：" + (e?.message ?? e));
  exitCode = 1;
} finally {
  cleanup();
}
process.exit(exitCode);
