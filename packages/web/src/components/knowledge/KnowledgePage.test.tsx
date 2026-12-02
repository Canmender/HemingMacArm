import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { VaultBridge, VaultDoc, VaultEntry, VaultMeta } from "../../lib/vault/types.js";
import { createMemoryVaultBridge } from "../../lib/vault/bridge.js";
import { DEFAULT_DAILY_CONFIG, dailyNotePath } from "../../lib/vault/daily.js";
import { useUiStore } from "../../store/ui.js";
import { KnowledgePage, type KnowledgeStore } from "./KnowledgePage.js";
import type { EditorLoader } from "./EditorPane.js";
import { makeIndex, pageInfo, wikiLink } from "./testFixtures.js";

const MTIME = "2026-11-08T08:00:00.000Z";

const vault: VaultMeta = {
  id: "v1",
  name: "我的库",
  root: "D:/Notes",
  writeDirs: ["inbox"],
  addedAt: MTIME,
};

const tree: VaultEntry[] = [
  {
    rel: "notes",
    name: "notes",
    kind: "dir",
    size: 0,
    mtime: MTIME,
    children: [
      { rel: "notes/source.md", name: "source.md", kind: "md", size: 20, mtime: MTIME },
      { rel: "notes/other.md", name: "other.md", kind: "md", size: 10, mtime: MTIME },
    ],
  },
  { rel: "root.md", name: "root.md", kind: "md", size: 5, mtime: MTIME },
];

const doc: VaultDoc = {
  vaultId: "v1",
  rel: "notes/source.md",
  text: "# 来源\n\n预算与结论",
  mtime: MTIME,
  size: 20,
};

function sampleIndex() {
  return makeIndex(
    [
      pageInfo({
        rel: "notes/source.md",
        tags: ["项目"],
        headings: [{ level: 1, text: "来源", line: 1 }],
        frontmatter: { title: "来源页" },
        body: "# 来源\n\n预算与结论",
      }),
      pageInfo({ rel: "notes/other.md", body: "预算另一处提及" }),
      pageInfo({ rel: "notes/a.md", body: "链接到 [[source]]" }),
    ],
    [wikiLink({ target: "source", from: "notes/a.md", resolved: "notes/source.md" })],
  );
}

/** 假 store：只实现界面用到的那部分，状态字段真实、动作是 spy。 */
function fakeStore(over: Partial<KnowledgeStore> = {}): KnowledgeStore {
  const base: KnowledgeStore = {
    vaults: [vault],
    activeVaultId: "v1",
    tree,
    index: sampleIndex(),
    indexStatus: "ready",
    indexProgress: 1,
    openFiles: ["notes/source.md"],
    activeRel: "notes/source.md",
    mode: "split",
    docs: new Map([["notes/source.md", doc]]),
    dirty: new Set<string>(),
    error: null,
    ephemeral: false,
    loadVaults: vi.fn(async () => {}),
    pickVault: vi.fn(async () => {}),
    removeVault: vi.fn(async () => {}),
    setActiveVault: vi.fn(async () => {}),
    refreshTree: vi.fn(async () => {}),
    openFile: vi.fn(async () => {}),
    closeFile: vi.fn(),
    setActiveRel: vi.fn(),
    setMode: vi.fn(),
    editFile: vi.fn(),
    saveFile: vi.fn(async () => true),
    createFile: vi.fn(async () => true),
    createDir: vi.fn(async () => true),
    renameFile: vi.fn(async () => true),
    deleteFile: vi.fn(async () => true),
    buildIndexNow: vi.fn(async () => {}),
    reindexPaths: vi.fn(async () => {}),
    subscribeWatch: vi.fn(() => () => {}),
    backlinksOf: vi.fn((rel: string) =>
      rel === "notes/source.md"
        ? [wikiLink({ target: "source", from: "notes/a.md", line: 3, resolved: "notes/source.md" })]
        : [],
    ),
    outlinksOf: vi.fn(() => []),
    unresolvedOf: vi.fn(() => []),
    tagsOf: vi.fn(() => []),
    snapshotDocs: vi.fn(() => []),
    lineOffsetOf: vi.fn(() => 0),
    readText: vi.fn(async () => null),
    ...over,
  };
  return base;
}

/** 假编辑器：jsdom 不加载真 CodeMirror。 */
const fakeLoader: EditorLoader = vi.fn(async (_host: HTMLElement, options) => ({
  getValue: () => options.doc,
  setValue: vi.fn(),
  focus: vi.fn(),
  destroy: vi.fn(),
}));

