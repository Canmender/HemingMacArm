import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  TASK_SESSION_KEY,
  MAX_TASK_SESSIONS,
  bindTaskSession,
  clearTaskSessionMap,
  createMemoryTaskSessionStorage,
  getTaskSession,
  getTaskSessionBinding,
  getTasksForSession,
  listTaskSessions,
  parseTaskSessionMap,
  resetTaskSessionMap,
  serializeTaskSessionMap,
  setTaskSessionStorage,
  unbindSessionsForConversation,
  unbindTaskSession,
} from "./taskSessionMap.js";

/** 本机绑定只记 id，不读正文；这些用例锁住写盘形状、坏数据兼容与不抛原则。 */

beforeEach(() => {
  setTaskSessionStorage(null);
  resetTaskSessionMap();
  localStorage.clear();
});

afterEach(() => {
  setTaskSessionStorage(null);
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("任务 ↔ 会话本机绑定", () => {
  it("双向查询：一个任务一个会话，一个会话可以挂多条任务", () => {
    bindTaskSession("k1", "c1", { teamId: "t1", now: 1000 });
    bindTaskSession("k2", "c1", { now: 2000 });
    bindTaskSession("k3", "c2", { now: 3000 });

    expect(getTaskSession("k1")).toBe("c1");
    expect(getTaskSessionBinding("k1")).toEqual({
      taskId: "k1",
      conversationId: "c1",
      teamId: "t1",
      boundAt: 1000,
    });
    expect(getTasksForSession("c1").map((b) => b.taskId)).toEqual(["k2", "k1"]);
    expect(listTaskSessions().map((b) => b.taskId)).toEqual(["k3", "k2", "k1"]);
  });

  it("改绑替换旧会话；同一会话仍保留它名下的其它任务", () => {
    bindTaskSession("k1", "c1", { now: 1000 });
    bindTaskSession("k2", "c1", { now: 2000 });
    bindTaskSession("k1", "c2", { now: 3000 });

    expect(getTaskSession("k1")).toBe("c2");
    expect(getTasksForSession("c1").map((b) => b.taskId)).toEqual(["k2"]);
    expect(getTasksForSession("c2").map((b) => b.taskId)).toEqual(["k1"]);
    expect(listTaskSessions()).toHaveLength(2);
  });

  it("只落 id 与时间，不写聊天正文；键位固定", () => {
    bindTaskSession("k1", "c1", { teamId: "t1", now: 42 });
    const raw = localStorage.getItem(TASK_SESSION_KEY);
    expect(raw).not.toBeNull();
    expect(raw).not.toContain("这是一段不该上传的聊天正文");
    expect(JSON.parse(raw!)).toEqual({
      k1: { conversationId: "c1", teamId: "t1", boundAt: 42 },
    });
  });

  it("损坏 JSON、老数据与坏条目逐条兼容，不牵连好条目", () => {
    localStorage.setItem(TASK_SESSION_KEY, "{ 这不是 json");
    expect(getTaskSession("k1")).toBeNull();
    expect(listTaskSessions()).toEqual([]);

    // 老数据三种形状：值直接是会话 id / sessionId 字段 / 带团队前缀的 key
    localStorage.setItem(
      TASK_SESSION_KEY,
      JSON.stringify({
        k1: "c1",
        k2: { sessionId: "c2", boundAt: 55 },
        k3: { noConversationHere: 1 },
        "t9:k4": { conversationId: "c4" },
      }),
    );
    expect(getTaskSession("k1")).toBe("c1");
    expect(getTaskSession("k2")).toBe("c2");
    expect(getTaskSession("k3")).toBeNull();
    expect(getTaskSession("k4")).toBe("c4");
    expect(getTasksForSession("c2")[0]?.boundAt).toBe(55);

    localStorage.setItem(
      TASK_SESSION_KEY,
      JSON.stringify([{ taskId: "old1", conversationId: "cold" }, null]),
    );
    expect(getTaskSession("old1")).toBe("cold");
    expect(listTaskSessions()).toHaveLength(1);

    // 坏档不挡新写入
    localStorage.setItem(TASK_SESSION_KEY, "broken");
    bindTaskSession("k9", "c9", { now: 99 });
    expect(getTaskSession("k9")).toBe("c9");
    expect(parseTaskSessionMap(null)).toEqual([]);
  });

  it("解绑单条、按会话解绑与清空", () => {
    bindTaskSession("k1", "c1", { now: 1 });
    bindTaskSession("k2", "c1", { now: 2 });
    bindTaskSession("k3", "c2", { now: 3 });

    unbindTaskSession("k1");
    expect(getTaskSession("k1")).toBeNull();
    expect(getTaskSession("k2")).toBe("c1");

    unbindSessionsForConversation("c1");
    expect(getTaskSession("k2")).toBeNull();
    expect(getTaskSession("k3")).toBe("c2");

    clearTaskSessionMap();
    expect(localStorage.getItem(TASK_SESSION_KEY)).toBeNull();
    expect(listTaskSessions()).toEqual([]);
  });

  it("纯函数：序列化忽略坏条目，parse/serialize 可往返", () => {
    const json = serializeTaskSessionMap([
      { taskId: "a", conversationId: "c", boundAt: 7 },
      { taskId: "bad", conversationId: "", boundAt: 1 },
    ]);
    expect(json).toBe(JSON.stringify({ a: { conversationId: "c", boundAt: 7 } }));
    expect(parseTaskSessionMap(json)).toEqual([{ taskId: "a", conversationId: "c", boundAt: 7 }]);
    // 返回的记录是拷贝
    const parsed = parseTaskSessionMap(json);
    parsed[0]!.conversationId = "mutated";
    expect(getTaskSession("a")).toBeNull();
  });

  it("最多留 200 条，超了按最近绑定淘汰", () => {
    for (let i = 0; i < MAX_TASK_SESSIONS + 5; i += 1) {
      bindTaskSession(`k${i}`, `c${i}`, { now: i });
    }
    const all = listTaskSessions();
    expect(all).toHaveLength(MAX_TASK_SESSIONS);
    expect(all[0]?.taskId).toBe(`k${MAX_TASK_SESSIONS + 4}`);
    expect(getTaskSession("k0")).toBeNull();
  });

  it("存储读写全抛异常时静默降级，不抛错", () => {
    const boom = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    setTaskSessionStorage(boom);
    expect(() => bindTaskSession("k1", "c1")).not.toThrow();
    expect(getTaskSession("k1")).toBeNull();
    expect(() => unbindTaskSession("k1")).not.toThrow();
    expect(() => unbindSessionsForConversation("c1")).not.toThrow();
    expect(() => clearTaskSessionMap()).not.toThrow();
  });

  it("SSR / localStorage 不存在时用内存兜底，本次进程仍能绑定", () => {
    setTaskSessionStorage(null);
    resetTaskSessionMap();
    vi.stubGlobal("localStorage", undefined);
    expect(() => bindTaskSession("k1", "c1", { now: 1 })).not.toThrow();
    expect(getTaskSession("k1")).toBe("c1");
    expect(listTaskSessions()).toHaveLength(1);
    expect(() => clearTaskSessionMap()).not.toThrow();
    expect(listTaskSessions()).toEqual([]);
  });

  it("内存存储可单独注入，默认存储恢复后不再读注入值", () => {
    const mem = createMemoryTaskSessionStorage();
    setTaskSessionStorage(mem);
    bindTaskSession("k1", "c1", { now: 1 });
    expect(mem.getItem(TASK_SESSION_KEY)).not.toBeNull();
    expect(localStorage.getItem(TASK_SESSION_KEY)).toBeNull();
    setTaskSessionStorage(null);
    expect(getTaskSession("k1")).toBeNull();
  });
});
