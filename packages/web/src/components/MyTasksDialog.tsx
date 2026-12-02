import { useCallback, useEffect, useRef, useState } from "react";
import type { AssignedTeamTask } from "../lib/team/assignedTasks.js";
import { fetchMyTeamTasks } from "../lib/api.js";
import {
  buildClaimTaskPrompt,
  buildMyTaskPrompt,
  describeMyTaskMeta,
} from "../lib/team/myTaskPrompt.js";
import { getTaskSession } from "../lib/team/taskSessionMap.js";
import { ArrowRightIcon } from "./icons.js";
import { Button } from "./ui/Button.js";
import { Dialog } from "./ui/Dialog.js";

/**
 * 「我的任务」面板（d.259 / d.260）。
 *
 * 团队这条线到 d.258 已经齐了「组长能派、队员能被通知到」；缺的是最后一步：
 * 派到我名下的活，用户怎么**点一下**让和鸣接着做——否则得自己复述需求，
 * 还容易漏掉截止与前置。
 *
 * d.260 又补了另一半：派活时**留空负责人**（等认领）的活，此前只有团队页能看到，
 * 队员的智能体根本不知道队里有活没人接，于是这类活容易一直挂着。现在这里多一段
 * 「队里待认领」，点了会让它先认领（`assignee_id` 设成自己）再开始做。
 *
 * 只读一次接口（`GET /api/team/my-tasks`，与每轮提示词同源），不做轮询：
 * 打开时拉、点刷新拉；拿不到就如实说，不假装「没有任务」。
 * 选中的任务会变成一条普通用户消息（见 `lib/team/myTaskPrompt.ts`），
 * 走的是用户自己的发送路径，HITL/工具/记录都与手打一致。
 */
/**
 * 会话去向（文档02 §3.2 P1）：父组件按需消费，老调用方只收前两个参数时行为完全不变。
 * - `continue`：复用 `conversationId` 指定的原会话（本机绑定已存在）；
 * - `new`：调用方新建任务会话，并在拿到 id 后调用 `bindTaskSession` 绑定回来。
 */
export interface MyTaskPickSession {
  mode: "continue" | "new";
  /** 只有 mode === "continue" 时有值。 */
  conversationId?: string;
}

export interface MyTasksDialogProps {
  onClose: () => void;
  /** 选中一条：父组件负责把它变成消息发出去；第三参数只说明会话去向。 */
  onPick: (item: AssignedTeamTask, prompt: string, session?: MyTaskPickSession) => void;
}

