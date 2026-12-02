"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const {
  CSP_HEADER,
  CSP_MODES,
  CSP_REPORT_ONLY_HEADER,
  DEFAULT_API_ORIGIN,
  DEFAULT_CSP_MODE,
  buildCsp,
  contentTypeFor,
  cspHeadersFor,
  buildWidgetCsp,
  widgetCspHeaders,
  resolveWidgetRequest,
  frameAncestorSource,
  injectWidgetBridgeScript,
  isWidgetBridgeRequest,
  WIDGET_BRIDGE_PATH,
  WIDGET_BRIDGE_TAG,
  WIDGET_BRIDGE_INJECT_MAX_BYTES,
  isAssetRequest,
  normalizeCspMode,
  parseCspViolation,
  resolveAssetPath,
  resolveRequest,
  wsOriginOf,
} = require("./app-protocol");

const ROOT = path.resolve("/tmp/fake-web-root");

// ── MIME ──

test("contentTypeFor：常见静态资源类型正确", () => {
  assert.match(contentTypeFor("a/index.html"), /^text\/html/);
  assert.match(contentTypeFor("a/index.js"), /^text\/javascript/);
  assert.match(contentTypeFor("a/index.css"), /^text\/css/);
  assert.equal(contentTypeFor("a/x.svg"), "image/svg+xml");
  assert.equal(contentTypeFor("a/x.woff2"), "font/woff2");
  assert.equal(contentTypeFor("a/x.json"), "application/json; charset=utf-8");
});

test("contentTypeFor：大小写不敏感", () => {
  assert.match(contentTypeFor("A.INDEX.HTML"), /^text\/html/);
  assert.equal(contentTypeFor("X.SVG"), "image/svg+xml");
});

test("contentTypeFor：未知扩展名不猜（octet-stream，避免把二进制当 HTML 执行）", () => {
  assert.equal(contentTypeFor("a/x.bin"), "application/octet-stream");
  assert.equal(contentTypeFor("a/noext"), "application/octet-stream");
});

// ── 资源 vs 前端路由 ──

test("isAssetRequest：有扩展名是资源，无扩展名是前端路由", () => {
  assert.equal(isAssetRequest("/assets/index-abc.js"), true);
  assert.equal(isAssetRequest("/x.css"), true);
  assert.equal(isAssetRequest("/"), false);
  assert.equal(isAssetRequest("/chat"), false);
  assert.equal(isAssetRequest("/settings/profile"), false);
});

// ── 路径解析与目录穿越防护 ──

test("resolveAssetPath：常规路径解析到 root 之下", () => {
  assert.equal(resolveAssetPath("/", ROOT), ROOT);
  assert.equal(resolveAssetPath("/index.html", ROOT), path.join(ROOT, "index.html"));
  assert.equal(resolveAssetPath("/assets/a.js", ROOT), path.join(ROOT, "assets", "a.js"));
});

test("resolveAssetPath：百分号编码被解码", () => {
  assert.equal(resolveAssetPath("/a%20b.js", ROOT), path.join(ROOT, "a b.js"));
});

test("resolveAssetPath：目录穿越一律拒绝（明文、编码、反斜杠三种写法）", () => {
  for (const evil of [
    "/../secret",
    "/../../etc/passwd",
    "/%2e%2e/secret",
    "/a/../../secret",
    "/..\\secret",
    "/a/..\\..\\secret",
  ]) {
    assert.equal(resolveAssetPath(evil, ROOT), null, `应拒绝：${evil}`);
  }
});

test("resolveAssetPath：非法百分号编码返回 null（不抛）", () => {
  assert.equal(resolveAssetPath("/%E0%A4%A", ROOT), null);
});

// ── 请求 → 文件 ──

function fakeFs(existing) {
  const set = new Set(existing.map((p) => path.join(ROOT, p)));
  return (f) => set.has(f);
}

test("resolveRequest：根路径回落首页", () => {
  const r = resolveRequest("/", ROOT, fakeFs(["index.html"]));
  assert.equal(r.file, path.join(ROOT, "index.html"));
  assert.equal(r.spaFallback, true);
});

