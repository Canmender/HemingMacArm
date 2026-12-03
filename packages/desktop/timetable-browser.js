"use strict";
/**
 * 教务系统内置浏览器桥（用于学生登录高校教务系统后一键采集课表 DOM）：
 *
 * - 独立会话分区 `persist:timetable`，保留校园统一身份认证（CAS/OAuth）与 Cookie；
 * - 外层 BrowserWindow 仅显示顶部 64px 工具栏（`timetable-toolbar.html`），下方的教务网页
 *   挂在子 WebContentsView（`sandbox: true, contextIsolation: true, nodeIntegration: false`）；
 *   因此无论第三方教务系统使用何种 CSP、frameset 或多层 `<iframe>`，识别按钮始终可见可用；
 * - 点击「识别当前页面课表」时遍历 `mainFrame.framesInSubtree` 采集所有表格矩阵与正文，
 *   通过 `timetable:extracted` 推回主窗口解析并展开学期周次。
 */

const path = require("node:path");

const TOOLBAR_HEIGHT = 64;

const TIMETABLE_MAIN_CHANNELS = [
  "timetable:open-browser",
  "timetable:capture",
  "timetable:close-browser",
];

const TIMETABLE_BAR_CHANNELS = [
  "timetable-bar:ready",
  "timetable-bar:navigate",
  "timetable-bar:back",
  "timetable-bar:forward",
  "timetable-bar:reload",
  "timetable-bar:capture",
];

/**
 * 校验并规范化教务系统网址，仅放行 http:// 或 https:// 协议。
 */
function normalizeTimetableUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    throw new Error("请输入教务系统网址");
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d)/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("教务系统网址格式无效");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不支持的协议：${parsed.protocol}，仅支持 http / https`);
  }
  return parsed.toString();
}

/**
 * 注入到教务页面（及其子 iframe）的只读 DOM 采集函数源码。
 * 保留表格行列的 colSpan / rowSpan 几何结构，便于准确还原星期×节次格子课表。
 */
const PASSIVE_HOOK_SCRIPT = `(() => {
  try {
    if (window.__hemingNetHooked) return true;
    window.__hemingNetHooked = true;
    window.__hemingNetPayloads = [];
    const pushPayload = (url, text) => {
      try {
        if (!text || text.length < 16 || text.length > 520000) return;
        if (!/(kbList|sjkList|courseName|kcmc|TaskActivity|xqjmc|startNode)/i.test(text)) return;
        window.__hemingNetPayloads.push({ url: String(url || ""), text: String(text) });
        if (window.__hemingNetPayloads.length > 12) window.__hemingNetPayloads.shift();
      } catch {}
    };
    if (typeof window.fetch === "function") {
      const origFetch = window.fetch;
      window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
          const reqUrl = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
          if (/kbcx|jsxsd|eams|kb|course|timetable|schedule/i.test(reqUrl)) {
            res.clone().text().then((t) => pushPayload(reqUrl, t)).catch(() => {});
          }
        } catch {}
        return res;
      };
    }
    if (window.XMLHttpRequest && XMLHttpRequest.prototype) {
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__hemingUrl = String(url || "");
        return origOpen.call(this, method, url, ...rest);
      };
      XMLHttpRequest.prototype.send = function (...args) {
        this.addEventListener("load", function () {
          try {
            const u = this.__hemingUrl || "";
            if (/kbcx|jsxsd|eams|kb|course|timetable|schedule/i.test(u) && (!this.responseType || this.responseType === "text" || this.responseType === "json")) {
              const txt = this.responseType === "json" ? JSON.stringify(this.response) : String(this.responseText || "");
              pushPayload(u, txt);
            }
          } catch {}
        });
        return origSend.apply(this, args);
      };
    }
    return true;
  } catch {
    return false;
  }
})();`;

const COLLECT_FRAME_SCRIPT = `(async () => {
  const stageErrors = [];
  let apiPayloads = [];
  const zhengfangCells = [];
  const tables = [];
  const geoHeaders = [];
  const geoRows = [];
  const geoCards = [];
  const scriptHints = [];
  let bodyText = "";

  try {
    const cleanText = (v) => String(v || "").replace(/\\u00a0/g, " ").replace(/[ \\t]+/g, " ").trim();
    const decoder = document.createElement("textarea");
    const decodeHtml = (html) => {
      decoder.innerHTML = html;
      return decoder.value;
    };
    const closestTable = (node) => {
      let cur = node && node.parentNode;
      while (cur) {
        if (cur.nodeType === 1 && String(cur.tagName || "").toUpperCase() === "TABLE") return cur;
        cur = cur.parentNode;
      }
      return null;
    };

    const roots = [document];
    const seenShadow = new Set();
    const walkShadow = (root) => {
      try {
        const all = root.querySelectorAll("*");
        for (let i = 0; i < all.length && i < 6000; i += 1) {
          const sr = all[i] && all[i].shadowRoot;
          if (sr && !seenShadow.has(sr)) {
            seenShadow.add(sr);
            roots.push(sr);
            walkShadow(sr);
          }
        }
      } catch {}
    };
    walkShadow(document);

    const queryAllDeep = (selector) => {
      const out = [];
      for (const r of roots) {
        try {
          if (r && typeof r.querySelectorAll === "function") {
            out.push(...Array.from(r.querySelectorAll(selector)));
          }
        } catch {}
      }
      return out;
    };

    const readVal = (sel) => {
      const el = queryAllDeep(sel)[0];
      if (!el) return "";
      if (el.value !== undefined && String(el.value).trim()) return String(el.value).trim();
      if (el.tagName === "SELECT" && el.options && el.options.length > 0) {
        const selOpt = Array.from(el.options).find((o) => o.selected && o.value) || Array.from(el.options).find((o) => o.value);
        return selOpt ? String(selOpt.value).trim() : "";
      }
      return "";
    };

    // 0. 主动同源直采（正方 V9 xskbcx_cxXsgrkb.html?gnmkdm=N253508 等）+ 被动 XHR 捕获汇总
    try {
      apiPayloads = Array.isArray(window.__hemingNetPayloads) ? [...window.__hemingNetPayloads] : [];
      const href = String(location.href || "");
      const hasZhengfangMarkers = /xskbcx|N253508|kbgrid_table/i.test(href) || Boolean(document.querySelector("#kbgrid_table_0, #xnm, #xqm"));
      if (hasZhengfangMarkers && typeof window.fetch === "function") {
        let xnm = readVal('#xnm, select[name="xnm"], input[name="xnm"]');
        let xqm = readVal('#xqm, select[name="xqm"], input[name="xqm"]');
        if (!xnm) {
          const now = new Date();
          xnm = String(now.getMonth() >= 7 ? now.getFullYear() : now.getFullYear() - 1);
        }
        if (!xqm) {
          const m = new Date().getMonth();
          xqm = m >= 7 || m === 0 ? "3" : "12";
        }
        const pathMatch = location.pathname.match(/^(.*?)\\/kbcx\\//i);
        const prefix = pathMatch ? pathMatch[1] : "";
        const gnmkdm = new URLSearchParams(location.search || "").get("gnmkdm") || "N253508";
        const endpoints = [
          location.origin + prefix + "/kbcx/xskbcx_cxXsgrkb.html?gnmkdm=" + encodeURIComponent(gnmkdm),
          location.origin + prefix + "/kbcx/xskbcx_cxXsgrkb.html?gnmkdm=" + encodeURIComponent(gnmkdm) + "&doType=app",
        ];
        for (const ep of endpoints) {
          try {
            const resp = await window.fetch(ep, {
              method: "POST",
              credentials: "include",
              headers: {
                "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                "X-Requested-With": "XMLHttpRequest",
              },
              body: new URLSearchParams({ xnm, xqm, kzlx: "ck", xsdm: "" }).toString(),
            });
            if (resp && resp.ok) {
              const txt = await resp.text();
              if (txt && /"kbList"|"sjkList"/i.test(txt)) {
                apiPayloads.push({ url: ep, text: txt.slice(0, 520000) });
                break;
              }
            }
          } catch (e) {
            stageErrors.push("api:" + String(e && e.message || e));
          }
        }
      }
    } catch (e) {
      stageErrors.push("api-stage:" + String(e && e.message || e));
    }

    const normalizeCellLines = (el) => {
      const rawHtml = el && typeof el.innerHTML === "string" ? el.innerHTML : "";
      const withHints = rawHtml
        .replace(/<br\\s*\\/?>/gi, "\\n")
        .replace(/<hr\\b[^>]*>/gi, "\\n---COURSE_SPLIT---\\n")
        .replace(/<div[^>]*class=["'][^"']*(?:timetable_con|kbcontent1?|course[-_]?item|item[-_]?box|schedule[-_]?item)[^"']*["'][^>]*>/gi, "\\n---COURSE_SPLIT---\\n")
        .replace(/<(?:span|font|p|i)\\b[^>]*title=["']([^"']*(?:教师|老师|地点|教室|校区|周次|周数|节次|节\\/周)[^"']*)["'][^>]*>/gi, (_, t) => "\\n" + t.trim() + "：")
        .replace(/<(?:span|i)\\b[^>]*class=["'][^"']*(?:glyphicon-user|icon-teacher)[^"']*["'][^>]*>\\s*<\\/(?:span|i)>/gi, "\\n教师：")
        .replace(/<(?:span|i)\\b[^>]*class=["'][^"']*(?:glyphicon-map-marker|icon-room|icon-location|icon-campus)[^"']*["'][^>]*>\\s*<\\/(?:span|i)>/gi, "\\n地点：")
        .replace(/<(?:span|i)\\b[^>]*class=["'][^"']*(?:glyphicon-time|glyphicon-calendar)[^"']*["'][^>]*>\\s*<\\/(?:span|i)>/gi, "\\n节/周：")
        .replace(/<\\/div>|<\\/p>|<\\/li>/gi, "\\n")
        .replace(/<(?:span|font)\\b[^>]*>/gi, " ")
        .replace(/<[^>]+>/g, " ");
      const decoded = decodeHtml(withHints)
        .replace(/(?:教师|老师|地点|教室|校区|节\\/周|周次)[:：]\\s*(?:教师|老师|地点|教室|校区|节\\/周|周次)[:：]/g, (m) => m.split(/[:：]/)[0] + "：");
      return decoded
        .split(/\\r?\\n/)
        .map((line) => cleanText(line))
        .filter(Boolean);
    };

    // 1. 专属提取正方 td[id="x-y"] + .timetable_con 格子坐标（即使隐藏或无表头也能直取）
    try {
      const tdNodes = queryAllDeep("td[id], td.td_wrap");
      for (const td of tdNodes) {
        if (!td || td.nodeType !== 1) continue;
        const tdId = String(td.id || "").trim();
        const cards = typeof td.querySelectorAll === "function"
          ? Array.from(td.querySelectorAll(".timetable_con, .kbcontent, .kbcontent1"))
          : [];
        if (!/^\\d{1,2}-\\d{1,2}$/.test(tdId) && cards.length === 0) continue;
        const targets = cards.length > 0 ? cards : [td];
        for (const card of targets) {
          const lines = normalizeCellLines(card);
          if (lines.length === 0) continue;
          zhengfangCells.push({
            tdId,
            rowSpan: Math.max(1, Number(td.rowSpan || 1)),
            colSpan: Math.max(1, Number(td.colSpan || 1)),
            lines,
          });
        }
      }
    } catch (e) {
      stageErrors.push("zfcell:" + String(e && e.message || e));
    }

    // 2. 优先级排序所有 <table>，防止外层布局表占满配额
    try {
      const scoreTable = (t) => {
        const idCls = (t.id || "") + " " + (typeof t.className === "string" ? t.className : "");
        let score = 0;
        if (/kbgrid|kbtable|timetable|manualArrange|ylkb|table1|table2/i.test(idCls)) score += 100;
        const txt = String(t.textContent || "");
        if (/星期一|周一|Mon/.test(txt)) score += 50;
        if (/第\\s*\\d+\\s*[-~]\\s*\\d+\\s*周|\\(\\d+-\\d+节\\)/.test(txt)) score += 30;
        return score;
      };
      const allTables = queryAllDeep("table")
        .filter((t) => t && t.nodeType === 1 && typeof t.querySelectorAll === "function")
        .sort((a, b) => scoreTable(b) - scoreTable(a))
        .slice(0, 120);
      for (const table of allTables) {
        const rawTrs = Array.from(table.querySelectorAll("tr"));
        const trs = rawTrs.filter((tr) => {
          if (!tr || tr.nodeType !== 1) return false;
          const pTbl = closestTable(tr);
          return !pTbl || pTbl === table;
        }).slice(0, 120);
        if (trs.length === 0) continue;
        const grid = [];
        for (let r = 0; r < trs.length; r += 1) {
          if (!grid[r]) grid[r] = [];
          let c = 0;
          const cells = Array.from(trs[r].children || []).filter((el) => el && el.nodeType === 1 && (el.tagName === "TD" || el.tagName === "TH"));
          for (const cell of cells) {
            while (grid[r][c] !== undefined) c += 1;
            const rs = Math.max(1, Math.min(20, Number(cell.rowSpan || 1)));
            const cs = Math.max(1, Math.min(14, Number(cell.colSpan || 1)));
            const lines = normalizeCellLines(cell);
            const text = lines.join("\\n");
            for (let dr = 0; dr < rs; dr += 1) {
              if (!grid[r + dr]) grid[r + dr] = [];
              for (let dc = 0; dc < cs; dc += 1) {
                grid[r + dr][c + dc] = {
                  text,
                  isOrigin: dr === 0 && dc === 0,
                  rowSpan: rs,
                  colSpan: cs,
                };
              }
            }
            c += cs;
          }
        }
        const maxCols = grid.reduce((m, row) => Math.max(m, row ? row.length : 0), 0);
        if (maxCols >= 2) {
          tables.push({
            id: table.id || "",
            className: typeof table.className === "string" ? table.className : "",
            rows: grid.map((row) => Array.from({ length: maxCols }, (_, idx) => row[idx] || { text: "", isOrigin: true, rowSpan: 1, colSpan: 1 })),
          });
        }
      }
    } catch (e) {
      stageErrors.push("tables:" + String(e && e.message || e));
    }

    // 3. 非 <table> 现代排版坐标参考与卡片
    try {
      const weekdayHeadRe = /^(?:星期[一二三四五六日天]|周[一二三四五六日天]|Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)$/i;
      const secHeadRe = /^(?:第?\\s*[一二三四五六\\d]{1,2}\\s*(?:[-~至到]\\s*\\d{1,2}\\s*)?(?:大?节|小?节)|\\d{1,2}\\s*[-~至到]\\s*\\d{1,2}|\\d{1,2}[:：]\\d{2}(?:\\s*[-~]\\s*\\d{1,2}[:：]\\d{2})?)$/;
      const candidates = queryAllDeep("div,li,th,span,p,article,section").slice(0, 3500);
      for (const el of candidates) {
        if (!el || el.nodeType !== 1 || typeof el.getBoundingClientRect !== "function") continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 18 || rect.height < 14) continue;
        const directText = cleanText(el.textContent || "");
        if (!directText || directText.length > 360) continue;
        const childCount = el.children ? el.children.length : 0;
        if (childCount <= 2 && weekdayHeadRe.test(directText) && geoHeaders.length < 28) {
          geoHeaders.push({ text: directText, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
        } else if (childCount <= 2 && secHeadRe.test(directText) && geoRows.length < 40) {
          geoRows.push({ text: directText, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
        } else if (!closestTable(el) && (/(?:第?\\s*\\d{1,2}\\s*[-~至到,，]\\s*\\d{1,2}\\s*周|\\(\\s*\\d{1,2}-\\d{1,2}节\\)|周[一二三四五六日天].*\\d{1,2}[-~]\\d{1,2}节)/.test(directText)) && geoCards.length < 180) {
          const innerCards = typeof el.querySelectorAll === "function" ? el.querySelectorAll("div,li,article").length : 0;
          if (innerCards <= 10) {
            const lines = normalizeCellLines(el);
            if (lines.length >= 1) {
              geoCards.push({
                text: lines.join("\\n"),
                left: rect.left,
                right: rect.right,
                top: rect.top,
                bottom: rect.bottom,
              });
            }
          }
        }
      }
    } catch (e) {
      stageErrors.push("geo:" + String(e && e.message || e));
    }

    // 4. 内联脚本数据
    try {
      let scriptChars = 0;
      for (const sc of queryAllDeep("script")) {
        if (!sc || sc.src) continue;
        const body = String(sc.textContent || "");
        if (!body || body.length < 24) continue;
        if (/TaskActivity|marshalTable|kbList|xqjmc|kcmc|jcor|courseName|startNode/.test(body)) {
          const slice = body.slice(0, 60000);
          if (scriptChars + slice.length <= 160000) {
            scriptHints.push(slice);
            scriptChars += slice.length;
          }
        }
      }
    } catch (e) {
      stageErrors.push("script:" + String(e && e.message || e));
    }

    try {
      bodyText = document.body ? String(document.body.innerText || document.body.textContent || "").slice(0, 60000) : "";
    } catch {}
  } catch (err) {
    stageErrors.push(String(err && err.message || err));
  }

  return {
    url: location.href,
    title: document.title || "",
    apiPayloads,
    zhengfangCells,
    tables,
    geoHeaders,
    geoRows,
    geoCards,
    scriptHints,
    text: bodyText,
    ...(stageErrors.length > 0 ? { error: stageErrors.join("; ") } : {}),
  };
})()`;

/**
 * 扫描主 frame 及其所有同源/跨域子 iframe，汇总结构化表格与文本。
 */
async function collectTimetableFrames(webContents) {
  if (!webContents || webContents.isDestroyed()) {
    throw new Error("教务浏览器页面未就绪");
  }
  const mainFrame = webContents.mainFrame;
  const frames = Array.isArray(mainFrame?.framesInSubtree) && mainFrame.framesInSubtree.length > 0
    ? mainFrame.framesInSubtree
    : mainFrame
      ? [mainFrame]
      : [];

  const settled = await Promise.allSettled(
    frames.map((frame) => frame.executeJavaScript(COLLECT_FRAME_SCRIPT, true)),
  );
  const collected = [];
  for (const item of settled) {
    if (item.status === "fulfilled" && item.value && typeof item.value === "object") {
      collected.push(item.value);
    }
  }
  return {
    url: typeof webContents.getURL === "function" ? webContents.getURL() : "",
    title: typeof webContents.getTitle === "function" ? webContents.getTitle() : "",
    capturedAt: Date.now(),
    frames: collected,
  };
}

function registerTimetableBrowserIpc({
  ipcMain,
  secureIpc,
  guardIpc,
  BrowserWindow,
  WebContentsView,
  getMainWindow,
}) {
  let browserWin = null;
  let pageView = null;
  let currentSchoolName = "自定义教务系统";
  let currentUrl = "";
  let lastError = "";
  let isLoading = false;

  const isToolbarSender = (event) => {
    if (!browserWin || browserWin.isDestroyed()) return false;
    return BrowserWindow.fromWebContents(event.sender) === browserWin;
  };

  const syncBounds = () => {
    if (!browserWin || browserWin.isDestroyed() || !pageView) return;
    const [w, h] = browserWin.getContentSize();
    pageView.setBounds({
      x: 0,
      y: TOOLBAR_HEIGHT,
      width: Math.max(0, w),
      height: Math.max(0, h - TOOLBAR_HEIGHT),
    });
  };

  const pushToolbarState = () => {
    if (!browserWin || browserWin.isDestroyed()) return;
    const wc = pageView?.webContents;
    const url = wc && !wc.isDestroyed() ? wc.getURL() || currentUrl : currentUrl;
    const title = wc && !wc.isDestroyed() ? wc.getTitle() : "";
    const canGoBack = wc && !wc.isDestroyed() ? wc.navigationHistory?.canGoBack?.() ?? false : false;
    const canGoForward = wc && !wc.isDestroyed() ? wc.navigationHistory?.canGoForward?.() ?? false : false;
    browserWin.webContents.send("timetable-bar:state", {
      schoolName: currentSchoolName,
      url,
      title,
      loading: isLoading,
      canGoBack,
      canGoForward,
      error: lastError,
    });
  };

  const captureFromBrowser = async ({ focusMain = false } = {}) => {
    if (!pageView || pageView.webContents.isDestroyed()) {
      throw new Error("请先打开学校教务系统窗口并进入课表页面");
    }
    const payload = await collectTimetableFrames(pageView.webContents);
    const mainWin = getMainWindow();
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send("timetable:extracted", {
        ...payload,
        schoolName: currentSchoolName,
      });
      if (focusMain) {
        if (mainWin.isMinimized()) mainWin.restore();
        mainWin.focus();
      }
    }
    return payload;
  };

  const barIpc = guardIpc(ipcMain, {
    isTrusted: isToolbarSender,
    channels: TIMETABLE_BAR_CHANNELS,
  });

  barIpc.handle("timetable-bar:ready", () => {
    pushToolbarState();
    return true;
  });

  barIpc.handle("timetable-bar:navigate", (_event, rawUrl) => {
    const normalized = normalizeTimetableUrl(rawUrl);
    currentUrl = normalized;
    lastError = "";
    if (pageView && !pageView.webContents.isDestroyed()) {
      void pageView.webContents.loadURL(normalized);
    }
    pushToolbarState();
    return normalized;
  });

  barIpc.handle("timetable-bar:back", () => {
    const wc = pageView?.webContents;
    if (wc && !wc.isDestroyed() && wc.navigationHistory?.canGoBack?.()) {
      wc.navigationHistory.goBack();
    }
    return true;
  });

  barIpc.handle("timetable-bar:forward", () => {
    const wc = pageView?.webContents;
    if (wc && !wc.isDestroyed() && wc.navigationHistory?.canGoForward?.()) {
      wc.navigationHistory.goForward();
    }
    return true;
  });

  barIpc.handle("timetable-bar:reload", () => {
    const wc = pageView?.webContents;
    if (wc && !wc.isDestroyed()) {
      lastError = "";
      wc.reload();
    }
    return true;
  });

  barIpc.handle("timetable-bar:capture", async () => {
    const payload = await captureFromBrowser({ focusMain: true });
    return {
      ok: true,
      url: payload.url,
      frameCount: payload.frames.length,
      tableCount: payload.frames.reduce((sum, f) => sum + (Array.isArray(f.tables) ? f.tables.length : 0), 0),
    };
  });

  const ensureBrowserWindow = (targetUrl, schoolName) => {
    const normalized = normalizeTimetableUrl(targetUrl);
    currentSchoolName = String(schoolName || "").trim() || "教务系统";
    currentUrl = normalized;
    lastError = "";

    if (browserWin && !browserWin.isDestroyed()) {
      if (browserWin.isMinimized()) browserWin.restore();
      browserWin.show();
      browserWin.focus();
      if (pageView && !pageView.webContents.isDestroyed()) {
        void pageView.webContents.loadURL(normalized);
      }
      pushToolbarState();
      return;
    }

    browserWin = new BrowserWindow({
      width: 1180,
      height: 780,
      minWidth: 880,
      minHeight: 600,
      title: `和鸣 · ${currentSchoolName}`,
      backgroundColor: "#141518",
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, "timetable-bar-preload.js"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });

    pageView = new WebContentsView({
      webPreferences: {
        partition: "persist:timetable",
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });

    browserWin.contentView.addChildView(pageView);
    syncBounds();

    browserWin.on("resize", syncBounds);
    browserWin.on("closed", () => {
      pageView = null;
      browserWin = null;
      isLoading = false;
      lastError = "";
    });

    const wc = pageView.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      try {
        const nextUrl = normalizeTimetableUrl(url);
        void wc.loadURL(nextUrl);
      } catch {
        /* 忽略非法新窗口 URL */
      }
      return { action: "deny" };
    });

    wc.on("did-frame-finish-load", (_event, isMainFrame, frameProcessId, frameRoutingId) => {
      try {
        const mainFrame = wc.mainFrame;
        const frames = Array.isArray(mainFrame?.framesInSubtree) && mainFrame.framesInSubtree.length > 0
          ? mainFrame.framesInSubtree
          : mainFrame
            ? [mainFrame]
            : [];
        for (const f of frames) {
          if (typeof f.executeJavaScript === "function") {
            void f.executeJavaScript(PASSIVE_HOOK_SCRIPT, true).catch(() => {});
          }
        }
      } catch {}
    });
    wc.on("did-start-loading", () => {
      isLoading = true;
      lastError = "";
      pushToolbarState();
    });
    wc.on("did-stop-loading", () => {
      isLoading = false;
      pushToolbarState();
    });
    wc.on("did-navigate", (_event, url) => {
      currentUrl = url;
      pushToolbarState();
    });
    wc.on("did-navigate-in-page", (_event, url) => {
      currentUrl = url;
      pushToolbarState();
    });
    wc.on("page-title-updated", () => pushToolbarState());
    wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      isLoading = false;
      lastError = `页面加载失败 (${errorCode})：${errorDescription || validatedURL}`;
      pushToolbarState();
    });

    void browserWin.loadFile(path.join(__dirname, "timetable-toolbar.html"));
    void wc.loadURL(normalized);
  };

  secureIpc.handle("timetable:open-browser", (_event, payload) => {
    const safe = payload && typeof payload === "object" ? payload : {};
    ensureBrowserWindow(safe.url, safe.schoolName);
    return { ok: true };
  });

  secureIpc.handle("timetable:capture", async () => {
    const payload = await captureFromBrowser({ focusMain: false });
    return { ok: true, ...payload };
  });

  secureIpc.handle("timetable:close-browser", () => {
    if (browserWin && !browserWin.isDestroyed()) {
      browserWin.close();
    }
    return { ok: true };
  });

  return {
    close: () => {
      if (browserWin && !browserWin.isDestroyed()) browserWin.close();
    },
  };
}

module.exports = {
  COLLECT_FRAME_SCRIPT,
  TIMETABLE_BAR_CHANNELS,
  TIMETABLE_MAIN_CHANNELS,
  TOOLBAR_HEIGHT,
  collectTimetableFrames,
  normalizeTimetableUrl,
  registerTimetableBrowserIpc,
};
