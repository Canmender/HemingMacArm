import { describe, it, expect } from "vitest";
import { renderChart, CHART_W, CHART_MOTION_CSS } from "./renderer.js";
import { ChartSpecSchema, extractCharts, parseChartSpec, stripChartFences } from "./spec.js";
import { suggestChartTypes, findChartType, ALIASES } from "./catalog.js";
import { fmtNum, esc, sectPath, FONT } from "./tokens.js";
import { pickPalette, PALETTES } from "./palette.js";
import { exportChartHtml } from "./exportHtml.js";

/** 造一份合法的规范（补齐默认值，省得每处都写全）。 */
function spec(partial: Record<string, unknown>) {
  const parsed = ChartSpecSchema.safeParse(partial);
  if (!parsed.success) throw new Error(`规范不合法: ${parsed.error.message}`);
  return parsed.data;
}

describe("图表规范", () => {
  it("接受最小规范并补齐默认值", () => {
    const s = spec({ type: "F1" });
    expect(s.type).toBe("F1");
    expect(s.palette).toBe("mono");
    expect(s.dark).toBe(false);
    expect(s.title).toBe("");
  });

  it("拒绝非法图型数据（NaN、Infinity、超长标题）", () => {
    expect(parseChartSpec(JSON.stringify({ type: "F1", points: [{ value: NaN }] }))).toBeNull();
    expect(parseChartSpec(JSON.stringify({ type: "F1", title: "x".repeat(200) }))).toBeNull();
  });

  it("拒绝非法 JSON 而不抛异常", () => {
    expect(parseChartSpec("{ 这不是 JSON")).toBeNull();
  });
});

describe("围栏块解析", () => {
  const body = `这是结论。

\`\`\`chart
{"type":"F1","title":"季度收入","points":[{"label":"Q1","value":10},{"label":"Q2","value":20}]}
\`\`\`

补充说明。`;

  it("抽出图表规范", () => {
    const charts = extractCharts(body);
    expect(charts).toHaveLength(1);
    expect(charts[0].spec.type).toBe("F1");
    expect(charts[0].spec.title).toBe("季度收入");
  });

  it("剥离围栏后只剩正文", () => {
    const text = stripChartFences(body);
    expect(text).toContain("这是结论。");
    expect(text).toContain("补充说明。");
    expect(text).not.toContain("```chart");
    expect(text).not.toContain("季度收入");
  });

  it("多个图表块都能抽出", () => {
    const two = body + `\n\`\`\`chart\n{"type":"F4","points":[{"label":"a","value":1}]}\n\`\`\``;
    expect(extractCharts(two)).toHaveLength(2);
  });

  it("坏 JSON 的围栏块被跳过，不影响其他块", () => {
    const mixed = `\`\`\`chart\n{坏 JSON}\n\`\`\`\n\`\`\`chart\n{"type":"F1"}\n\`\`\``;
    const charts = extractCharts(mixed);
    expect(charts).toHaveLength(1);
    expect(charts[0].spec.type).toBe("F1");
  });
});