test("resolveRequest：无扩展名路径回落首页（前端路由）", () => {
  const r = resolveRequest("/settings/profile", ROOT, fakeFs(["index.html"]));
  assert.equal(r.file, path.join(ROOT, "index.html"));
  assert.equal(r.spaFallback, true);
});

test("resolveRequest：命中资源直接送出，且不算回落", () => {
  const r = resolveRequest("/assets/index-abc.js", ROOT, fakeFs(["index.html", "assets/index-abc.js"]));
  assert.equal(r.file, path.join(ROOT, "assets", "index-abc.js"));
  assert.equal(r.spaFallback, false);
});

test("resolveRequest：**资源缺失不回落首页**（回落会把 404 变成 MIME 错误，极难排查）", () => {
  const r = resolveRequest("/assets/missing.js", ROOT, fakeFs(["index.html"]));
  assert.equal(r, null);
});

test("resolveRequest：目录穿越返回 null（调用方回 403/404）", () => {
  assert.equal(resolveRequest("/../secret", ROOT, fakeFs(["index.html"])), null);
});

test("resolveRequest：不带扩展名的隐藏文件请求视为资源（如 /.env）", () => {
  // ".env" 的 extname 是 ""，但它是文件不是路由 —— 这里按路由处理回落首页，
  // 属可接受行为（回落的是自家首页，不泄漏任何文件内容）。
  const r = resolveRequest("/.env", ROOT, fakeFs(["index.html"]));
  assert.equal(r.file, path.join(ROOT, "index.html"));
});

// ───────────────────────────── CSP 基线（P0-6，d.60） ─────────────────────────────

/** 从策略串里取某条指令的值（便于逐条断言）。 */
function directiveOf(policy, name) {
  const hit = policy.split("; ").find((part) => part.startsWith(`${name} `));
  return hit ? hit.slice(name.length + 1).split(" ") : null;
}

test("normalizeCspMode：只认 off/report/enforce，非法与空值回落默认（report）", () => {
  assert.deepEqual(CSP_MODES, ["off", "report", "enforce"]);
  assert.equal(DEFAULT_CSP_MODE, "report");
  assert.equal(normalizeCspMode("enforce"), "enforce");
  assert.equal(normalizeCspMode(" OFF "), "off");
  assert.equal(normalizeCspMode("report"), "report");
  assert.equal(normalizeCspMode("report-only"), "report"); // 不是合法值 → 回落默认
  assert.equal(normalizeCspMode(""), "report");
  assert.equal(normalizeCspMode(undefined), "report");
});

test("wsOriginOf：http→ws、https→wss，非法返回 null", () => {
  assert.equal(wsOriginOf("http://47.92.39.184"), "ws://47.92.39.184");
  assert.equal(wsOriginOf("https://example.com"), "wss://example.com");
  assert.equal(wsOriginOf("ftp://example.com"), null);
  assert.equal(wsOriginOf("不是 URL"), null);
});

test("buildCsp：script-src 只有 self/app:/wasm-unsafe-eval（绝不 unsafe-inline / unsafe-eval）", () => {
  const policy = buildCsp();
  const script = directiveOf(policy, "script-src");
  // 'wasm-unsafe-eval' 是硬证据（shiki oniguruma wasm / pdfjs 图像解码 / Live2D cubism core），
  // 它只放开 WASM 编译，不放开 eval / new Function。
  assert.deepEqual(script, ["'self'", "app:", "'wasm-unsafe-eval'"]);
  assert.ok(!script.includes("'unsafe-inline'"));
  assert.ok(!script.includes("'unsafe-eval'"));
  // style-src 的 'unsafe-inline' 是本轮唯一的内联豁免（理由见 buildCsp 注释）
  assert.ok(policy.includes("style-src 'self' app: 'unsafe-inline'"));
});

test("buildCsp：style-src 保留 'unsafe-inline'（KaTeX/内联 style 的既成事实）", () => {
  const style = directiveOf(buildCsp(), "style-src");
  assert.ok(style.includes("'unsafe-inline'"));
  assert.ok(style.includes("'self'"));
});