export function MyTasksDialog({ onClose, onPick }: MyTasksDialogProps) {
  const [tasks, setTasks] = useState<AssignedTeamTask[] | null>(null);
  const [claimable, setClaimable] = useState<AssignedTeamTask[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // d.412 回归：刷新按钮直接调 load() 会丢掉它返回的 cleanup，旧请求仍 alive，
  // 谁后到谁覆盖——旧响应可能把刚刷出的新任务冲掉。用递增请求号代替 alive 闭包，
  // 只有最新一次请求才允许落状态。
  const latestRequestRef = useRef(0);

  const load = useCallback(() => {
    const requestId = ++latestRequestRef.current;
    const isLatest = () => requestId === latestRequestRef.current;
    setLoading(true);
    setError(null);
    fetchMyTeamTasks()
      .then((res) => {
        if (!isLatest()) return;
        setTasks(res.tasks);
        setClaimable(res.claimable ?? []);
      })
      .catch(() => {
        if (!isLatest()) return;
        // 读失败 ≠ 没有任务：分开说，别让用户以为没人给他派活。
        setTasks(null);
        setClaimable([]);
        setError("没读到团队任务：可能是网络或服务端暂时不可用。");
      })
      .finally(() => {
        if (isLatest()) setLoading(false);
      });
  }, []);

  useEffect(() => {
    load();
    return () => {
      // 卸载时把请求号推进一步，任何在途响应都不再落状态。
      latestRequestRef.current += 1;
    };
  }, [load]);

  const empty = tasks !== null && tasks.length === 0 && claimable.length === 0;

  return (
    <Dialog
      ariaLabel="我的任务"
      title="我的任务"
      description="派到你名下、还没完成的团队任务；队里没人认领的活也列在这里"
      size="md"
      maxHeightVh={80}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={() => load()}>
            刷新
          </Button>
          <Button variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      {loading ? (
        <p className="ui-caption" data-testid="my-tasks-loading">
          正在读团队任务…
        </p>
      ) : error !== null ? (
        <p className="ui-caption text-danger" data-testid="my-tasks-error">
          {error}
        </p>
      ) : empty ? (
        <p className="ui-caption" data-testid="my-tasks-empty">
          现在没有派到你名下的任务。组长派活之后，这里会出现，并且每轮对话都会提醒和鸣。
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {(tasks ?? []).length > 0 ? (
            <ul className="flex flex-col gap-1.5">
              {(tasks ?? []).map((item) => {
                const meta = describeMyTaskMeta(item);
                // 只读本机绑定，读不到就当没绑过：SSR / 隐私模式下 getTaskSession 不抛。
                const boundConversationId = getTaskSession(item.task.id);
                // 默认去向：已绑定 → 接着原会话；没绑定 → 请调用方新建后绑定回来。
                // 已有绑定时下面另给两个显式按钮，让用户可以改主意。
                const pickSession: MyTaskPickSession = boundConversationId
                  ? { mode: "continue", conversationId: boundConversationId }
                  : { mode: "new" };
                const pick = (session: MyTaskPickSession) =>
                  onPick(item, buildMyTaskPrompt(item), session);
                return (
                  <li key={`${item.teamId}:${item.task.id}`} className="flex flex-col gap-1.5">
                    <button
                      type="button"
                      aria-label={`让和鸣接着做：${item.task.title}`}
                      className="ui-hit group flex w-full flex-col items-start gap-0.5 rounded-md border border-line-soft px-3 py-2 text-left transition-colors duration-fast hover:border-line-strong hover:bg-subtle-2 motion-reduce:transition-none"
                      data-testid={`my-task-${item.task.id}`}
                      onClick={() => pick(pickSession)}
                    >
                      <span className="w-full truncate text-ui-sm text-ink">{item.task.title}</span>
                      <span className="w-full truncate text-ui-sm text-muted">{meta}</span>
                      {boundConversationId ? (
                        <span
                          className="w-full truncate text-ui-sm text-muted"
                          data-testid={`my-task-bound-${item.task.id}`}
                        >
                          已绑定会话 · {boundConversationId}
                        </span>
                      ) : null}
                      <span className="inline-flex items-center gap-1 text-ui-sm text-accent">
                        让它接着做
                        <ArrowRightIcon
                          width={14}
                          height={14}
                          aria-hidden="true"
                          className="transition-transform duration-fast group-hover:translate-x-[3px] motion-reduce:transition-none motion-reduce:group-hover:translate-x-0"
                        />
                      </span>
                    </button>
                    {boundConversationId ? (
                      <div className="flex flex-wrap items-center gap-2 pl-1">
                        <Button
                          variant="text"
                          size="sm"
                          data-testid={`my-task-continue-${item.task.id}`}
                          onClick={() =>
                            pick({ mode: "continue", conversationId: boundConversationId })
                          }
                        >
                          继续原会话
                        </Button>
                        <Button
                          variant="text"
                          size="sm"
                          data-testid={`my-task-new-session-${item.task.id}`}
                          onClick={() => pick({ mode: "new" })}
                        >
                          新开任务会话
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}

          {claimable.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <p className="ui-caption" data-testid="claimable-heading">
                队里待认领（{claimable.length}）：没写负责人的活，谁接谁做
              </p>
              <ul className="flex flex-col gap-1.5">
                {claimable.map((item) => {
                  const meta = describeMyTaskMeta(item);
                  return (
                    <li key={`claimable:${item.teamId}:${item.task.id}`}>
                      <button
                        type="button"
                        aria-label={`认领并接着做：${item.task.title}`}
                        className="ui-hit group flex w-full flex-col items-start gap-0.5 rounded-md border border-line-soft px-3 py-2 text-left transition-colors duration-fast hover:border-line-strong hover:bg-subtle-2 motion-reduce:transition-none"
                        data-testid={`claimable-task-${item.task.id}`}
                        onClick={() => onPick(item, buildClaimTaskPrompt(item))}
                      >
                        <span className="w-full truncate text-ui-sm text-ink">{item.task.title}</span>
                        <span className="w-full truncate text-ui-sm text-muted">{meta}</span>
                        <span className="inline-flex items-center gap-1 text-ui-sm text-accent">
                          认领并接着做
                          <ArrowRightIcon
                            width={14}
                            height={14}
                            aria-hidden="true"
                            className="transition-transform duration-fast group-hover:translate-x-[3px] motion-reduce:transition-none motion-reduce:group-hover:translate-x-0"
                          />
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}
