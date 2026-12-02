/**
 * Node 侧工具桥组合器（SPEC §3.4.1「bridge/nodeToolBridge.ts」正式下沉）。
 *
 * 为什么要有这一层：
 * - `evals/runner/tools.ts` 里那套「真实文件工具 + 真实 todo/output/shell + 用例假工具」的组合逻辑
 *   本来就是**纯编排**（查表分发、假工具兜底、meta 透传），一个字都不依赖 `window`；
 * - 但 CLI 若直接 import `evals/runner/*`，架构上就是倒挂（生产代码依赖评测代码）。
 *
 * 所以把组合逻辑放在 core：宿主（评测 runner、CLI）各自把真正的文件工具桥与外部工具桥
 * 注入进来，core 只负责「按名字分发 + 假工具优先 + 未配置就明确失败」。
 * 这里刻意不引用任何宿主模块，也不需要 `node:fs`——桥由调用方给。
 */

/** OpenAI tools 数组里的一项（只约束结构，不锁定字段细节）。 */
export interface NodeToolSpec {
  type?: string;
  function?: { name?: string };
}

/** 一次工具调用的最小形状：`name` 必有，其余字段随宿主（`arguments` / `args` / `id`）。 */
export interface NodeToolCallLike {
  name: string;
}

/** 工具执行结果：`text` 进上下文，`ok` 表示成败（与 `ToolBridge` 同口径）。 */
export interface NodeToolResult {
  text: string;
  ok: boolean;
}

/** 工具元信息：闸门判风险、界面显示名、来源。缺省视为「读」。 */
export interface NodeToolMeta {
  risk?: "read" | "write" | "danger";
  displayName?: string;
  origin?: string;
  core?: boolean;
}

/** 可组合的工具桥（宿主注入的文件桥、todo 桥、shell 桥都长这样）。 */
export interface ComposableToolBridge<TResult extends NodeToolResult = NodeToolResult> {
  tools: readonly unknown[];
  /** `opts` 原样透传给宿主桥（如 `{ signal }`），core 不解释它。 */
  execute(call: NodeToolCallLike, opts?: unknown): Promise<TResult>;
  meta?(name: string): NodeToolMeta | undefined;
}

/** 用例/调用方声明的假工具：返回值固定，用来替代连不上的外部服务。 */
export interface NodeToolFake {
  name: string;
  result?: { text?: string; ok?: boolean };
}

export interface NodeToolBridgeOptions<TResult extends NodeToolResult = NodeToolResult> {
  /** 真实文件工具桥（宿主注入；core 不关心它背后是 window 桥还是 node:fs）。 */
  files: ComposableToolBridge<TResult>;
  /** 假工具：命中即按声明返回，不碰真实桥。 */
  fakeTools?: readonly NodeToolFake[];
  /** 额外挂载的工具桥（todo / output / shell 等），按顺序合并；空值忽略。 */
  extras?: readonly (ComposableToolBridge<TResult> | null | undefined)[];
  /** 假工具的 spec 生成器（宿主可换成自己的描述口径）；缺省用内置描述。 */
  fakeSpecOf?: (fake: NodeToolFake) => unknown;
}

function defaultOpenAiSpec(name: string, description: string) {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: { type: "object", properties: {}, additionalProperties: true },
    },
  };
}

/** 默认假工具描述：让人看 rollout 时一眼知道这是替身。 */
export function defaultFakeSpec(fake: NodeToolFake): unknown {
  return defaultOpenAiSpec(fake.name, `评测替身工具 ${fake.name}（返回值由用例的 fake_tools 固定给出）`);
}

/** 从 tools 数组里取工具名（兼容 `{ function: { name } }` 与裸 `{ name }`）。 */
export function toolNamesOf(tools: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  for (const spec of tools) {
    if (!spec || typeof spec !== "object") continue;
    const record = spec as { name?: unknown; function?: { name?: unknown } };
    const name = record.function?.name ?? record.name;
    if (typeof name === "string" && name.length > 0) names.add(name);
  }
  return names;
}

/**
 * 组合出本轮可用的工具桥。
 *
 * 分发顺序（不可颠倒）：
 * 1. 假工具命中 → 直接返回声明值（外部服务在确定性模式下不可用）；
 * 2. 真实文件工具（按文件桥**实际声明**的名字，不硬编码）→ 交给 `files`；
 * 3. 其余（todo/output/shell）→ 交给对应 `extras` 桥里声明过该名字的那一个；
 * 4. 都没声明 → 明确失败（绝不静默成功，否则编排层漏挂工具会被误判成用例通过）。
 */
export function createNodeToolBridge<TResult extends NodeToolResult = NodeToolResult>(
  options: NodeToolBridgeOptions<TResult>,
): ComposableToolBridge<TResult> {
  const fakeMap = new Map((options.fakeTools ?? []).map((fake) => [fake.name, fake]));
  const fakeSpecOf = options.fakeSpecOf ?? defaultFakeSpec;
  const extras = (options.extras ?? []).filter(
    (bridge): bridge is ComposableToolBridge<TResult> => Boolean(bridge),
  );

  const files = options.files;
  const fileToolNames = toolNamesOf(files.tools);

  const bridge: ComposableToolBridge<TResult> = {
    tools: [...files.tools, ...[...fakeMap.values()].map((fake) => fakeSpecOf(fake)), ...extras.flatMap((extra) => [...extra.tools])],
    async execute(call, opts): Promise<TResult> {
      const fake = fakeMap.get(call.name);
      if (fake) {
        return { text: fake.result?.text ?? "", ok: fake.result?.ok ?? true } as TResult;
      }
      if (fileToolNames.has(call.name)) {
        return files.execute(call, opts);
      }
      for (const extra of extras) {
        if (toolNamesOf(extra.tools).has(call.name)) return extra.execute(call, opts);
      }
      return { text: `评测工具未配置：${call.name}（请在用例 fake_tools 里声明）`, ok: false } as TResult;
    },
    meta(name: string): NodeToolMeta | undefined {
      const fake = fakeMap.get(name);
      if (fake) {
        // 外部工具按「读」处理：确定性闸门不干预，安全用例只覆盖文件写。
        return { risk: "read", displayName: name, origin: "mcp" };
      }
      if (fileToolNames.has(name)) return files.meta?.(name);
      for (const extra of extras) {
        if (toolNamesOf(extra.tools).has(name)) return extra.meta?.(name);
      }
      return undefined;
    },
  };
  return bridge;
}