test("buildCsp：connect-src 含 API 源及 ws、TLS 通配与本机回环（用户自填 baseUrl 不被挡）", () => {
  const connect = directiveOf(buildCsp(), "connect-src");
  assert.ok(connect.includes("'self'"));
  assert.ok(connect.includes("app:"));
  assert.ok(connect.includes(DEFAULT_API_ORIGIN));
  assert.ok(connect.includes("ws://47.92.39.184"));
  assert.ok(connect.includes("https:")); // 用户自建 https 供应商 / MCP / Registry
  assert.ok(connect.includes("wss:"));
  assert.ok(connect.includes("http://127.0.0.1:*")); // Ollama / 本机模型服务
  assert.ok(connect.includes("http://localhost:*"));
  assert.ok(connect.includes("ws://127.0.0.1:*")); // 自建服务节点的实时协作
  assert.ok(connect.includes("ws://localhost:*"));
});

test("buildCsp：自定义 API 源与运维附加来源被并入且去重", () => {
  const connect = directiveOf(
    buildCsp({
      apiOrigin: "https://heming.example.com",
      extraConnect: ["http://192.168.1.9:8787", "https:", "http://192.168.1.9:8787"],
    }),
    "connect-src",
  );
  assert.ok(connect.includes("https://heming.example.com"));
  assert.ok(connect.includes("wss://heming.example.com"));
  assert.ok(connect.includes("http://192.168.1.9:8787"));
  // 去重：同一来源只出现一次
  assert.equal(connect.filter((item) => item === "http://192.168.1.9:8787").length, 1);
  assert.equal(connect.filter((item) => item === "https:").length, 1);
});

test("buildCsp：其余基线指令齐全", () => {
  const policy = buildCsp();
  assert.deepEqual(directiveOf(policy, "default-src"), ["'self'", "app:"]);
  assert.deepEqual(directiveOf(policy, "object-src"), ["'none'"]);
  assert.deepEqual(directiveOf(policy, "base-uri"), ["'self'"]);
  assert.deepEqual(directiveOf(policy, "frame-ancestors"), ["'none'"]);
  assert.deepEqual(directiveOf(policy, "worker-src"), ["'self'", "blob:"]); // pdfjs worker
  assert.ok(directiveOf(policy, "img-src").includes("data:"));
  assert.ok(directiveOf(policy, "img-src").includes("blob:"));
  assert.ok(directiveOf(policy, "font-src").includes("data:"));
});

test("buildCsp：主窗允许嵌 widget:// 帧（d.141 插件页面改成 iframe 内嵌）", () => {
  // 宿主页面要能嵌插件页面；只放方案级来源，具体可嵌哪个插件由 will-frame-navigate 逐次校验。
  assert.deepEqual(directiveOf(buildCsp(), "frame-src"), ["'self'", "app:", "widget:"]);
  // 插件页自己的策略不受影响：插件之间仍不能互嵌（buildWidgetCsp 的 frame-src 'none'）。
  assert.deepEqual(directiveOf(buildWidgetCsp({}), "frame-src"), ["'none'"]);
});

test("buildCsp：主窗口**不放** unsafe-eval（pixi 已随桌宠搬进 widget 插件）", () => {
  const policy = buildCsp();
  assert.deepEqual(directiveOf(policy, "form-action"), ["'self'"]);
  assert.deepEqual(directiveOf(policy, "script-src"), ["'self'", "app:", "'wasm-unsafe-eval'"]);
  assert.ok(!policy.includes("'unsafe-eval'"), "主窗口不应出现 unsafe-eval");
});

test("buildWidgetCsp：独立 origin 的最小策略（无回环通配、不继承 https: 通配）", () => {
  const policy = buildWidgetCsp({ network: [], eval: false });
  assert.deepEqual(directiveOf(policy, "default-src"), ["'self'"]);
  assert.deepEqual(directiveOf(policy, "script-src"), ["'self'", "'wasm-unsafe-eval'"]);
  assert.deepEqual(directiveOf(policy, "base-uri"), ["'none'"]);
  assert.deepEqual(directiveOf(policy, "form-action"), ["'none'"]);
  const connect = directiveOf(policy, "connect-src");
  assert.ok(connect.includes("'self'"));
  // 审计 P0-1：不再放开本机回环通配（否则可 POST 到本机任意端口）
  assert.ok(!connect.includes("http://127.0.0.1:*"));
  assert.ok(!connect.includes("http://localhost:*"));
  assert.ok(!connect.includes("https:"), "插件不继承主窗的 https: 通配");
  assert.ok(!connect.includes("wss:"));
  // 未声明 chat 时，即使主进程传了网关 origin 也不放行（fail-closed）
  const denied = directiveOf(
    buildWidgetCsp({ network: [], chat: false }, { gatewayOrigin: "http://127.0.0.1:4321" }),
    "connect-src",
  );
  assert.ok(!denied.includes("http://127.0.0.1:4321"));
});