function renderPage(over: Partial<KnowledgeStore> = {}, bridge?: VaultBridge) {
  const store = fakeStore(over);
  const view = render(<KnowledgePage store={store} editorLoader={fakeLoader} bridge={bridge} />);
  return { store, view };
}

/** REQ-019：低频动作收进「更多操作」，测试里先展开再点菜单项。 */
function openMore() {
  fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
}

describe("知识库页 · 空库与降级", () => {
  it("空库态：说明云端知识库并允许接入 Obsidian 库", () => {
    const { store } = renderPage({ vaults: [], activeVaultId: null, index: null, openFiles: [], activeRel: null, docs: new Map() });
    expect(screen.getByRole("heading", { name: "知识库" })).toBeInTheDocument();
    expect(screen.getByText("云端知识库")).toBeInTheDocument();
    expect(screen.getByText(/接入已有的 Obsidian 库/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "接入 Obsidian 库" }));
    expect(store.pickVault).toHaveBeenCalled();
  });

  it("浏览器临时模式：页面顶部显式提示数据只在当前页面", () => {
    renderPage({ ephemeral: true });
    expect(screen.getAllByText(/浏览器临时模式/).length).toBeGreaterThan(0);
  });

  it("store 错误原样显示（不自己编文案）", () => {
    renderPage({ error: "文件已被外部修改，请先对比再保存" });
    expect(screen.getByRole("alert")).toHaveTextContent("文件已被外部修改，请先对比再保存");
  });

  it("索引失败：alert 播报且可原地重试（失败≠空库）", () => {
    const { store } = renderPage({
      error: "读取目录失败：权限不足",
      indexStatus: "error",
      index: null,
    });
    expect(screen.getByRole("alert")).toHaveTextContent("读取目录失败：权限不足");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(store.buildIndexNow).toHaveBeenCalledTimes(1);
  });
});