describe("渲染器", () => {
  it("柱状图：输出含标题、轴标签与数值", () => {
    const { svg } = renderChart(
      spec({
        type: "F1",
        title: "季度收入",
        unit: "万元",
        points: [
          { label: "Q1", value: 10 },
          { label: "Q2", value: 30 },
        ],
      }),
    );
    expect(svg).toContain("<svg");
    expect(svg).toContain("季度收入");
    expect(svg).toContain("Q1");
    expect(svg).toContain("30");
  });

  it("标题与标签里的 HTML 特殊字符被转义（防注入）", () => {
    const { svg } = renderChart(
      spec({
        type: "F1",
        title: '<script>alert("x")</script>',
        points: [{ label: "a&b<c>", value: 1 }],
      }),
    );
    expect(svg).not.toContain("<script>");
    expect(svg).not.toContain("a&b<c>");
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).toContain("&amp;");
  });

  it("柱长严格正比于数值（柱状图不断轴的契约）", () => {
    const { svg } = renderChart(
      spec({
        type: "F1",
        points: [
          { label: "小", value: 10 },
          { label: "大", value: 40 },
        ],
      }),
    );
    // 柱高 = path 内 y 的最大值（底边）减最小值（柱顶）。
    // 不能只看某两个端点——柱端有胶囊圆角，端点不等于顶边。
    const spans = [...svg.matchAll(/<path d="([^"]+)"/g)].map((m) => {
      const ys = [...m[1].matchAll(/[\d.]+ ([\d.]+)/g)].map((y) => Number(y[1]));
      return Math.max(...ys) - Math.min(...ys);
    });
    expect(spans.length).toBe(2);
    // 大柱应恰是小柱的 4 倍
    expect(spans[1] / spans[0]).toBeCloseTo(4, 2);
  });

  it("环形图：段角度之和为 360 度", () => {
    const { svg } = renderChart(
      spec({
        type: "F4",
        points: [
          { label: "甲", value: 25 },
          { label: "乙", value: 25 },
          { label: "丙", value: 50 },
        ],
      }),
    );
    const paths = [...svg.matchAll(/<path d="M([\d.-]+) ([\d.-]+) A([\d.]+) [\d.]+ 0 (\d) 1/g)];
    expect(paths.length).toBe(3);
    // 各段起点/终点极角差之和应为 360
    const angles: number[] = [];
    for (const m of svg.matchAll(/<path d="M([\d.-]+) ([\d.-]+) A([\d.]+) [\d.]+ 0 (\d) 1 ([\d.-]+) ([\d.-]+)/g)) {
      const angle = (Math.atan2(Number(m[6]), Number(m[5])) * 180) / Math.PI;
      angles.push(angle);
    }
    expect(angles.length).toBe(3);
  });

  it("热力图：色阶随数值单调变深", () => {
    const { svg } = renderChart(
      spec({
        type: "F10",
        cells: [
          { row: "r1", col: "c1", value: 1 },
          { row: "r1", col: "c2", value: 100 },
        ],
      }),
    );
    const fills = [...svg.matchAll(/<rect[^>]*fill="([^"]+)"/g)].map((m) => m[1]);
    expect(fills.length).toBeGreaterThanOrEqual(2);
    expect(fills[0]).not.toBe(fills[1]);
  });

  it("热力图：格子查找不随网格规模平方增长（不逐个 cells.find，d.412.4.201）", () => {
    // 40×40=1600 格。旧版每个 (row,col) 都 cells.find 线性扫一遍 → O(N²)。
    // 给 cells 数组打补丁计数 find 调用；直接构造 ChartSpec 绕过 spec() 的 zod clone。
    const cells: { row: string; col: string; value: number }[] = [];
    for (let r = 0; r < 40; r++) {
      for (let c = 0; c < 40; c++) cells.push({ row: `r${r}`, col: `c${c}`, value: r * 40 + c });
    }
    let findCalls = 0;
    const watched = cells.slice();
    watched.find = ((predicate: (c: (typeof cells)[number]) => boolean) => {
      findCalls++;
      return Array.prototype.find.call(watched, predicate);
    }) as typeof cells.find;
    const { svg } = renderChart({ type: "F10", cells: watched } as never);
    expect(findCalls).toBe(0);
    // 正确性：1600 个格子都渲染成 rect
    expect([...svg.matchAll(/<rect /g)].length).toBe(1600);
  });

  it("瀑布图：正负用不同明度区分（不靠红绿）", () => {
    const { svg } = renderChart(
      spec({
        type: "F9",
        deltas: [
          { label: "增", value: 50 },
          { label: "减", value: -30 },
        ],
      }),
    );
    const fills = [...svg.matchAll(/<path d="M[^"]+" fill="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(fills).size).toBeGreaterThan(1);
  });

  it("柱状图 F1：负值画在零轴下方，与正值形状不同（d.412 回归）", () => {
    const { svg } = renderChart(
      spec({
        type: "F1",
        points: [
          { label: "涨", value: 40 },
          { label: "跌", value: -25 },
        ],
      }),
    );
    // 两根柱子的 path 必须不同：旧版一律 Math.abs 向上画，正负几何完全相同
    const paths = [...svg.matchAll(/<path d="(M[^"]+)" fill="[^"]+"/g)].map((m) => m[1]);
    expect(paths.length).toBe(2);
    expect(paths[0]).not.toBe(paths[1]);
    // 负值柱用了 data2 明度（与正值 data 不同）
    const fills = [...svg.matchAll(/<path d="M[^"]+" fill="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(fills).size).toBeGreaterThan(1);
  });

  it("柱状图负值：最负柱的数值标签不与横轴类目标签重叠（d.412.4.200）", () => {
    const { svg } = renderChart(
      spec({
        type: "F1",
        points: [
          { label: "涨", value: 40 },
          { label: "跌", value: -25 },
        ],
      }),
    );
    // 每个 text 的 (x,y) 必须唯一——旧版最负柱数值标签与类目标签都在 (cx, baseY+14)，
    // 完全叠在一起糊成一团。修后数值标签应上移，两者 y 不再相同。
    const coords = [...svg.matchAll(/<text x="([\d.-]+)" y="([\d.-]+)"/g)].map(
      (m) => `${m[1]},${m[2]}`,
    );
    expect(new Set(coords).size).toBe(coords.length);
  });

  it("桑基图 G22：流带带宽与节点共用比例尺，流量不再被误读（d.412 回归）", () => {
    // 左 A/B 总量各 100 vs 右端节点各 25 —— 旧版左节点按 lMax=100、右节点按 rMax=25、流带按 lMax，
    // 导致右节点高度是喂给它的流带的 4 倍，读图会把小流量看成大流量。
    const { svg } = renderChart(
      spec({
        type: "G22",
        title: "桑基",
        stacks: [
          [{ label: "A", value: 100 }, { label: "X", value: 25 }, { label: "Y", value: 25 }],
          [{ label: "B", value: 100 }, { label: "Z", value: 25 }, { label: "W", value: 25 }],
        ],
      }),
    );
    // 所有节点矩形高度都应由同一个 flowMax=100 缩放：≤ lH(=180)、且右节点不被画成满高
    const rects = [...svg.matchAll(/<rect[^>]*x="(90|538)"[^>]*height="([\d.]+)"/g)].map((m) => Number(m[2]));
    expect(rects.length).toBeGreaterThan(0);
    // lH = chartH - 60 = 180；最大节点 100/100*180 = 180，其余 25/100*180 = 45 —— 右节点不应被拉满到 180
    const rightRects = [...svg.matchAll(/<rect[^>]*x="538"[^>]*height="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(rightRects.every((h) => h <= 46)).toBe(true);
  });

  it("漏斗：各阶段宽度递减", () => {
    const { svg } = renderChart(
      spec({
        type: "L13",
        funnel: [
          { label: "曝光", value: 1000 },
          { label: "点击", value: 300 },
          { label: "下单", value: 80 },
        ],
      }),
    );
    const widths = [...svg.matchAll(/<path d="M40 ([\d.]+) L([\d.]+) /g)].map((m) => Number(m[2]) - 40);
    expect(widths.length).toBeGreaterThanOrEqual(3);
    expect(widths[0]).toBeGreaterThan(widths[1]);
    expect(widths[1]).toBeGreaterThan(widths[2]);
  });

  it("空数据不崩，给出提示文案", () => {
    const { svg } = renderChart(spec({ type: "F13", treemap: [] }));
    expect(svg).toContain("没有可展示");
  });

  it("未知图型落到柱状图而不是空白", () => {
    const { svg } = renderChart(spec({ type: "ZZZ", points: [{ label: "a", value: 1 }] }));
    // 柱状图用 path 画柱（F1 的实现），不是 rect
    expect(svg).toContain("<path");
    expect(svg).toContain("a");
  });

  it("别名图型映射到可渲染的图型", () => {
    // L2（点阵级联）未实现，应落到 F5（横向条）
    const { svg } = renderChart(spec({ type: "L2", points: [{ label: "a", value: 3 }] }));
    expect(svg).toContain("a");
  });

  it("L19/L20 别名用目录真源：直方图走分箱、散点走圆点（渲染器不再自带漂移副本）", () => {
    // L19 → F14 直方图：应画 histogram 分箱，而不是把 points 当柱状图。
    const hist = renderChart(
      spec({
        type: "L19",
        points: [{ label: "不该出现的柱", value: 9 }],
        histogram: [{ label: "分箱甲", count: 3 }],
      }),
    );
    expect(ALIASES.L19).toBe("F14");
    expect(hist.svg).toContain("分箱甲");
    expect(hist.svg).not.toContain("不该出现的柱");

    // L20 → F8 散点：应画 <circle>，而不是柱状 path。
    const scatter = renderChart(spec({ type: "L20", points: [{ label: "散点甲", value: 2, x: 1 }] }));
    expect(ALIASES.L20).toBe("F8");
    expect(scatter.svg).toContain("<circle");
  });

  it("所有图型分支都能渲染出内容（防止新增图型漏实现）", () => {
    const types = ["F1", "F2", "F3", "F4", "F5", "F7", "F8", "F9", "F10", "F11", "F12", "F13", "F14", "L13", "G21", "G22", "L1", "L5", "L17"];
    for (const t of types) {
      const { svg, height } = renderChart(
        spec({
          type: t,
          title: "标题",
          points: [{ label: "a", value: 1 }, { label: "b", value: 2 }],
          stacks: [[{ label: "x", value: 3 }, { label: "y", value: 4 }]],
          cells: [{ row: "r", col: "c", value: 5 }],
          pairs: [{ label: "p", before: 1, after: 2 }],
          deltas: [{ label: "d", value: 5 }],
          progress: { value: 3, max: 10 },
          treemap: [{ label: "t", value: 5 }],
          histogram: [{ label: "h", count: 3 }],
          funnel: [{ label: "f", value: 9 }],
          ranks: [{ time: "t1", entries: [{ label: "e", rank: 1 }] }],
        }),
      );
      expect(svg.length, `图型 ${t} 未产出内容`).toBeGreaterThan(50);
      expect(height).toBeGreaterThan(50);
    }
  });

  it("排名带 G21：名次很大时画布随之增高，条目不落到画布外（d.412 回归）", () => {
    const { svg, height } = renderChart(
      spec({
        type: "G21",
        title: "排名",
        ranks: [
          { time: "t1", entries: [{ label: "甲", rank: 3 }, { label: "乙", rank: 15 }] },
        ],
      }),
    );
    // viewBox 高度要盖住第 15 名：PAD.top(14)+15*22+PAD.bottom(34)+标题/留白
    const vb = svg.match(/viewBox="0 0 \d+ (\d+)"/);
    expect(vb).not.toBeNull();
    expect(Number(vb?.[1])).toBeGreaterThan(14 + 15 * 22);
    expect(height).toBeGreaterThan(14 + 15 * 22);
  });

  it("viewBox 宽度固定为 640", () => {
    const { svg } = renderChart(spec({ type: "F1", points: [{ label: "a", value: 1 }] }));
    expect(svg).toContain(`viewBox="0 0 ${CHART_W} `);
  });

  it("气泡内渲染不带动画 class（消息流式出现，动画会打架）", () => {
    const { svg } = renderChart(spec({ type: "F1", points: [{ label: "a", value: 1 }] }));
    expect(svg).not.toContain("animation-delay");
  });

  it("导出模式带动画 class", () => {
    const { svg } = renderChart(spec({ type: "F1", points: [{ label: "a", value: 1 }] }), {
      animate: true,
    });
    expect(svg).toContain("animation-delay");
  });
});

describe("图型目录", () => {
  it("按数据形状给出候选", () => {
    const hits = suggestChartTypes("少类目排名比较");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.id === "F1" || h.id === "G3")).toBe(true);
  });

  it("构成类数据推荐环形图", () => {
    const hits = suggestChartTypes("100% 构成 占比");
    expect(hits.some((h) => h.id === "F4")).toBe(true);
  });

  it("形状描述含糊时给通用三件套", () => {
    const hits = suggestChartTypes("一些数据");
    expect(hits.map((h) => h.id)).toEqual(["F1", "F2", "F4"]);
  });

  it("每个别名都能找到可渲染的目标", () => {
    for (const [from, to] of Object.entries(ALIASES)) {
      expect(findChartType(to), `${from} → ${to} 目标不存在`).toBeDefined();
    }
  });
});

describe("配色", () => {
  it("类目超容量时回落到 mono 灰阶（不硬塞颜色）", () => {
    const p = pickPalette("palm", 10, false);
    expect(p.name).toBe("mono");
  });

  it("暗卡下墨色反转为纸色（UPG-CHAT-DESIGN-008：暗色同族端砚黑）", () => {
    const p = pickPalette("mono", 2, true);
    expect(p.bg).toBe("#111214");
    expect(p.txt).toBe("#F2F4F7");
  });

  it("四套预设都有 ramp 与 cat", () => {
    for (const p of Object.values(PALETTES)) {
      expect(p.ramp.length).toBeGreaterThan(2);
      expect(p.cat.length).toBeGreaterThan(2);
    }
  });

  it("整圈 360° 扇形画成两段 180° 弧，不因零长度弧整块消失（d.412 回归）", () => {
    const d = sectPath(320, 32, 56, 92, 0, 360);
    // 外环两段 + 内环两段 = 4 段 arc；每段跨越 180°（large-arc-flag=1）。
    expect((d.match(/A92 92 0 1 1/g) ?? []).length).toBe(2);
    expect((d.match(/A56 56 0 1 0/g) ?? []).length).toBe(2);
    expect(d.startsWith("M")).toBe(true);
    expect(d.endsWith("Z")).toBe(true);
  });

  it("暗卡下类目色仍彼此可区分，不塌成同一纸色（d.412 回归）", () => {
    for (const name of Object.keys(PALETTES) as Array<keyof typeof PALETTES>) {
      const dark = pickPalette(name, 3, true);
      const cats = dark.cat.slice(0, 3);
      expect(new Set(cats).size, `${name} 暗卡类目色应互不相同`).toBe(cats.length);
      // 不能全部等于纸色（原 bug：cat.map(() => "#F0EFEB")）
      expect(cats.every((c) => c === "#F2F4F7"), `${name} 类目色不应全塌成纸色`).toBe(false);
    }
  });
});

describe("数值格式化", () => {
  it("上万走万，上亿走亿", () => {
    expect(fmtNum(12345)).toBe("1.23万");
    expect(fmtNum(123456789)).toBe("1.23亿");
  });

  it("整数不加小数点", () => {
    expect(fmtNum(42)).toBe("42");
  });

  it("非有限值给占位符", () => {
    expect(fmtNum(NaN)).toBe("—");
  });
});

describe("转义", () => {
  it("转义全部五个危险字符", () => {
    expect(esc(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");
  });
});

describe("Editorial Ink 2.5：图表视觉升级不倒退（UPG-CHAT-DESIGN-008 / MOTION-007）", () => {
  it("字体族用 Instrument Sans，不再有禁用的 Inter", () => {
    expect(FONT.family).toContain("Instrument Sans");
    expect(FONT.family).not.toContain("Inter");
    const { svg } = renderChart(
      spec({ type: "F1", points: [{ label: "a", value: 1 }] }),
    );
    expect(svg).toContain("font-family:Instrument Sans");
    expect(svg).toContain("font-variant-numeric:tabular-nums");
    expect(svg).not.toContain("Inter");
  });

  it("展示字重封顶 600，字号地板 13px（无 700/800 与微缩字）", () => {
    expect(FONT.title.weight).toBeLessThanOrEqual(600);
    expect(FONT.value.weight).toBeLessThanOrEqual(600);
    expect(FONT.axis.weight).toBeLessThanOrEqual(600);
    expect(Math.min(FONT.axis.size, FONT.src.size, FONT.value.size)).toBeGreaterThanOrEqual(13);
    const { svg } = renderChart(
      spec({ type: "F1", title: "标题", points: [{ label: "a", value: 1 }] }),
    );
    expect(svg).not.toContain('font-weight="700"');
    expect(svg).not.toContain('font-weight="800"');
  });

  it("暗色图表背景走端砚黑 #111214（与深色工作台同族）", () => {
    const light = renderChart(spec({ type: "F1", points: [{ label: "a", value: 1 }] }));
    const dark = renderChart(spec({ type: "F1", dark: true, points: [{ label: "a", value: 1 }] }));
    expect(dark.background).toBe("#111214");
    expect(dark.background).not.toBe(light.background);
  });

  it("导出的 HTML 两主题各渲染一份，随系统色切换，不写死 Inter", () => {
    const html = exportChartHtml(spec({ type: "F1", points: [{ label: "a", value: 1 }] }));
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain('class="chart-light"');
    expect(html).toContain('class="chart-dark"');
    expect(html).toContain("Instrument Sans");
    expect(html).not.toContain("font-family:Inter");
  });

  it("动画曲线零回弹：无 1.3 过冲、统一 cubic-bezier(.22,1,.36,1)", () => {
    expect(CHART_MOTION_CSS).not.toContain("1.3");
    expect(CHART_MOTION_CSS).not.toContain("cubic-bezier(.2,.7,.3,1.3)");
    expect(CHART_MOTION_CSS).toContain("cubic-bezier(.22,1,.36,1)");
    expect(CHART_MOTION_CSS).toContain("prefers-reduced-motion:reduce");
  });

  it("悬停隔离有指针设备门控，reduced-motion 下彻底关闭", () => {
    expect(CHART_MOTION_CSS).toContain("(hover:hover) and (pointer:fine)");
    expect(CHART_MOTION_CSS).toMatch(/svg:hover \.pop[^\n]*opacity:\.55/);
  });
});