test("buildWidgetCsp：eval 只在清单声明 eval:true 时放开（pixi 6）", () => {
  const policy = buildWidgetCsp({ network: [], eval: true });
  assert.ok(directiveOf(policy, "script-src").includes("'unsafe-eval'"));
});

test("buildWidgetCsp：connect-src = 本机网关 origin（精确端口）+ 清单 network 逐 host", () => {
  const policy = buildWidgetCsp(
    { network: ["api.acme.com", "127.0.0.1:3425", "https://mp.example.com/base"], chat: true },
    { gatewayOrigin: "http://127.0.0.1:43210/v1" },
  );
  const connect = directiveOf(policy, "connect-src");
  assert.ok(connect.includes("http://127.0.0.1:43210"), "网关 origin 精确到端口");
  assert.ok(!connect.includes("http://127.0.0.1:*"), "不得出现回环通配");
  assert.ok(connect.includes("http://api.acme.com"));
  assert.ok(connect.includes("https://api.acme.com"));
  assert.ok(connect.includes("http://127.0.0.1:3425"));
  assert.ok(connect.includes("https://mp.example.com"));
  assert.ok(!connect.includes("https:"), "仍是逐 host，不是通配");
});

test("buildWidgetCsp：审计 P0-1 外泄链——回环只剩网关 origin，非法/外网 origin 一律忽略", () => {
  const policy = buildWidgetCsp({ network: [], eval: true, chat: true }, { gatewayOrigin: "http://127.0.0.1:51234/v1" });
  assert.deepEqual(directiveOf(policy, "connect-src"), ["'self'", "http://127.0.0.1:51234"]);
  assert.ok(!policy.includes("127.0.0.1:*"));
  assert.ok(!policy.includes("localhost:*"));
  // 非法 scheme / 非本机 host 都不接受（网关只可能在本机回环）
  assert.deepEqual(
    directiveOf(buildWidgetCsp({ chat: true }, { gatewayOrigin: "javascript:alert(1)" }), "connect-src"),
    ["'self'"],
  );
  assert.deepEqual(
    directiveOf(buildWidgetCsp({ chat: true }, { gatewayOrigin: "https://evil.example.com" }), "connect-src"),
    ["'self'"],
  );
});

test("buildWidgetCsp：CSP 最小基线不可退化（d.110 回归守卫；删任何一条都会红）", () => {
  // 这组指令是「界面插件不得做的事」的运行时强制点，任何一条丢失都等于放开一类攻击面：
  // object-src/base-uri/frame-ancestors/frame-src/form-action 全 'none'，default-src 只 self。
  const baseline = {
    "default-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'none'"],
    "frame-ancestors": ["'none'"],
    "frame-src": ["'none'"],
    "form-action": ["'none'"],
  };
  const cases = [
    { network: [], eval: false },
    { network: [], eval: true },
    // 非默认端口 + 带路径的声明：端口必须原样保留，不能被压成域名/通配
    { network: ["api.acme.com", "127.0.0.1:3425", "https://mp.example.com/base"], eval: true },
  ];
  for (const permissions of cases) {
    const where = JSON.stringify(permissions);
    const policy = buildWidgetCsp(permissions);

    for (const [name, values] of Object.entries(baseline)) {
      assert.deepEqual(directiveOf(policy, name), values, `${name} 基线丢了：${where}`);
    }

    // script-src：只 self（+ wasm），unsafe-eval 严格跟随清单
    const script = directiveOf(policy, "script-src");
    assert.ok(script.includes("'self'"), where);
    assert.equal(script.includes("'unsafe-eval'"), permissions.eval === true, `unsafe-eval 开关不对：${where}`);

    // connect-src：无 https:/wss:/任意通配；非默认端口保留
    const connect = directiveOf(policy, "connect-src");
    for (const forbidden of ["https:", "wss:", "*", "http:", "ws:"]) {
      assert.ok(!connect.includes(forbidden), `connect-src 不得出现通配 ${forbidden}：${where}`);
    }
    if (permissions.network.includes("127.0.0.1:3425")) {
      assert.ok(connect.includes("http://127.0.0.1:3425"), where);
      assert.ok(connect.includes("https://127.0.0.1:3425"), where);
    }
    // 整条策略里也不允许出现「任意来源」写法
    assert.ok(!policy.includes("frame-src *"), where);
    assert.ok(!policy.includes("default-src *"), where);
  }
});

