/**
 * 输入框的模型切换（d.195）。
 *
 * 为什么要做：之前点输入框右下角的模型名会**跳到设置页**，用户要切一次模型得离开对话、
 * 找到模型页、再回来——长任务里「换一个更便宜的模型接着做」是很常见的动作。
 * codex / Claude Code 都是就地切换。这里做成一个小弹窗：列出可用模型、点一下即绑定，
 * 「更多设置…」仍留给真的要去改网关/Key 的时刻。
 *
 * 只负责展示与回传选择：绑定写在哪、生效于哪一轮，由调用方（ChatPage → `setBinding`）决定。
 */

import type { ReactNode } from "react";
import { Button } from "./ui/Button.js";
import { Dialog } from "./ui/Dialog.js";

export interface ModelChoice {
  id: string;
  label: string;
  /** 一行补充说明（如模型名或来源），可为空。 */
  hint?: string;
}

export interface ModelSwitcherProps {
  /** 弹窗是否打开。 */
  open: boolean;
  /** 当前会话的智能体名，用来说明「你在给谁换模型」。 */
  agentName: string;
  /** 可选模型（来自 llm store 的 profiles）。 */
  choices: readonly ModelChoice[];
  /** 当前绑定；未绑定传 null。 */
  boundId: string | null;
  onPick: (profileId: string) => void;
  onClose: () => void;
  /** 「更多设置…」：去模型页。 */
  onOpenSettings: () => void;
  /** 弹窗底部追加的说明（可选）。 */
  footerNote?: ReactNode;
}

export function ModelSwitcher({
  open,
  agentName,
  choices,
  boundId,
  onPick,
  onClose,
  onOpenSettings,
  footerNote,
}: ModelSwitcherProps) {
  if (!open) return null;
  return (
    <Dialog
      ariaLabel="切换模型"
      title="切换模型"
      description={`当前智能体：${agentName}。选中后下一轮对话生效，历史与本机文件不受影响。`}
      size="sm"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button variant="ghost" size="sm" onClick={onOpenSettings}>
            更多设置…
          </Button>
        </>
      }
    >
      {choices.length === 0 ? (
        <p className="m-0 text-ui-sm leading-6 text-muted">
          还没有可用模型：先在「设置 → 模型」里配置网关与模型，再回来这里切换。
        </p>
      ) : (
        <div role="radiogroup" aria-label="可选模型" className="flex flex-col gap-1">
          {choices.map((choice) => {
            const selected = choice.id === boundId;
            return (
              <button
                key={choice.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`ui-hit relative flex min-h-11 w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors duration-fast motion-reduce:transition-none ${
                  selected
                    ? "border-line bg-subtle-3 font-medium text-ink before:absolute before:bottom-2 before:left-0 before:top-2 before:w-0.5 before:rounded-full before:bg-heming-accent"
                    : "border-transparent text-ink hover:bg-subtle-2"
                }`}
                onClick={() => onPick(choice.id)}
              >
                {/* UPG-CHAT-SELECT-009：选中态原来是裸对勾字符 + 和 hover 同色的 bg-subtle-2，
                    两者量级分不开。改成 18px 自定义单选圈 + 2px 朱砂左锚点 + 更深的底色。 */}
                <span
                  aria-hidden="true"
                  className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border transition-colors duration-fast motion-reduce:transition-none ${
                    selected ? "border-heming-accent" : "border-line-strong"
                  }`}
                >
                  {selected ? <span className="h-2 w-2 rounded-full bg-heming-accent" /> : null}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-ui-sm leading-5">{choice.label}</span>
                  {choice.hint ? (
                    <span className="block truncate text-ui-sm leading-5 text-muted">
                      {choice.hint}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {footerNote ? <div className="mt-3 text-ui-sm leading-5 text-muted">{footerNote}</div> : null}
    </Dialog>
  );
}
