import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getIslandControls,
  registerIslandControls,
  subscribeIslandControls,
} from "./ctrlHooks.js";

describe("灵动岛会话控制桥（P1）", () => {
  afterEach(() => {
    // 每例收尾：把桥清空，避免跨用例串线。
    registerIslandControls({})();
  });

  it("注册后读得到，注销后恢复空实现", () => {
    const abort = vi.fn();
    const unregister = registerIslandControls({ abort });
    expect(getIslandControls().abort).toBe(abort);
    unregister();
    expect(getIslandControls().abort).toBeUndefined();
    getIslandControls().abort?.("c1");
    expect(abort).not.toHaveBeenCalled();
  });

  it("注销只清自己那一份（后注册者不会被旧 cleanup 拆掉）", () => {
    const first = registerIslandControls({ abort: vi.fn() });
    const second = registerIslandControls({ compact: vi.fn() });
    first();
    expect(getIslandControls().compact).toBeDefined();
    second();
    expect(getIslandControls()).toEqual({});
  });

  it("订阅者在注册/注销时各收到一次通知，退订后不再收到", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeIslandControls(listener);
    const unregister = registerIslandControls({ abort: vi.fn() });
    expect(listener).toHaveBeenCalledTimes(1);
    unregister();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    registerIslandControls({ abort: vi.fn() })();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