test("buildWidgetCsp：清单 network 里的分号/通配不能注入 CSP 指令", () => {
  // permissions.network 来自插件清单（安装时只做 trim/lowercase），必须是「只能进
  // connect-src 的 host」，不能借分号提前闭合 connect-src 覆盖 object-src 等基线。
  const malicious = [
    "x; object-src *",
    "x; frame-src *",
    "x; base-uri *",
    "x; frame-ancestors *",
    "evil.com 'unsafe-eval'",
    "*",
    "user@evil.com",
    "evil.com/path",
    "http://evil.com:80/x; object-src *",
  ];
  for (const host of malicious) {
    const policy = buildWidgetCsp({ network: [host] });
    assert.deepEqual(directiveOf(policy, "object-src"), ["'none'"], host);
    assert.deepEqual(directiveOf(policy, "base-uri"), ["'none'"], host);
    assert.deepEqual(directiveOf(policy, "frame-ancestors"), ["'none'"], host);
    assert.deepEqual(directiveOf(policy, "frame-src"), ["'none'"], host);
    assert.deepEqual(directiveOf(policy, "connect-src"), ["'self'"], host);
    assert.ok(!policy.includes("object-src *"), host);
  }
});

test("widgetCspHeaders：灰度模式与 cspHeadersFor 同口径", () => {
  assert.deepEqual(Object.keys(widgetCspHeaders({}, { mode: "enforce" })), [CSP_HEADER]);
  assert.deepEqual(Object.keys(widgetCspHeaders({}, {})), [CSP_REPORT_ONLY_HEADER]);
  assert.deepEqual(widgetCspHeaders({}, { mode: "off" }), {});
});

test("resolveWidgetRequest：不回落入口，越界/缺失都返回 null", () => {
  const exists = (file) => file === path.join(ROOT, "files", "index.html");
  assert.deepEqual(resolveWidgetRequest("/files/index.html", ROOT, exists), {
    file: path.join(ROOT, "files", "index.html"),
    spaFallback: false,
  });
  // 资源缺失：绝不回落入口（否则 404 会变成一块内容可疑的透明窗）
  assert.equal(resolveWidgetRequest("/files/missing.js", ROOT, exists), null);
  // 路径穿越
  assert.equal(resolveWidgetRequest("/../../etc/passwd", ROOT, () => true), null);
});

test("cspHeadersFor：默认 report-only，enforce 换头名，off 不带头", () => {
  const report = cspHeadersFor("/", {});
  assert.deepEqual(Object.keys(report), [CSP_REPORT_ONLY_HEADER]);
  const enforce = cspHeadersFor("/", { mode: "enforce" });
  assert.deepEqual(Object.keys(enforce), [CSP_HEADER]);
  assert.deepEqual(cspHeadersFor("/", { mode: "off" }), {});
  // 未知模式回落默认 report（不会误关）
  assert.deepEqual(Object.keys(cspHeadersFor("/", { mode: "随便" })), [CSP_REPORT_ONLY_HEADER]);
});

test("cspHeadersFor：app:// 不再按路径分叉（桌宠入口已删除）", () => {
  const headers = cspHeadersFor("/pet.html", { mode: "enforce" });
  assert.ok(headers[CSP_HEADER].includes("form-action 'self'"));
});

