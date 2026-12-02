/**
 * P1 岛内卡片：团队高优、本轮撤回、切模型。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TeamIslandCard } from "./TeamIslandCard.js";
import { UndoContextCard } from "./UndoContextCard.js";
import { QuickModelCard } from "./QuickModelCard.js";
import { useLlmStore } from "../../../store/llm.js";
import type {
  IslandModelAlertActivity,
  IslandTeamActivity,
  IslandTurnUndoActivity,
} from "../../../lib/island/types.js";

function teamActivity(): IslandTeamActivity {
  return {
    kind: "team",
    id: "team:t1:rejected",
    priority: 1,
    ttlMs: 6000,
    createdAt: Date.now(),
    eventType: "rejected",
    taskId: "t1",
    title: "首页改版",
    actorName: "阿禾",
    summary: "对比度不达标，请按审查单第 3 条重做。",
  };
}

function undoActivity(): IslandTurnUndoActivity {
  return {
    kind: "turn-undo",
    id: "turn-undo:c1",
    priority: 3,
    ttlMs: 12000,
    createdAt: Date.now(),
    conversationId: "c1",
    paths: ["/w/a.ts", "/w/b.tsx", "/w/c.css", "/w/d.json", "/w/e.md", "/w/f.ts", "/w/g.ts"],
  };
}

function modelActivity(): IslandModelAlertActivity {
  return {
    kind: "model-alert",
    id: "model-alert:rate_limit:ag1",
    priority: 1,
    ttlMs: null,
    createdAt: Date.now(),
    reason: "rate_limit",
    currentModelLabel: "DeepSeek Chat",
    message: "模型限流：请稍后重试或切换到其他模型。",
    agentId: "ag1",
  };
}

beforeEach(() => {
  useLlmStore.setState({
    profiles: [
      { id: "p1", label: "DeepSeek Chat", provider: "deepseek", apiKey: "", model: "deepseek-chat" },
      { id: "p2", label: "Kimi K2", provider: "moonshot", apiKey: "", model: "kimi-k2" },
    ],
    bindings: { ag1: "p1" },
  } as never);
});

describe("TeamIslandCard", () => {
  it("讲清事件与来源，并提供两个出口", () => {
    const onOpenTeam = vi.fn();
    const onDismiss = vi.fn();
    render(<TeamIslandCard activity={teamActivity()} onOpenTeam={onOpenTeam} onDismiss={onDismiss} />);
    expect(screen.getByText("任务被打回 · 阿禾")).toBeInTheDocument();
    expect(screen.getByText("首页改版")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "直达团队看板" }));
    fireEvent.click(screen.getByRole("button", { name: "稍后看" }));
    expect(onOpenTeam).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe("UndoContextCard", () => {
  it("列前 6 个文件并提示还有更多，逐文件撤回与全部撤回都可用", () => {
    const onUndoAll = vi.fn();
    const onUndoOne = vi.fn();
    render(<UndoContextCard activity={undoActivity()} onUndoAll={onUndoAll} onUndoOne={onUndoOne} />);
    expect(screen.getByText(/本轮修改了 7 个文件/)).toBeInTheDocument();
    expect(screen.getByText(/还有 1 个文件/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "撤回 b.tsx" }));
    expect(onUndoOne).toHaveBeenCalledWith("/w/b.tsx");
    fireEvent.click(screen.getByRole("button", { name: "全部撤回（7）" }));
    expect(onUndoAll).toHaveBeenCalledTimes(1);
  });
});

describe("QuickModelCard", () => {
  it("列出候选、标记当前绑定，点选回调 profileId", () => {
    const onPick = vi.fn();
    render(<QuickModelCard activity={modelActivity()} agentId="ag1" onPick={onPick} />);
    expect(screen.getByText(/模型限流 · 当前模型「DeepSeek Chat」/)).toBeInTheDocument();
    const current = screen.getByRole("radio", { name: /DeepSeek Chat/ });
    expect(current).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: /Kimi K2/ }));
    expect(onPick).toHaveBeenCalledWith("p2");
  });
});
