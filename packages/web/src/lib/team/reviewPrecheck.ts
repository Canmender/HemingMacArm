/**
 * 文档02 §3.5「请和鸣预审」：只读检查单，不代替组长做验收裁决。
 *
 * 输入只有任务本身与已拉取的讨论，不调用模型、不改任务、不上云。
 * 输出给组长扫一眼：哪些交付证据齐全、哪些讨论约束可能漏了。
 */

import type { TeamTask, TeamTaskComment } from "@heming/shared";

export type PrecheckState = "ok" | "warn" | "todo";

export interface PrecheckItem {
  label: string;
  state: PrecheckState;
  detail: string;
}

export interface ReviewPrecheck {
  items: PrecheckItem[];
  /** 是否具备基本验收条件（交付结论 + 自证摘要）。 */
  ready: boolean;
  summary: string;
}

const filled = (value: string | undefined | null): boolean => typeof value === "string" && value.trim() !== "";

/** 从讨论里挑出含约束口吻的句子，只作为人工复核提示，不做语义判断。 */
function constraintHints(comments: readonly TeamTaskComment[]): string[] {
  const hints: string[] = [];
  for (const comment of comments) {
    for (const line of comment.text.split(/[\n。；;]/)) {
      const trimmed = line.trim();
      if (trimmed.length >= 4 && /必须|不能|不许|不要|注意|约束|禁止|口径/.test(trimmed)) {
        hints.push(trimmed.slice(0, 120));
      }
    }
  }
  return hints.slice(0, 5);
}

export function precheckReview(task: TeamTask, comments: readonly TeamTaskComment[] = []): ReviewPrecheck {
  const items: PrecheckItem[] = [
    {
      label: "交付结论",
      state: filled(task.result) ? "ok" : "todo",
      detail: filled(task.result) ? "已写明做成什么样" : "缺 result，按门禁不应进入待验收",
    },
    {
      label: "交付自证",
      state: filled(task.verificationSummary) ? "ok" : "warn",
      detail: filled(task.verificationSummary)
        ? "有机器核验事实（命令 / 测试 / 改动范围）"
        : "没有 verificationSummary，建议补一句跑过的命令与结果",
    },
    {
      label: "验收标准",
      state: filled(task.acceptanceCriteria) ? "ok" : "warn",
      detail: filled(task.acceptanceCriteria) ? "派活时写清了过关条件" : "缺验收标准，验收只能靠主观判断",
    },
    {
      label: "边界约束",
      state: filled(task.constraints) ? "ok" : "warn",
      detail: filled(task.constraints) ? "已写明不许触碰的范围" : "缺 Negative Space，容易越界改公共模块",
    },
  ];

  const hints = constraintHints(comments);
  items.push({
    label: "讨论里的补充约束",
    state: hints.length === 0 ? "ok" : "warn",
    detail:
      hints.length === 0
        ? "讨论里没有发现明显的约束口吻"
        : `请对照交付结论确认：${hints.join("；")}`,
  });

  if ((task.reworkCount ?? 0) > 2) {
    items.push({
      label: "返工次数",
      state: "warn",
      detail: `已被打回 ${task.reworkCount} 次，需求口径可能不明确，建议补讨论或团队文档`,
    });
  }
  if ((task.knowledgeDocIds?.length ?? 0) > 0) {
    items.push({
      label: "关联知识文档",
      state: "ok",
      detail: `已挂 ${task.knowledgeDocIds?.length} 篇团队文档，可作为验收依据`,
    });
  }

  const ready = filled(task.result);
  const todo = items.filter((item) => item.state === "todo").length;
  const warn = items.filter((item) => item.state === "warn").length;
  const summary = todo > 0 ? `还缺 ${todo} 项必备材料，不建议验收` : warn > 0 ? `材料齐全，但有 ${warn} 处建议先核对` : "材料齐全，可以进入人工裁决";
  return { items, ready, summary };
}
