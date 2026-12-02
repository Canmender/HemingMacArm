import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { OnboardingCard, ONBOARDING_HOW_TO } from "./OnboardingCard.js";
import { deriveOnboardingSteps } from "../../lib/onboarding.js";

/** 引导卡的三步必须直达现行页面，做法文案也不能再提已下线的页面。 */
describe("OnboardingCard 三步导航", () => {
  const steps = deriveOnboardingSteps({ connections: 0, conversations: 0, tasks: 0 });

  it("三个行动按钮分别去 model / chat / team（看板）", () => {
    const onGo = vi.fn();
    render(<OnboardingCard steps={steps} onGo={onGo} onDismiss={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "去配置模型" }));
    fireEvent.click(screen.getByRole("button", { name: "去对话" }));
    fireEvent.click(screen.getByRole("button", { name: "去团队看板" }));

    expect(onGo.mock.calls.map(([target]) => target)).toEqual(["model", "chat", "team"]);
  });

  it("做法文案无「智能体页 / 左上角 / 任务页 / 设置」等陈旧说法", () => {
    const card = render(<OnboardingCard steps={steps} onGo={vi.fn()} onDismiss={vi.fn()} />);
    fireEvent.click(within(card.container).getAllByRole("button", { name: "怎么做" })[0]!);

    const text = JSON.stringify(ONBOARDING_HOW_TO) + card.container.textContent;
    for (const stale of ["智能体页", "左上角", "任务页", "在设置里"]) {
      expect(text).not.toContain(stale);
    }
    expect(card.getByText(/模型 → 来源/)).toBeInTheDocument();
  });
});
