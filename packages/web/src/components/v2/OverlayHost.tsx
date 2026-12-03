/**
 * 大浮层宿主：左侧云端知识库抽屉（与右侧任务抽屉严格对称）+ 居中会话浮层。
 *
 * 统一的键盘约定：打开即聚焦、Esc 关闭、Tab 在卡内循环、关闭后焦点回到原处。
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SYSTEM_AGENT_ID } from "@heming/shared";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useChatStore } from "../../store/chat.js";
import { useUiStore } from "../../store/ui.js";
import { useTeamKnowledgeStore } from "../../lib/team/teamKnowledgeStore.js";
import { captureCardToCloudKnowledge } from "../../lib/blueprint/knowledgeBridge.js";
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

export function OverlayHost() {
  const overlay = useBlueprintStore((state) => state.overlay);
  const closeOverlay = useBlueprintStore((state) => state.closeOverlay);
  const selectedNodeId = useBlueprintStore((state) => state.selectedNodeId);
  const nodes = useBlueprintStore((state) => state.nodes);
  const localOnly = useBlueprintStore((state) => state.localOnly);
  const teamName = useBlueprintStore((state) => state.teamName);
  const personalBoards = useBlueprintStore((state) => state.personalBoards);
  const activeBoardId = useBlueprintStore((state) => state.activeBoardId);
  const docCount = useTeamKnowledgeStore((state) => state.docs.length);

  const [knowledgeWide, setKnowledgeWide] = useState(false);
  const [bridgeBusy, setBridgeBusy] = useState(false);
  const [composeNonce, setComposeNonce] = useState(0);
  const [activeKbTeam, setActiveKbTeam] = useState<{ id: string; name: string } | null>(null);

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
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (node) => node.offsetParent !== null || node === document.activeElement,
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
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
  const isKnowledge = overlay === "knowledge";
  const wide = overlay === "conversation";
  const dockedKnowledge = isKnowledge && !knowledgeWide;
  const headerTitle = isKnowledge
    ? activeKbTeam
      ? `${activeKbTeam.name} · 知识库`
      : "云端知识库"
    : "和鸣会话";

  const handleCaptureSelectedCard = async () => {
    if (!selectedNode || !activeKbTeam || bridgeBusy) return;
    setBridgeBusy(true);
    try {
      const res = await captureCardToCloudKnowledge(activeKbTeam.id, selectedNode, currentBoardName);
      if (!res.ok && res.error) {
        useBlueprintStore.getState().pushNotice(res.error, "quiet");
      }
    } finally {
      setBridgeBusy(false);
    }
  };

  return (
    <div
      className={`v2-overlay-layer${dockedKnowledge ? " v2-overlay-layer--docked" : ""}${isKnowledge && knowledgeWide ? " v2-overlay-layer--knowledge-wide" : ""}`}
      data-testid={`${overlay}-overlay`}
    >
      {!dockedKnowledge ? (
        <div className="v2-overlay-veil" aria-hidden="true" onClick={closeOverlay} />
      ) : null}
      <div
        ref={panelRef}
        className={`${wide ? "v2-overlay-panel v2-overlay-panel--wide" : "v2-overlay-panel"}${isKnowledge ? (knowledgeWide ? " v2-overlay-panel--knowledge v2-overlay-panel--knowledge-wide" : " v2-overlay-panel--knowledge") : ""}`}
        role="dialog"
        aria-modal={!dockedKnowledge}
        aria-label={headerTitle}
        onKeyDown={onKeyDown}
      >
        <header className="v2-overlay-head">
          <div>
            <span className="v2-eyebrow">{isKnowledge ? "云端知识库" : "会话"}</span>
            <h2 className="v2-overlay-title">{headerTitle}</h2>
            {isKnowledge ? (
              <p className="v2-overlay-hint">
                {activeKbTeam
                  ? `${docCount} 篇团队共享文档 · 右侧画桌可直接联动`
                  : "一个团队一套云端知识库 · 全员实时共享"}
              </p>
            ) : null}
          </div>
          <div className="v2-overlay-head-actions">
            {isKnowledge && selectedNode && activeKbTeam ? (
              <button
                type="button"
                className="v2-knowledge-bridge-btn"
                data-testid="knowledge-capture-selected-card"
                disabled={bridgeBusy}
                title={`将选中卡「${selectedNode.title}」收录到「${activeKbTeam.name}」云端知识库`}
                onClick={() => void handleCaptureSelectedCard()}
              >
                收录选中卡「{selectedNode.title.slice(0, 8)}{selectedNode.title.length > 8 ? "…" : ""}」
              </button>
            ) : null}
            {isKnowledge && activeKbTeam ? (
              <button
                type="button"
                className="v2-knowledge-bridge-btn v2-knowledge-bridge-btn--primary"
                onClick={() => setComposeNonce((n) => n + 1)}
              >
                + 新建文档
              </button>
            ) : null}
            {isKnowledge ? (
              <button
                type="button"
                className="v2-overlay-close"
                data-testid="knowledge-width-toggle"
                onClick={() => setKnowledgeWide((prev) => !prev)}
                title={knowledgeWide ? "切回左侧对称抽屉（可直接操作右侧画桌）" : "展开宽屏阅读视图"}
              >
                {knowledgeWide ? "侧栏抽屉" : "宽屏阅读"}
              </button>
            ) : null}
            <button
              type="button"
              className="v2-overlay-close"
              onClick={closeOverlay}
              aria-label={`收起${isKnowledge ? "知识库" : "会话"}`}
            >
              收起
            </button>
          </div>
        </header>

        <div className={wide ? "v2-overlay-body v2-overlay-body--conversation" : isKnowledge ? "v2-overlay-body v2-overlay-body--knowledge" : "v2-overlay-body"}>
          <Suspense fallback={<p className="v2-overlay-loading">正在翻开这一页…</p>}>
            {isKnowledge ? (
              <KnowledgePage
                embedded
                composeNonce={composeNonce}
                onActiveTeamChange={setActiveKbTeam}
              />
            ) : (
              <ConversationSurface />
            )}
          </Suspense>
        </div>
      </div>
    </div>
  );
}
