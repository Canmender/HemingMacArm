import { Suspense, lazy, type ReactNode, useEffect } from "react";
import { AgentCapsuleBar } from "../capsule/AgentCapsuleBar.js";
import { TaskDrawer } from "./TaskDrawer.js";
import { DynamicIslandHost } from "../island/DynamicIslandHost.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useTeamKnowledgeStore } from "../../lib/team/teamKnowledgeStore.js";
import { startCloudAutoSync } from "../../lib/cloudSync.js";
import { startScheduleBusyAutoSync } from "../../lib/team/scheduleSync.js";
import { OverlayHost } from "./OverlayHost.js";
import "../../styles/v2-shell.css";

const V2Modals = lazy(() =>
  import("./modals/V2Modals.js").then((m) => ({ default: m.V2Modals })),
);

function DrawerChevronIcon({ direction }: { direction: "left" | "right" }) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={direction === "left" ? "M10 3 5 8l5 5" : "m6 3 5 5-5 5"} />
    </svg>
  );
}

/**
 * v2 极简根壳：一张铺满视口的共创桌 + 顶部正中唯一悬浮三合一灵动岛 + 左右对称纸质抽屉 + 按需浮层/弹窗。
 */
export function V2Shell({ desk }: { desk: ReactNode }) {
  const init = useBlueprintStore((state) => state.init);
  const overlay = useBlueprintStore((state) => state.overlay);
  const docCount = useTeamKnowledgeStore((state) => state.docs.length);
  const knowledgeOpen = overlay === "knowledge";

  useEffect(() => {
    void init();
  }, [init]);

  useEffect(() => {
    return window.heming?.onQuickCreateCard?.(() => {
      useBlueprintStore.getState().requestCreateCard();
    });
  }, []);

  useEffect(() => startCloudAutoSync(), []);
  useEffect(() => startScheduleBusyAutoSync(), []);

  return (
    <div className="v2-shell" data-testid="v2-shell">
      <div className="v2-titlebar-drag" data-testid="v2-titlebar-drag" aria-hidden="true" />
      <div className="v2-stage">{desk}</div>

      <button
        type="button"
        className={`v2-knowledge-drawer-tab${knowledgeOpen ? " is-open" : ""}`}
        data-testid="knowledge-drawer-tab"
        aria-label={knowledgeOpen ? "收起左侧知识库抽屉" : "打开左侧知识库抽屉"}
        aria-expanded={knowledgeOpen}
        onClick={() => {
          const store = useBlueprintStore.getState();
          if (store.overlay === "knowledge") store.closeOverlay();
          else store.openOverlay("knowledge");
        }}
      >
        <span>
          <DrawerChevronIcon direction={knowledgeOpen ? "left" : "right"} />
        </span>
        <b>知识</b>
        {docCount > 0 ? <i>{docCount}</i> : null}
      </button>

      <div className="v2-island-anchor">
        <DynamicIslandHost />
      </div>

      <AgentCapsuleBar />

      <TaskDrawer />

      <OverlayHost />

      <Suspense fallback={null}>
        <V2Modals
          onSelectTeam={(team) => {
            void useBlueprintStore.getState().switchTeam(team.id);
          }}
        />
      </Suspense>
    </div>
  );
}