describe("知识库页 · 三栏装配", () => {
  it("页头由 PageShell 提供：一级标题「知识库」唯一，自拼页头已删", () => {
    renderPage();
    expect(screen.getByRole("heading", { level: 1, name: "知识库" })).toBeInTheDocument();
    // 只允许一个「知识库」一级标题（文档正文里的 h1 不算页头，按名字区分）
    expect(screen.getAllByRole("heading", { level: 1, name: "知识库" })).toHaveLength(1);
    // 副标题是 PageShell 的统一排版槽，只保留「文件不会上传」这类安全边界，复述标题的已删
    expect(screen.getByText(/云端知识库；本地可接入 Obsidian 库/)).toBeInTheDocument();
  });

  it("左/中/右三栏都在，标签页显示已打开文件", async () => {
    renderPage();
    expect(screen.getByTestId("knowledge-left")).toBeInTheDocument();
    expect(screen.getByTestId("knowledge-center")).toBeInTheDocument();
    expect(screen.getByTestId("knowledge-right")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /source\.md/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("vault-editor-host")).toBeInTheDocument());
  });

  it("文件树点其它文件 → 打开", async () => {
    const { store } = renderPage();
    fireEvent.click(screen.getByRole("treeitem", { name: /other\.md/ }));
    await waitFor(() => expect(store.openFile).toHaveBeenCalledWith("notes/other.md"));
  });

  it("三态切换按钮写入 store.mode", () => {
    const { store } = renderPage();
    fireEvent.click(screen.getByRole("button", { name: "源码" }));
    expect(store.setMode).toHaveBeenCalledWith("source");
    fireEvent.click(screen.getByRole("button", { name: "阅读" }));
    expect(store.setMode).toHaveBeenCalledWith("read");
  });

  it("右栏反链来自 store，点反链来源打开来源页", () => {
    const { store } = renderPage();
    expect(screen.getByText("notes/a.md")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /打开反链来源 notes\/a\.md/ }));
    expect(store.openFile).toHaveBeenCalledWith("notes/a.md");
  });

  it("收起右栏后右栏消失，再展开回来", () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "折叠右侧面板" }));
    expect(screen.queryByTestId("knowledge-right")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开右侧面板" }));
    expect(screen.getByTestId("knowledge-right")).toBeInTheDocument();
  });

  it("REQ-019：页头低频动作进「更多操作」，点外部后收起", () => {
    renderPage();
    expect(screen.queryByRole("menuitem", { name: "标准检查" })).not.toBeInTheDocument();
    openMore();
    const menu = screen.getByRole("menu", { name: "更多操作" });
    expect(menu).toBeInTheDocument();
    for (const label of ["打开今天的日记", "标准检查", "接入 Obsidian 库"]) {
      expect(screen.getByRole("menuitem", { name: label })).toBeInTheDocument();
    }
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu", { name: "更多操作" })).not.toBeInTheDocument();
  });

  it("REQ-019：窄屏反链按需抽屉，关文件时不渲染空占位", () => {
    const { store, view } = renderPage();
    expect(screen.queryByText("反链 · 出链 · 未解析链接 · 大纲 · 属性")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开反链面板" }));
    const drawer = screen.getByTestId("knowledge-backlink-drawer");
    expect(drawer).toBeInTheDocument();
    expect(store.backlinksOf).toHaveBeenCalledWith("notes/source.md");
    fireEvent.click(screen.getAllByRole("button", { name: "关闭反链面板" })[0]);
    expect(screen.queryByTestId("knowledge-backlink-drawer")).not.toBeInTheDocument();
    view.unmount();

    // 无文件时既不渲染右栏占位，也不给抽屉入口
    renderPage({ activeRel: null, openFiles: [], docs: new Map() });
    expect(screen.queryByRole("button", { name: "打开反链面板" })).not.toBeInTheDocument();
    expect(screen.queryByText("反链 · 出链 · 未解析链接 · 大纲 · 属性")).not.toBeInTheDocument();
  });

  it("图谱视图：点「图谱」切到图谱面板", () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "图谱" }));
    expect(screen.getByText(/节点大小按全库度数/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "图谱" }));
    expect(screen.queryByText(/节点大小按全库度数/)).not.toBeInTheDocument();
  });

  it("库切换与接入 Obsidian/移除库入口", () => {
    const { store } = renderPage();
    expect(screen.getByRole("combobox", { name: "切换知识库" })).toHaveTextContent("我的库");
    openMore();
    fireEvent.click(screen.getByRole("menuitem", { name: "接入 Obsidian 库" }));
    expect(store.pickVault).toHaveBeenCalled();
    openMore();
    fireEvent.click(screen.getByRole("menuitem", { name: /移除知识库 我的库/ }));
    expect(screen.getByRole("dialog", { name: "移除知识库 我的库？" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    expect(store.removeVault).toHaveBeenCalledWith("v1");
  });
});

describe("知识库页 · 搜索与标签", () => {
  it("搜索页签：输入关键词出结果，点结果打开对应文件", async () => {
    const { store } = renderPage();
    fireEvent.click(screen.getByRole("tab", { name: "搜索" }));
    fireEvent.change(screen.getByLabelText("搜索知识库"), { target: { value: "预算" } });
    const hitButton = await screen.findByRole("button", { name: /打开 notes\/other\.md 第/ });
    fireEvent.click(hitButton);
    expect(store.openFile).toHaveBeenCalledWith("notes/other.md");
  });

  it("标签页签：点标签后切回文件列表并按标签过滤", () => {
    const { store } = renderPage();
    fireEvent.click(screen.getByRole("tab", { name: "标签" }));
    fireEvent.click(screen.getByRole("button", { name: "按标签 项目 过滤（1 篇）" }));
    // 切回文件页签后是过滤结果
    expect(screen.getByText(/标签 #项目/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "notes/source.md" })).toBeInTheDocument();
    expect(store.index).not.toBeNull();
  });
});

describe("知识库页 · 未保存拦截", () => {
  it("切文件时提示：保存并切换 → 先 saveFile 再 openFile", async () => {
    const { store } = renderPage({ dirty: new Set(["notes/source.md"]) });
    fireEvent.click(screen.getByRole("treeitem", { name: /other\.md/ }));
    expect(screen.getByRole("dialog", { name: "有未保存的修改" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存并切换" }));
    await waitFor(() => expect(store.saveFile).toHaveBeenCalledWith("notes/source.md"));
    await waitFor(() => expect(store.openFile).toHaveBeenCalledWith("notes/other.md"));
  });

  it("切文件时提示：不保存 → 直接切换", async () => {
    const { store } = renderPage({ dirty: new Set(["notes/source.md"]) });
    fireEvent.click(screen.getByRole("treeitem", { name: /other\.md/ }));
    fireEvent.click(screen.getByRole("button", { name: "不保存" }));
    await waitFor(() => expect(store.openFile).toHaveBeenCalledWith("notes/other.md"));
    expect(store.saveFile).not.toHaveBeenCalled();
  });

  it("关标签时保存的是被关闭的脏标签，不是当前活动文件（A150）", async () => {
    const { store } = renderPage({
      openFiles: ["notes/source.md", "notes/other.md"],
      activeRel: "notes/other.md",
      dirty: new Set(["notes/source.md"]),
      docs: new Map([["notes/source.md", doc]]),
    });
    fireEvent.click(screen.getByRole("button", { name: "关闭标签 source.md" }));
    fireEvent.click(screen.getByRole("button", { name: "保存并关闭" }));
    await waitFor(() => expect(store.saveFile).toHaveBeenCalledWith("notes/source.md"));
    expect(store.saveFile).not.toHaveBeenCalledWith("notes/other.md");
  });

  it("关标签时「不保存」强制关闭脏标签（A150）", async () => {
    const { store } = renderPage({ dirty: new Set(["notes/source.md"]) });
    fireEvent.click(screen.getByRole("button", { name: "关闭标签 source.md" }));
    fireEvent.click(screen.getByRole("button", { name: "不保存" }));
    await waitFor(() => expect(store.closeFile).toHaveBeenCalledWith("notes/source.md", { force: true }));
  });

  it("关标签时提示：保存失败就停住（不关闭）", async () => {
    const { store } = renderPage({
      dirty: new Set(["notes/source.md"]),
      saveFile: vi.fn(async () => false),
    });
    fireEvent.click(screen.getByRole("button", { name: "关闭标签 source.md" }));
    fireEvent.click(screen.getByRole("button", { name: "保存并关闭" }));
    await waitFor(() => expect(store.saveFile).toHaveBeenCalledWith("notes/source.md"));
    expect(store.closeFile).not.toHaveBeenCalled();
  });
});

/* ============================ d.126：安装目录 wiki + 标准检查 ============================ */

/** 造一个「memory」库的 store 覆盖项（注入的内存桥唯一库 id 就是 memory）。 */
function memoryVaultStore(over: Partial<KnowledgeStore> = {}): Partial<KnowledgeStore> {
  return {
    vaults: [{ ...vault, id: "memory", name: "和鸣知识库" }],
    activeVaultId: "memory",
    ...over,
  };
}

describe("知识库页 · 默认库根与「打开目录」", () => {
  it("页脚展示当前根路径；默认库带「默认库」标识；回落原因原样展示", () => {
    renderPage({
      vaults: [
        {
          ...vault,
          managed: true,
          rootNote: "安装目录不可写（没有写权限），默认知识库已回落到 D:/Heming/wiki。",
        },
      ],
    });
    expect(screen.getByText(/默认库：D:\/Notes/)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("安装目录不可写");
    expect(screen.getByText(/已回落到 D:\/Heming\/wiki/)).toBeInTheDocument();
  });

  it("「打开目录」把库根交给文件桥（rel 传空串 = 打开根目录）", () => {
    const reveal = vi.fn(async () => true);
    const bridge = { ...createMemoryVaultBridge(), reveal };
    renderPage({}, bridge);
    fireEvent.click(screen.getByRole("button", { name: "在资源管理器中打开知识库根目录" }));
    expect(reveal).toHaveBeenCalledWith("v1", "");
  });
});

describe("知识库页 · 卡帕西标准检查", () => {
  it("页头入口打开检查：列出缺目录/缺根文件，一键补齐只建缺失结构", async () => {
    const bridge = createMemoryVaultBridge();
    const { store } = renderPage(memoryVaultStore({ index: null }), bridge);
    openMore();
    fireEvent.click(screen.getByRole("menuitem", { name: "标准检查" }));

    expect(await screen.findByRole("dialog", { name: "标准检查" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/缺目录/)).toBeInTheDocument());
    expect(screen.getByText(/缺根文件/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "一键补齐结构" }));
    await waitFor(() => expect(screen.getByText(/已补齐/)).toBeInTheDocument());

    // 结构真的落到桥上（不是只改界面状态），且缺项已消失
    const tree = await bridge.tree("memory", { depth: 4 });
    const names = (entries: VaultEntry[]): string[] =>
      entries.flatMap((entry) => [entry.rel, ...(entry.children ? names(entry.children) : [])]);
    expect(names(tree)).toEqual(expect.arrayContaining(["raw", "wiki", "wiki/entities", "index.md", "schema.md"]));
    expect(await bridge.read("memory", "schema.md")).not.toBeNull();
    await waitFor(() => expect(screen.queryByText(/缺目录/)).not.toBeInTheDocument());
    expect(store.refreshTree).toHaveBeenCalled();
  });

  it("检查失败（例如库目录被删）如实报错，不显示空白结论", async () => {
    const bridge = {
      ...createMemoryVaultBridge(),
      tree: vi.fn(async () => {
        throw new Error("知识库目录不存在");
      }),
    };
    renderPage(memoryVaultStore(), bridge);
    openMore();
    fireEvent.click(screen.getByRole("menuitem", { name: "标准检查" }));
    await waitFor(() => expect(screen.getByText(/检查失败/)).toBeInTheDocument());
  });

  it("已有文件不会被补齐覆盖", async () => {
    const userIndex = "---\ntitle: 我自己写的\ncreated: 2025-01-01\ntags: [mine]\n---\n\n正文\n";
    const bridge = createMemoryVaultBridge({ files: { "index.md": userIndex } });
    renderPage(memoryVaultStore({ index: null }), bridge);
    openMore();
    fireEvent.click(screen.getByRole("menuitem", { name: "标准检查" }));
    await waitFor(() => expect(screen.getByText(/缺目录/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "一键补齐结构" }));
    await waitFor(() => expect(screen.getByText(/已补齐/)).toBeInTheDocument());
    expect((await bridge.read("memory", "index.md"))?.text).toBe(userIndex);
  });
});

describe("知识库页 · raw/ 只读", () => {
  const rawDoc: VaultDoc = {
    vaultId: "v1",
    rel: "raw/论文.md",
    text: "---\ntitle: 论文\ncreated: 2026-01-01\ntags: [source]\n---\n\n原始材料原文",
    mtime: MTIME,
    size: 60,
  };

  function rawPage(over: Partial<KnowledgeStore> = {}) {
    return renderPage({
      activeRel: "raw/论文.md",
      openFiles: ["raw/论文.md"],
      docs: new Map([["raw/论文.md", rawDoc]]),
      index: makeIndex([
        pageInfo({ rel: "raw/论文.md", title: "论文", body: "原始材料原文" }),
      ]),
      ...over,
    });
  }

  it("打开 raw/ 文件：说明只读原因，不给编辑（源码/分栏）入口", () => {
    rawPage();
    expect(screen.getByText(/raw\/ 放的是原始来源/)).toBeInTheDocument();
    expect(screen.getByText("只读来源")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "源码" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("vault-editor-host")).not.toBeInTheDocument();
    // 用预览渲染原文，内容仍然可读
    expect(screen.getByTestId("vault-preview-pane")).toBeInTheDocument();
  });

  it("普通笔记不受影响：仍可切三态", () => {
    renderPage();
    expect(screen.getByRole("button", { name: "源码" })).toBeInTheDocument();
  });
});


describe("知识库页 · 快速切换（Ctrl+O）", () => {
  afterEach(() => {
    useUiStore.setState({ vaultIntent: null });
  });

  it("Ctrl+O 打开浮层，输入过滤后 Enter 打开目标文件", async () => {
    const { store } = renderPage();
    fireEvent.keyDown(window, { key: "o", ctrlKey: true });
    expect(screen.getByRole("dialog", { name: "快速切换笔记" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("输入笔记名快速切换"), { target: { value: "other" } });
    fireEvent.keyDown(screen.getByLabelText("输入笔记名快速切换"), { key: "Enter" });
    await waitFor(() => expect(store.openFile).toHaveBeenCalledWith("notes/other.md"));
    expect(screen.queryByRole("dialog", { name: "快速切换笔记" })).not.toBeInTheDocument();
  });

  it("Esc 关闭浮层，不打开任何文件", () => {
    const { store } = renderPage();
    fireEvent.keyDown(window, { key: "o", ctrlKey: true });
    fireEvent.keyDown(screen.getByLabelText("输入笔记名快速切换"), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "快速切换笔记" })).not.toBeInTheDocument();
    expect(store.openFile).not.toHaveBeenCalled();
  });
});

describe("知识库页 · 命令面板意图（vaultIntent）", () => {
  afterEach(() => {
    useUiStore.setState({ vaultIntent: null });
  });

  it("intent=new 打开新建笔记弹窗", () => {
    useUiStore.getState().openVault({ kind: "new" });
    renderPage();
    expect(screen.getByRole("dialog", { name: "新建笔记" })).toBeInTheDocument();
  });

  it("intent=open 直接打开目标文件", async () => {
    useUiStore.getState().openVault({ kind: "open", rel: "notes/other.md" });
    const { store } = renderPage();
    await waitFor(() => expect(store.openFile).toHaveBeenCalledWith("notes/other.md"));
  });

  it("intent=settings 已下线，不再打开知识库设置", () => {
    useUiStore.getState().openVault({ kind: "settings" });
    renderPage();
    expect(screen.queryByRole("dialog", { name: "知识库设置" })).toBeNull();
  });

  it("intent=daily 创建今天的日记（带 date frontmatter）并打开", async () => {
    useUiStore.getState().openVault({ kind: "daily" });
    const { store } = renderPage();
    const rel = dailyNotePath(DEFAULT_DAILY_CONFIG, new Date());
    await waitFor(() => expect(store.createFile).toHaveBeenCalled());
    const [createdRel, createdText] = vi.mocked(store.createFile).mock.calls[0];
    expect(createdRel).toBe(rel);
    expect(String(createdText)).toContain("date:");
    await waitFor(() => expect(store.openFile).toHaveBeenCalledWith(rel));
  });

  it("intent=canvas 新建 .canvas 并写入空画布 JSON", async () => {
    useUiStore.getState().openVault({ kind: "canvas" });
    const { store } = renderPage();
    await waitFor(() => expect(store.createFile).toHaveBeenCalled());
    const [rel, text] = vi.mocked(store.createFile).mock.calls[0];
    expect(rel).toBe("未命名画布.canvas");
    expect(String(text)).toContain('"nodes"');
    await waitFor(() => expect(store.openFile).toHaveBeenCalledWith("未命名画布.canvas"));
  });
});

describe("知识库页 · 模板 / 新建 / 文件夹 / 懒加载 / 画布", () => {
  const treeWithTemplates: VaultEntry[] = [
    ...tree,
    {
      rel: "templates",
      name: "templates",
      kind: "dir",
      size: 0,
      mtime: MTIME,
      children: [
        { rel: "templates/会议.md", name: "会议.md", kind: "md", size: 10, mtime: MTIME },
      ],
    },
  ];

  it("新建笔记可选模板，模板变量由引擎填好", async () => {
    const readText = vi.fn(async (rel: string) =>
      rel === "templates/会议.md" ? "---\ntitle: {{title}}\ndate: {{date}}\n---\n" : null,
    );
    const { store } = renderPage({ tree: treeWithTemplates, readText });
    fireEvent.click(screen.getByRole("button", { name: "新建笔记" }));
    fireEvent.change(screen.getByLabelText("笔记名"), { target: { value: "周会" } });
    fireEvent.click(screen.getByRole("combobox", { name: "模板" }));
    fireEvent.click(screen.getByRole("option", { name: "会议" }));
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    await waitFor(() => expect(store.createFile).toHaveBeenCalled());
    const [rel, text] = vi.mocked(store.createFile).mock.calls[0];
    expect(rel).toBe("notes/周会.md");
    expect(String(text)).toContain("title: 周会");
    expect(String(text)).not.toContain("{{date}}");
  });

  it("文件树新建文件夹走 store.createDir（成功后 store 自己合并树）", async () => {
    const { store } = renderPage();
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /root\.md/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "新建文件夹" }));
    fireEvent.change(screen.getByLabelText("文件夹名"), { target: { value: "资料" } });
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    await waitFor(() => expect(store.createDir).toHaveBeenCalledWith("资料"));
  });

  it("打开深层文件时自动展开祖先目录，并按需 loadTreeDir（不整树刷新）", () => {
    const loadTreeDir = vi.fn(async () => {});
    const { store } = renderPage({ loadTreeDir });
    expect(loadTreeDir).toHaveBeenCalledWith("notes");
    expect(store.refreshTree).not.toHaveBeenCalled();
  });

  it("打开 .canvas 文件时用 CanvasPane 替代编辑器", async () => {
    const canvasDoc: VaultDoc = {
      vaultId: "v1",
      rel: "board.canvas",
      text: JSON.stringify({ nodes: [], edges: [] }, null, 2),
      mtime: MTIME,
      size: 10,
    };
    renderPage({
      activeRel: "board.canvas",
      openFiles: ["board.canvas"],
      docs: new Map([["board.canvas", canvasDoc]]),
      mode: "split",
    });
    expect(await screen.findByTestId("canvas-pane")).toBeInTheDocument();
    expect(screen.queryByTestId("vault-editor-host")).not.toBeInTheDocument();
  });
});