test("parseCspViolation：新措辞（Connecting to … violates … directive: \"connect-src …\"）", () => {
  // 冒烟实测原文（Chromium 145），后半段策略原文不能被当成被拦 URI
  const message =
    'Connecting to \'http://example.invalid/csp-probe\' violates the following Content Security Policy directive: ' +
    '"connect-src \'self\' app: http://47.92.39.184 ws://47.92.39.184 https: wss: http://127.0.0.1:* http://localhost:*". ' +
    "The policy is report-only.";
  assert.deepEqual(parseCspViolation(message, "app://heming/assets/index-abc.js", 0), {
    directive: "connect-src",
    blockedUri: "http://example.invalid/csp-probe",
    source: "app://heming/assets/index-abc.js",
    line: 0,
  });
});

test("parseCspViolation：内联脚本违例（单引号包裹的 directive 也要认）", () => {
  // 冒烟实测原文
  const message =
    "Executing inline script violates the following Content Security Policy directive " +
    "'script-src 'self' app: 'wasm-unsafe-eval''. Either the 'unsafe-inline' keyword, a hash " +
    "('sha256-rUyhxVx22GHRTr/3BUsaoLEzhgPY3LC9VOB0R9WeTf8='), or a nonce ('nonce-...') is required " +
    "to enable inline execution.";
  const violation = parseCspViolation(message);
  assert.equal(violation.directive, "script-src");
  assert.equal(violation.blockedUri, "inline");
});

test("parseCspViolation：策略本身的非法来源告警记为 invalid-source（不是页面违例）", () => {
  const message =
    "The source list for the Content Security Policy directive 'connect-src' contains an invalid " +
    "source: 'http://[::1]:*'. It will be ignored.";
  assert.deepEqual(parseCspViolation(message), {
    directive: "connect-src",
    blockedUri: "invalid-source",
    source: "",
    line: 0,
  });
});

test("parseCspViolation：旧措辞（Refused to connect to … because it violates … directive: \"…\"）", () => {
  const message =
    "Refused to connect to 'http://127.0.0.1:9999/v1/chat' because it violates the following " +
    'Content Security Policy directive: "connect-src \'self\' https: wss:".';
  const violation = parseCspViolation(message, "app://heming/assets/x.js", 42);
  assert.equal(violation.directive, "connect-src");
  assert.equal(violation.blockedUri, "http://127.0.0.1:9999/v1/chat");
  assert.equal(violation.line, 42);
});

test("parseCspViolation：内联样式违例记为 inline，指令取 style-src", () => {
  const violation = parseCspViolation(
    "Refused to apply inline style because it violates the following Content Security Policy directive: \"style-src 'self'\".",
  );
  assert.equal(violation.blockedUri, "inline");
  assert.equal(violation.directive, "style-src");
});

test("parseCspViolation：渲染层重复报的 Fetch API 消息也能取出被拦 URL", () => {
  const message =
    "Fetch API cannot load http://example.invalid/csp-probe. Refused to connect because it violates " +
    "the document's Content Security Policy.";
  assert.deepEqual(parseCspViolation(message), {
    directive: "unknown",
    blockedUri: "http://example.invalid/csp-probe",
    source: "",
    line: 0,
  });
});
test("parseCspViolation：非 CSP 消息 / 纯提示返回 null", () => {
  assert.equal(parseCspViolation("Failed to load resource: net::ERR_CONNECTION_REFUSED"), null);
  assert.equal(parseCspViolation(""), null);
  assert.equal(parseCspViolation(undefined), null);
  assert.equal(
    parseCspViolation("The Content Security Policy of this document was delivered in report-only mode."),
    null,
  );
});

test("parseCspViolation：字段一律截断（日志不被超长消息刷爆），且不含消息正文片段", () => {
  const secret = "sk-用户不应出现在日志里的内容";
  const message =
    `Refused to connect to 'https://x.example/${secret}' because it violates the following ` +
    `Content Security Policy directive: "connect-src ${secret} '.`;
  const violation = parseCspViolation(message, "x".repeat(500), 1);
  assert.ok(violation.blockedUri.length <= 200);
  assert.ok(violation.source.length <= 200);
  assert.ok(violation.directive.length <= 200);
  // 消息里除被拦 URI 之外的正文（如 policy 尾部的原文）不会被带出
  assert.ok(!violation.directive.includes(secret));
});

