import { Suspense, lazy, type ReactNode, useEffect } from "react";
import { AgentCapsuleBar } from "../capsule/AgentCapsuleBar.js";
import { TaskDrawer } from "./TaskDrawer.js";
import { DynamicIslandHost } from "../island/DynamicIslandHost.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { startCloudAutoSync } from "../../lib/cloudSync.js";
import { OverlayHost } from "./OverlayHost.js";
import "../../styles/v2-shell.css";

const V2Modals = lazy(() =>
  import("./modals/V2Modals.js").then((m) => ({ default: m.V2Modals })),
);

/**
 * v2 极简根壳：一张铺满视口的共创桌 + 顶部正中唯一悬浮四合一灵动岛 + 按需浮层/弹窗。
 */
export function V2Shell({ desk }: { desk: ReactNode }) {
  const init = useBlueprintStore((state) => state.init);

  useEffect(() => {
    void init();
  }, [init]);

  useEffect(() => {
    return window.heming?.onQuickCreateCard?.(() => {
      useBlueprintStore.getState().requestCreateCard();
    });
  }, []);

  useEffect(() => startCloudAutoSync(), []);

  return (
    <div className="v2-shell" data-testid="v2-shell">
      <div className="v2-titlebar-drag" data-testid="v2-titlebar-drag" aria-hidden="true" />
      <div className="v2-stage">{desk}</div>

      <button
        type="button"
        className="v2-knowledge-drawer-tab"
        data-testid="knowledge-drawer-tab"
        aria-label="打开左侧知识库抽屉"
        onClick={() => useBlueprintStore.getState().openOverlay("knowledge")}
      >
        知识库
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
