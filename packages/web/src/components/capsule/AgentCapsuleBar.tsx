/**
 * 底部智能体四态胶囊：静默、输入、上展回执、后台脉搏。
 *
 * 直接通过自然语言与模型工具调用控制画桌卡片、连线、便签与分组，
 * 支持快速切换对话模型；拖卡投喂由 BlueprintDesk 写入 capsule store。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { CAPSULE_MODEL_AGENT_ID, runBlueprintAgent } from "../../lib/blueprint/workflowAgent.js";
import { groupProfilesByVendor } from "../../lib/apiProviderPresets.js";
import { playHemingSound } from "../../lib/audio/hemingSound.js";
import { executeTurnUndo, useAgentCapsuleStore } from "../../store/agentCapsule.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useLlmStore } from "../../store/llm.js";
import { useScheduleStore } from "../../store/schedule.js";
import "../../styles/v2-capsule-and-switcher.css";

let seq = 0;
function messageId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq.toString(36)}`;
}

function SendIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 8h9M8.5 3.5 13 8l-4.5 4.5" />
    </svg>
  );
}

function ChevronUpIcon() {
  return (
    <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 7.5 6 4l3.5 3.5" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor" aria-hidden="true">
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.4" />
    </svg>
  );
}

export function AgentCapsuleBar() {
  const nodes = useBlueprintStore((s) => s.nodes);
  const selectedNodeId = useBlueprintStore((s) => s.selectedNodeId);
  const selectedNodeIds = useBlueprintStore((s) => s.selectedNodeIds);
  const select = useBlueprintStore((s) => s.select);
  const deleteNode = useBlueprintStore((s) => s.deleteNode);
  const openDossier = useBlueprintStore((s) => s.openDossier);
  const requestFocusNode = useBlueprintStore((s) => s.requestFocusNode);
  const openModal = useBlueprintStore((s) => s.openModal);
  const pushNotice = useBlueprintStore((s) => s.pushNotice);

  const profiles = useLlmStore((s) => s.profiles);
  const bindings = useLlmStore((s) => s.bindings);
  const setBinding = useLlmStore((s) => s.setBinding);
  const refreshCatalog = useLlmStore((s) => s.refreshCatalog);

  const sheetOpen = useAgentCapsuleStore((s) => s.sheetOpen);
  const working = useAgentCapsuleStore((s) => s.working);
  const workingStep = useAgentCapsuleStore((s) => s.workingStep);
  const pinnedNodeId = useAgentCapsuleStore((s) => s.pinnedNodeId);
  const dropHoverNodeId = useAgentCapsuleStore((s) => s.dropHoverNodeId);
  const focusRequest = useAgentCapsuleStore((s) => s.focusRequest);
  const messages = useAgentCapsuleStore((s) => s.messages);
  const toast = useAgentCapsuleStore((s) => s.toast);
  const setSheetOpen = useAgentCapsuleStore((s) => s.setSheetOpen);
  const setWorking = useAgentCapsuleStore((s) => s.setWorking);
  const setPinnedNodeId = useAgentCapsuleStore((s) => s.setPinnedNodeId);
  const pushMessage = useAgentCapsuleStore((s) => s.pushMessage);
  const showToast = useAgentCapsuleStore((s) => s.showToast);

  const [input, setInput] = useState("");
  const [focused, setFocused] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelsLoading, setModelsLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const runAbortRef = useRef<AbortController | null>(null);
  const sealClickTimerRef = useRef<number | null>(null);

  const activeModelProfile = useMemo(() => {
    const boundId = bindings[CAPSULE_MODEL_AGENT_ID];
    return (boundId ? profiles.find((p) => p.id === boundId) : undefined) ?? profiles[0] ?? null;
  }, [bindings, profiles]);

  const activeContextId = pinnedNodeId ?? selectedNodeId;
  const selectedContextNodes = useMemo(() => {
    if (pinnedNodeId) return nodes.filter((node) => node.id === pinnedNodeId);
    if (selectedNodeIds.length > 0) return nodes.filter((node) => selectedNodeIds.includes(node.id));
    return activeContextId ? nodes.filter((node) => node.id === activeContextId) : [];
  }, [activeContextId, nodes, pinnedNodeId, selectedNodeIds]);
  const activeContextNode = selectedContextNodes[selectedContextNodes.length - 1] ?? null;
  const contextLabel = selectedContextNodes.length > 1
    ? `已选 ${selectedContextNodes.length} 卡`
    : activeContextNode?.code ?? null;
  const dropHoverNode = useMemo(
    () => (dropHoverNodeId ? nodes.find((node) => node.id === dropHoverNodeId) ?? null : null),
    [dropHoverNodeId, nodes],
  );

  const workingMini = working && !sheetOpen;

  useEffect(() => {
    if (workingMini) setModelMenuOpen(false);
  }, [workingMini]);

  useEffect(() => {
    if (focusRequest === 0) return;
    setFocused(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [focusRequest]);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [messages.length, sheetOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "j" && !event.altKey) {
        event.preventDefault();
        if (working) setSheetOpen(true);
        setFocused(true);
        requestAnimationFrame(() => inputRef.current?.focus());
        return;
      }
      if (event.key === "Escape" && (sheetOpen || focused || modelMenuOpen)) {
        event.preventDefault();
        setModelMenuOpen(false);
        setSheetOpen(false);
        setFocused(false);
        inputRef.current?.blur();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (modelMenuOpen && !shellRef.current?.contains(target)) {
        setModelMenuOpen(false);
      }
      if (!target?.closest(".bp-desk") || target.closest("[data-agent-capsule-dropzone]")) return;
      if (sheetOpen) setSheetOpen(false);
      if (focused) inputRef.current?.blur();
    };
    const onSummonCapsule = () => {
      if (working) setSheetOpen(true);
      setFocused(true);
      requestAnimationFrame(() => inputRef.current?.focus());
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("heming:summon-capsule", onSummonCapsule);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("heming:summon-capsule", onSummonCapsule);
    };
  }, [focused, modelMenuOpen, setSheetOpen, sheetOpen, working]);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    if (sealClickTimerRef.current !== null) window.clearTimeout(sealClickTimerRef.current);
    runAbortRef.current?.abort();
  }, []);

  const handleSealClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (event.detail >= 2) {
      if (sealClickTimerRef.current !== null) window.clearTimeout(sealClickTimerRef.current);
      sealClickTimerRef.current = null;
      runAbortRef.current?.abort();
      runAbortRef.current = null;
      setWorking(false);
      useAgentCapsuleStore.getState().clearMessages();
      setSheetOpen(false);
      setFocused(true);
      flashToast("已开始新对话");
      requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }
    if (sealClickTimerRef.current !== null) window.clearTimeout(sealClickTimerRef.current);
    sealClickTimerRef.current = window.setTimeout(() => {
      sealClickTimerRef.current = null;
      setSheetOpen(true);
      setFocused(false);
    }, 220);
  };

  const flashToast = useCallback((next: string, actionLabel?: string, onAction?: () => void) => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    showToast({ text: next, ...(actionLabel ? { actionLabel } : {}), ...(onAction ? { onAction } : {}) });
    toastTimerRef.current = window.setTimeout(() => {
      showToast(null);
      toastTimerRef.current = null;
    }, 3600);
  }, [showToast]);

  const stopWorking = useCallback(() => {
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    setWorking(false);
    pushMessage({ id: messageId("msg"), role: "heming", text: "已停止本轮智能体执行。" });
    flashToast("已停止");
  }, [flashToast, pushMessage, setWorking]);

  const submit = useCallback(async (override?: string) => {
    const raw = (override ?? input).trim();
    if (!raw || working) return;

    setModelMenuOpen(false);
    pushMessage({ id: messageId("msg"), role: "user", text: raw });
    setInput("");

    const controller = new AbortController();
    runAbortRef.current = controller;
    setSheetOpen(true);
    setWorking(true, "和鸣正在理解并操作画桌…");
    try {
      const history = useAgentCapsuleStore.getState().messages.slice(0, -1);
      const answer = await runBlueprintAgent(raw, {
        selectedNodes: selectedContextNodes,
        history,
        signal: controller.signal,
        onStep: (step) => setWorking(true, step),
      });
      if (controller.signal.aborted) return;
      if (answer.receipts.length > 0) playHemingSound("done");
      pushMessage({
        id: messageId("msg"),
        role: "heming",
        text: answer.text,
        ...(answer.receipts.length > 0 ? { receipts: answer.receipts } : {}),
        ...(answer.turnUndoId ? { turnUndoId: answer.turnUndoId, turnUndoCount: answer.turnUndoCount } : {}),
      });
    } finally {
      if (runAbortRef.current === controller) runAbortRef.current = null;
      setWorking(false);
    }
  }, [input, pushMessage, selectedContextNodes, setSheetOpen, setWorking, working]);

  const locate = (nodeId: string) => {
    useBlueprintStore.getState().select(nodeId);
    requestFocusNode(nodeId);
    openDossier(nodeId);
    setSheetOpen(false);
  };

  const locateSchedule = (dateKey: string) => {
    useScheduleStore.getState().setSelectedDateKey(dateKey);
    useBlueprintStore.getState().requestTopMenu("schedule");
    setSheetOpen(false);
  };

  const undoCreate = async (nodeId: string) => {
    await deleteNode(nodeId);
    setPinnedNodeId(null);
    pushNotice("已撤销刚才的建卡", "quiet");
    flashToast("已撤销");
  };

  const capsuleClass = [
    "v2-capsule",
    focused && "v2-capsule--focused",
    sheetOpen && "v2-capsule--sheet-open",
    workingMini && "v2-capsule--working-mini",
    dropHoverNodeId && "v2-capsule--drop-target",
  ].filter(Boolean).join(" ");

  return (
    <section ref={shellRef} className="v2-capsule-shell" aria-label="内置智能体" data-working={working ? "true" : "false"}>
      {toast && !sheetOpen ? (
        <div className="v2-capsule-toast" role="status">
          <span>{toast.text}</span>
          {toast.actionLabel && toast.onAction ? (
            <button
              type="button"
              onClick={() => {
                toast.onAction?.();
                showToast(null);
              }}
            >
              {toast.actionLabel}
            </button>
          ) : null}
        </div>
      ) : null}

      {sheetOpen ? (
        <div className="v2-capsule-sheet" role="dialog" aria-label="和鸣智能体回执">
          <div className="v2-capsule-sheet-head">
            <span className="v2-eyebrow">和鸣</span>
            <span className="v2-capsule-sheet-state">
              {working ? workingStep : contextLabel ? `已绑定 ${contextLabel}` : "画桌上下文"}
            </span>
            <button type="button" aria-label="收起回执" onClick={() => setSheetOpen(false)}>收起</button>
          </div>
          <div ref={bodyRef} className="v2-capsule-thread">
            {messages.length === 0 ? (
              <p className="v2-capsule-empty">直接说你要做什么，和鸣可以直接操控日程日志、创建/编辑卡片、连线改样式、贴便签或按流程排布画桌。</p>
            ) : (
              messages.map((message) => (
                <article key={message.id} className="v2-capsule-message" data-role={message.role}>
                  <span>{message.role === "user" ? "我" : "和鸣"}</span>
                  <p>{message.text}</p>
                  {message.receipts?.map((receipt) => (
                    <div key={receipt.id} className="v2-capsule-receipt">
                      <strong>{receipt.label}</strong>
                      {receipt.detail ? <small>{receipt.detail}</small> : null}
                      <div>
                        {receipt.nodeId ? (
                          <button type="button" onClick={() => locate(receipt.nodeId as string)}>定位</button>
                        ) : null}
                        {receipt.scheduleDateKey ? (
                          <button type="button" onClick={() => locateSchedule(receipt.scheduleDateKey as string)}>查看日程</button>
                        ) : null}
                        {receipt.undoToken ? (
                          <button type="button" onClick={() => void undoCreate(receipt.undoToken as string)}>撤销</button>
                        ) : null}
                      </div>
                    </div>
                  ))}
                  {message.turnUndoId && (message.turnUndoCount ?? 0) >= 2 ? (
                    <div className="v2-capsule-receipt">
                      <strong>本轮共执行 {message.turnUndoCount} 项变更</strong>
                      <div>
                        <button
                          type="button"
                          onClick={async () => {
                            const ok = await executeTurnUndo(message.turnUndoId as string);
                            useAgentCapsuleStore.getState().clearTurnUndoOnMessage(message.id);
                            if (ok) {
                              pushNotice(`已撤销本轮 ${message.turnUndoCount ?? 0} 项操作`, "quiet");
                              flashToast("已整轮撤销");
                            }
                          }}
                        >
                          ↩ 撤销本轮全部
                        </button>
                      </div>
                    </div>
                  ) : null}
                </article>
              ))
            )}
          </div>
        </div>
      ) : null}

      {modelMenuOpen && !workingMini ? (
        <div id="heming-capsule-models" className="v2-capsule-model-menu" role="listbox" aria-label="快速选择模型">
          <div className="v2-capsule-model-menu-head">
            <span>对话模型</span>
            <div className="v2-capsule-model-menu-actions">
              <button
                type="button"
                disabled={modelsLoading}
                onClick={() => {
                  setModelsLoading(true);
                  void refreshCatalog().finally(() => setModelsLoading(false));
                }}
              >
                {modelsLoading ? "刷新中…" : "刷新"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setModelMenuOpen(false);
                  openModal("model");
                }}
              >
                模型设置…
              </button>
            </div>
          </div>
          {profiles.length === 0 ? (
            <p className="v2-capsule-model-empty">暂无可用模型，请先在「API 设置」中配置接口。</p>
          ) : (
            <div className="v2-capsule-model-list">
              {groupProfilesByVendor(profiles).map((group) => (
                <div key={group.vendor} role="group" aria-label={group.vendor}>
                  <div
                    style={{
                      fontSize: 10.5,
                      fontWeight: 600,
                      letterSpacing: "0.08em",
                      opacity: 0.62,
                      padding: "6px 10px 3px",
                    }}
                  >
                    {group.vendor}
                  </div>
                  {group.items.map((profile) => {
                    const selected = activeModelProfile?.id === profile.id;
                    return (
                      <button
                        key={profile.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={`v2-capsule-model-item${selected ? " is-selected" : ""}`}
                        style={{ paddingLeft: 18 }}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          setBinding(CAPSULE_MODEL_AGENT_ID, profile.id);
                          setModelMenuOpen(false);
                          flashToast(`已切换模型：${group.vendor} / ${profile.label}`);
                        }}
                      >
                        <span className="v2-capsule-model-item-name">{profile.label}</span>
                        {selected ? <span className="v2-capsule-model-item-dot" aria-hidden="true" /> : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      <div className={capsuleClass} data-agent-capsule-dropzone="true">
        <button
          type="button"
          className="v2-capsule-seal"
          aria-label={working ? "查看执行历史，双击开始新对话" : "查看聊天记录，双击开始新对话"}
          title="单击查看聊天记录 · 双击开始新对话"
          onClick={handleSealClick}
        >
          <span className="v2-capsule-seal-core" aria-hidden="true" />
        </button>

        {workingMini ? (
          <div className="v2-capsule-working">
            <span className="v2-capsule-pulse" aria-hidden="true" />
            <span>{workingStep || "正在处理…"}</span>
            <button type="button" onClick={() => setSheetOpen(true)}>展开</button>
            <button type="button" aria-label="停止执行" onClick={stopWorking}><StopIcon /></button>
          </div>
        ) : (
          <>
            {contextLabel ? (
              <span className="v2-ctx-chip" title={selectedContextNodes.map((node) => node.code).join(" · ")}>
                <span>{contextLabel}</span>
                <button
                  type="button"
                  aria-label="解除卡片上下文"
                  onClick={() => {
                    setPinnedNodeId(null);
                    select(null);
                  }}
                >
                  ×
                </button>
              </span>
            ) : null}

            <input
              ref={inputRef}
              className="v2-capsule-input"
              type="text"
              value={input}
              aria-label="向和鸣描述任务"
              placeholder={
                dropHoverNode
                  ? `松手绑定 ${dropHoverNode.code} 并告诉和鸣要做什么…`
                  : "直接告诉和鸣你想建卡、改卡、贴便签或整理画桌…"
              }
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void submit();
                } else if (event.key === "ArrowUp" && !input && messages.length > 0) {
                  event.preventDefault();
                  setSheetOpen(true);
                }
              }}
            />

            <button
              type="button"
              className={`v2-capsule-model-btn${modelMenuOpen ? " is-open" : ""}`}
              aria-label="切换对话模型"
              aria-haspopup="listbox"
              aria-controls="heming-capsule-models"
              aria-expanded={modelMenuOpen}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setModelMenuOpen((open) => !open)}
              title={activeModelProfile ? `当前模型：${activeModelProfile.label}` : "选择模型"}
            >
              <span>{activeModelProfile?.label ?? "选择模型"}</span>
              <ChevronUpIcon />
            </button>

            {input.trim() ? (
              <button type="button" className="v2-capsule-send" aria-label="发送" onClick={() => void submit()}>
                <SendIcon />
              </button>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