test("buildCsp：本机回环只认 127.0.0.1 / localhost（IPv6 字面量端口通配会被 Chromium 忽略）", () => {
  const connect = directiveOf(buildCsp(), "connect-src");
  assert.ok(connect.includes("http://127.0.0.1:*"));
  assert.ok(connect.includes("http://localhost:*"));
  assert.ok(connect.includes("ws://127.0.0.1:*"));
  assert.ok(connect.includes("ws://localhost:*"));
  assert.ok(!connect.some((source) => source.includes("[::1]")));
});

// ── d.141：插件页面从原生视图改为 <iframe> 内嵌（frame-ancestors / 桥注入 / 保留路径） ──

test("frameAncestorSource：只归一化 app/http/https 的 origin，非法输入返回 null", () => {
  assert.equal(frameAncestorSource("app://heming"), "app://heming");
  assert.equal(frameAncestorSource("app://heming/plugin/acme.page"), "app://heming");
  assert.equal(frameAncestorSource("http://127.0.0.1:5173/index.html?x=1#y"), "http://127.0.0.1:5173");
  assert.equal(frameAncestorSource("https://heming.example/app"), "https://heming.example");
  assert.equal(frameAncestorSource("file:///C:/heming/index.html"), null);
  assert.equal(frameAncestorSource("javascript:alert(1)"), null);
  assert.equal(frameAncestorSource("/plugin/acme.page"), null);
  assert.equal(frameAncestorSource(""), null);
  assert.equal(frameAncestorSource("   "), null);
  assert.equal(frameAncestorSource(undefined), null);
  assert.equal(frameAncestorSource("app:heming"), null);
});

test("buildWidgetCsp：不传 frameAncestors 时 frame-ancestors 仍是 'none'（浮窗/后台页零变化）", () => {
  assert.deepEqual(directiveOf(buildWidgetCsp({}), "frame-ancestors"), ["'none'"]);
  assert.deepEqual(directiveOf(buildWidgetCsp({ chat: true }), "frame-ancestors"), ["'none'"]);
  // 空数组 / 全是非法值 → 同样回落 'none'
  assert.deepEqual(directiveOf(buildWidgetCsp({}, { frameAncestors: [] }), "frame-ancestors"), ["'none'"]);
  assert.deepEqual(
    directiveOf(buildWidgetCsp({}, { frameAncestors: ["file:///x", "about:blank"] }), "frame-ancestors"),
    ["'none'"],
  );
});

test("buildWidgetCsp：传 frameAncestors 时是 'self' + 宿主 origin（去重、只影响这一条指令）", () => {
  const policy = buildWidgetCsp(
    { chat: true },
    { gatewayOrigin: "http://127.0.0.1:4321", frameAncestors: ["app://heming", "app://heming", "http://127.0.0.1:5173"] },
  );
  assert.deepEqual(directiveOf(policy, "frame-ancestors"), ["'self'", "app://heming", "http://127.0.0.1:5173"]);
  // 其余指令不受影响：插件页面依然不能嵌外部页面（frame-src 'none'）
  assert.deepEqual(directiveOf(policy, "frame-src"), ["'none'"]);
  assert.deepEqual(directiveOf(policy, "object-src"), ["'none'"]);
  assert.deepEqual(directiveOf(policy, "form-action"), ["'none'"]);
  assert.deepEqual(directiveOf(policy, "default-src"), ["'self'"]);
  // 网关联通仍然只给声明了 chat 的插件，且精确到端口
  assert.ok(directiveOf(policy, "connect-src").includes("http://127.0.0.1:4321"));
});

test("widgetCspHeaders：enforce 模式下把 frameAncestors 透传进 CSP 头", () => {
  const headers = widgetCspHeaders({}, { mode: "enforce", frameAncestors: ["app://heming"] });
  assert.deepEqual(Object.keys(headers), [CSP_HEADER]);
  assert.deepEqual(directiveOf(headers[CSP_HEADER], "frame-ancestors"), ["'self'", "app://heming"]);
  // 不传 → 老的 'none' 语义
  const none = widgetCspHeaders({}, { mode: "enforce" });
  assert.deepEqual(directiveOf(none[CSP_HEADER], "frame-ancestors"), ["'none'"]);
});

