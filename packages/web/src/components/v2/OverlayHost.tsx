/**
 * 三块大浮层：脉络（知识库）、插件、和鸣会话。
 *
 * v2 没有主导航，这几处不再是「页面」，而是从团队指挥舱或桌边对话板挂载的整块浮层：
 * 内容仍是各自既有的组件（原样复用，不重写），外面套一层纸卡与统一的键盘约定——
 * 打开即聚焦、Esc 关闭、Tab 在卡内循环、关闭后焦点回到原处。
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SYSTEM_AGENT_ID } from "@heming/shared";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useChatStore } from "../../store/chat.js";
import { useUiStore } from "../../store/ui.js";
import { useVaultStore } from "../../lib/vault/store.js";
import { captureCardToKnowledge, sendKnowledgeToBoard } from "../../lib/blueprint/knowledgeBridge.js";
import { baseName, stripMdExt } from "../knowledge/model.js";
import "../../styles/v2-shell.css";

const KnowledgePage = lazy(() =>
  import("../knowledge/KnowledgePage.js").then((module) => ({ default: module.KnowledgePage })),
);
const ConversationSurface = lazy(() =>
  import("../chat/ConversationSurface.js").then((module) => ({
    default: module.ConversationSurface,
  })),
);
const FOCUSABLE =
  "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

const OVERLAY_COPY = {
  knowledge: { eyebrow: "脉络", title: "团队活记忆与工艺库" },
  conversation: { eyebrow: "会话", title: "和鸣会话" },
} as const;

export function OverlayHost() {
  const overlay = useBlueprintStore((state) => state.overlay);
  const closeOverlay = useBlueprintStore((state) => state.closeOverlay);
  const selectedNodeId = useBlueprintStore((state) => state.selectedNodeId);
  const nodes = useBlueprintStore((state) => state.nodes);
  const localOnly = useBlueprintStore((state) => state.localOnly);
  const teamName = useBlueprintStore((state) => state.teamName);
  const personalBoards = useBlueprintStore((state) => state.personalBoards);
  const activeBoardId = useBlueprintStore((state) => state.activeBoardId);
  const activeRel = useVaultStore((state) => state.activeRel);
  const activeVaultId = useVaultStore((state) => state.activeVaultId);
  const vaultDocs = useVaultStore((state) => state.docs);

  const [knowledgeWide, setKnowledgeWide] = useState(false);
  const [bridgeBusy, setBridgeBusy] = useState(false);

  const selectedNode = useMemo(
    () => (selectedNodeId ? nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [nodes, selectedNodeId],
  );
  const currentBoardName = useMemo(() => {
    if (!localOnly) return teamName || "团队看板";
    return personalBoards.find((b) => b.id === activeBoardId)?.name ?? "个人看板（默认）";
  }, [activeBoardId, localOnly, personalBoards, teamName]);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<Element | null>(null);

  /**
   * 会话浮层落在一段真实会话上：桌上还没有选中会话时，先跟内置助手开一段。
   * 失败就安静留白——浮层里还有「重试」与新建入口，不在这里报错打断。
   */
  useEffect(() => {
    if (overlay !== "conversation") return;
    if (useUiStore.getState().activeConversationId) return;
    let cancelled = false;
    void useChatStore
      .getState()
      .openAgent(SYSTEM_AGENT_ID)
      .then((id) => {
        if (!cancelled && !useUiStore.getState().activeConversationId) {
          useUiStore.getState().focusConversation(id);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [overlay]);

  useEffect(() => {
    if (overlay === null) return;
    restoreRef.current = document.activeElement;
    const frame = window.requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    });
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.cancelAnimationFrame(frame);
      document.body.style.overflow = previousOverflow;
      const restore = restoreRef.current;
      if (restore instanceof HTMLElement) restore.focus();
    };
  }, [overlay]);


  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeOverlay();
        return;
      }
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (panel === null) return;
      const nodes = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (node) => node.offsetParent !== null || node === document.activeElement,
      );
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    },
    [closeOverlay],
  );

  if (overlay === null) return null;
  const copy = OVERLAY_COPY[overlay];
  const isKnowledge = overlay === "knowledge";
  const wide = overlay === "conversation";
  const dockedKnowledge = isKnowledge && !knowledgeWide;

  const handleSendNoteToBoard = async () => {
    if (!activeRel || bridgeBusy) return;
    setBridgeBusy(true);
    try {
      const vault = useVaultStore.getState();
      const docText = vaultDocs.get(activeRel)?.text ?? (await vault.readText?.(activeRel)) ?? "";
      const title = stripMdExt(baseName(activeRel)) || activeRel;
      await sendKnowledgeToBoard({
        title,
        content: docText,
        knowledgeRel: activeRel,
        sourceLabel: "个人知识库",
      });
    } finally {
      setBridgeBusy(false);
    }
  };

  const handleCaptureSelectedCard = async () => {
    if (!selectedNode || bridgeBusy) return;
    setBridgeBusy(true);
    try {
      const res = await captureCardToKnowledge(selectedNode, currentBoardName);
      if (!res.ok && res.error) {
        useBlueprintStore.getState().pushNotice(res.error, "quiet");
      }
    } finally {
      setBridgeBusy(false);
    }
  };

  return (
    <div
      className={`v2-overlay-layer${dockedKnowledge ? " v2-overlay-layer--docked" : ""}`}
      data-testid={`${overlay}-overlay`}
    >
      {!dockedKnowledge ? (
        <div className="v2-overlay-veil" aria-hidden="true" onClick={closeOverlay} />
      ) : null}
      <div
        ref={panelRef}
        className={`${wide ? "v2-overlay-panel v2-overlay-panel--wide" : "v2-overlay-panel"}${isKnowledge ? (knowledgeWide ? " v2-overlay-panel--knowledge-wide" : " v2-overlay-panel--knowledge") : ""}`}
        role="dialog"
        aria-modal={!dockedKnowledge}
        aria-label={copy.title}
        onKeyDown={onKeyDown}
      >
        <header className="v2-overlay-head">
          <div>
            <span className="v2-eyebrow">{copy.eyebrow}</span>
            <h2 className="v2-overlay-title">{copy.title}</h2>
          </div>
          <div className="v2-overlay-head-actions">
            {isKnowledge ? (
              <button
                type="button"
                className="v2-overlay-close"
                data-testid="knowledge-width-toggle"
                onClick={() => setKnowledgeWide((prev) => !prev)}
                title={knowledgeWide ? "切回左侧联动抽屉（可直接操作右侧画桌）" : "展开宽屏三栏阅读视图"}
              >
                {knowledgeWide ? "侧栏联动" : "宽屏阅读"}
              </button>
            ) : null}
            <button
              type="button"
              className="v2-overlay-close"
              onClick={closeOverlay}
              aria-label={`收起${copy.eyebrow}`}
            >
              收起
            </button>
          </div>
        </header>

        {isKnowledge ? (
          <div className="v2-knowledge-bridge-bar" data-testid="knowledge-bridge-bar">
            <div className="v2-knowledge-bridge-meta">
              <span className="v2-knowledge-bridge-chip">联动面板 · {currentBoardName}</span>
              {dockedKnowledge ? <span>右侧画桌可直接点选与拖拽</span> : null}
            </div>
            <div className="v2-knowledge-bridge-actions">
              {activeRel ? (
                <button
                  type="button"
                  className="v2-knowledge-bridge-btn v2-knowledge-bridge-btn--primary"
                  data-testid="knowledge-send-to-board"
                  disabled={bridgeBusy}
                  onClick={() => void handleSendNoteToBoard()}
                >
                  发送到当前面板
                </button>
              ) : null}
              {selectedNode ? (
                <button
                  type="button"
                  className="v2-knowledge-bridge-btn"
                  data-testid="knowledge-capture-selected-card"
                  disabled={bridgeBusy || !activeVaultId}
                  title={activeVaultId ? `将「${selectedNode.title}」收录为知识库笔记` : "请先打开一个本地知识库"}
                  onClick={() => void handleCaptureSelectedCard()}
                >
                  收录选中卡「{selectedNode.title.slice(0, 10)}{selectedNode.title.length > 10 ? "…" : ""}」
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className={wide ? "v2-overlay-body v2-overlay-body--conversation" : "v2-overlay-body"}>
          <Suspense fallback={<p className="v2-overlay-loading">正在翻开这一页…</p>}>
            {isKnowledge ? (
              <KnowledgePage />
            ) : (
              <ConversationSurface />
            )}
          </Suspense>
        </div>
      </div>
    </div>
  );
}