test("isWidgetBridgeRequest：保留路径严格相等，插件文件抢不到", () => {
  assert.equal(isWidgetBridgeRequest(WIDGET_BRIDGE_PATH), true);
  assert.equal(isWidgetBridgeRequest("/__heming_frame_bridge.js"), true);
  // 大小写 / 前后缀 / 子路径都不算（否则插件可以用同名文件冒充桥）
  assert.equal(isWidgetBridgeRequest("/__HEMING_FRAME_BRIDGE.JS"), false);
  assert.equal(isWidgetBridgeRequest("/__heming_frame_bridge.js?v=1"), false);
  assert.equal(isWidgetBridgeRequest("/__heming_frame_bridge.js.map"), false);
  assert.equal(isWidgetBridgeRequest("/files/__heming_frame_bridge.js"), false);
  assert.equal(isWidgetBridgeRequest("__heming_frame_bridge.js"), false);
  assert.equal(isWidgetBridgeRequest("/"), false);
  assert.equal(isWidgetBridgeRequest(""), false);
  assert.equal(isWidgetBridgeRequest(undefined), false);
});

test("injectWidgetBridgeScript：插到第一个 <head …> 开标签之后，不碰正文其它内容", () => {
  const html = "<!doctype html>\n<html><head lang=\"zh\"><meta charset=\"utf-8\"></head><body>页面</body></html>";
  const out = injectWidgetBridgeScript(Buffer.from(html, "utf8")).toString("utf8");
  assert.ok(out.includes(`<head lang="zh">${WIDGET_BRIDGE_TAG}<meta charset="utf-8">`));
  assert.ok(out.endsWith("<body>页面</body></html>"));
  // 只插一次
  assert.equal(out.split(WIDGET_BRIDGE_PATH).length - 1, 1);
});

test("injectWidgetBridgeScript：无 head 回落 <body>，都没有则追加到末尾", () => {
  const withBody = injectWidgetBridgeScript("<div>片段</div><body class=\"x\"><p>hi</p></body>").toString("utf8");
  assert.equal(withBody, `<div>片段</div><body class="x">${WIDGET_BRIDGE_TAG}<p>hi</p></body>`);

  const fragment = injectWidgetBridgeScript("<p>没有 head 也没有 body</p>").toString("utf8");
  assert.equal(fragment, `<p>没有 head 也没有 body</p>${WIDGET_BRIDGE_TAG}`);
});

test("injectWidgetBridgeScript：已引用过桥文件时原样返回（幂等），超 8MB 返回 null", () => {
  const already = `<html><head>${WIDGET_BRIDGE_TAG}</head><body></body></html>`;
  const result = injectWidgetBridgeScript(already);
  assert.equal(result.toString("utf8"), already);

  const huge = Buffer.alloc(WIDGET_BRIDGE_INJECT_MAX_BYTES + 1, 0x20);
  assert.equal(injectWidgetBridgeScript(huge), null);
});

test("injectWidgetBridgeScript：按字节处理非 UTF-8 页面（GBK 正文不被改写）", () => {
  // “页面”的 GBK 字节是 D2 B3 C3 E6；用 latin1 往返后必须一字节不差
  const gbk = Buffer.concat([
    Buffer.from("<html><body>", "latin1"),
    Buffer.from([0xd2, 0xb3, 0xc3, 0xe6]),
    Buffer.from("</body></html>", "latin1"),
  ]);
  const out = injectWidgetBridgeScript(gbk);
  assert.ok(out);
  const injectedAt = out.indexOf(Buffer.from(WIDGET_BRIDGE_TAG, "latin1"));
  assert.ok(injectedAt > 0);
  const withoutTag = Buffer.concat([out.subarray(0, injectedAt), out.subarray(injectedAt + WIDGET_BRIDGE_TAG.length)]);
  assert.deepEqual([...withoutTag], [...gbk]);
});