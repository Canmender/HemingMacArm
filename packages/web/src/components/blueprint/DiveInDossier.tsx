/**
 * 精装双页卷宗：左页工程记录（时间选择器），右页想法便签墙。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PIN_TYPE_LABEL } from "../../lib/v2Contract.js";
import type { BlueprintNodeDTO } from "../../lib/v2Contract.js";
import { KIND_LABEL, wiresTouchingNode } from "../../lib/blueprint/derive.js";
import { CARD_COLORS, getCardColor, type CardColor } from "../../lib/blueprint/cardColors.js";
import {
  isTodoCard,
  parseStickyNotes as parseStickyNotesMeta,
  type StickyColor,
  type StickyNote,
} from "../../lib/blueprint/stickyNotes.js";
import { isResourceCard } from "../../lib/blueprint/resources.js";
import { useAuthStore } from "../../store/auth.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useModalA11y } from "../useModalA11y.js";

export interface DiveInDossierProps {
  node: BlueprintNodeDTO;
}

export type { StickyColor, StickyNote };

interface OwnerEntry {
  userId: string;
  displayName: string;
}

const STICKY_COLORS: readonly { id: StickyColor; label: string }[] = [
  { id: "butter", label: "鹅黄" },
  { id: "peach", label: "珊瑚粉" },
  { id: "mint", label: "薄荷绿" },
  { id: "sky", label: "晴空蓝" },
  { id: "lilac", label: "丁香紫" },
];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toDatetimeLocalValue(raw: string | undefined): string {
  if (!raw) return "";
  const normalized = raw.trim().replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(normalized)) {
    return normalized.slice(0, 16);
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return "";
  const d = new Date(parsed);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatDueLabel(datetimeLocal: string): string {
  if (!datetimeLocal) return "";
  return datetimeLocal.replace("T", " ").slice(0, 16);
}

function quickDueValue(preset: "today" | "tomorrow" | "friday"): string {
  const now = new Date();
  const target = new Date(now);
  if (preset === "tomorrow") {
    target.setDate(now.getDate() + 1);
  } else if (preset === "friday") {
    const day = now.getDay();
    const diff = (5 - day + 7) % 7 || 7;
    target.setDate(now.getDate() + diff);
  }
  return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}T18:00`;
}

function parseOwners(node: BlueprintNodeDTO): OwnerEntry[] {
  const raw = node.meta?.ownerIdsJson;
  if (typeof raw === "string" && raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const list = parsed.filter((item): item is OwnerEntry =>
          Boolean(item && typeof item.userId === "string" && typeof item.displayName === "string"),
        );
        if (list.length > 0) return list;
      }
    } catch {
      /* 忽略异常 JSON */
    }
  }
  if (node.ownerId && node.ownerName && node.ownerName !== "待认领") {
    return [{ userId: node.ownerId, displayName: node.ownerName }];
  }
  return [];
}

function parseStickyNotes(node: BlueprintNodeDTO): StickyNote[] {
  return parseStickyNotesMeta(node.meta);
}

export function DiveInDossier({ node }: DiveInDossierProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const todoCard = isTodoCard(node);
  const resourceCard = isResourceCard(node);

  const [title, setTitle] = useState(node.title);
  const [summary, setSummary] = useState(node.summary);
  const [cardColor, setCardColor] = useState<CardColor>(() => getCardColor(node));
  const [selectedOwners, setSelectedOwners] = useState<OwnerEntry[]>(() => parseOwners(node));
  const [dueInput, setDueInput] = useState<string>(() => toDatetimeLocalValue(node.dueLabel));
  const [saveState, setSaveState] = useState<"idle" | "saved" | "error">("idle");

  const [stickyNotes, setStickyNotes] = useState<StickyNote[]>(() => parseStickyNotes(node));
  const [noteDraft, setNoteDraft] = useState("");
  const [noteColor, setNoteColor] = useState<StickyColor>("butter");

  const nodes = useBlueprintStore((state) => state.nodes);
  const wires = useBlueprintStore((state) => state.wires);
  const members = useBlueprintStore((state) => state.members);
  const authUser = useAuthStore((state) => state.user);

  const nodeMap = useMemo(() => new Map(nodes.map((entry) => [entry.id, entry])), [nodes]);
  const edges = useMemo(() => wiresTouchingNode(wires, node.id), [wires, node.id]);

  const availableOwners = useMemo(() => {
    const map = new Map<string, OwnerEntry>();
    for (const member of members) {
      map.set(member.userId, { userId: member.userId, displayName: member.displayName });
    }
    if (map.size === 0 && authUser) {
      map.set(authUser.id, { userId: authUser.id, displayName: authUser.displayName });
    }
    for (const owner of selectedOwners) {
      if (!map.has(owner.userId)) map.set(owner.userId, owner);
    }
    return [...map.values()];
  }, [authUser, members, selectedOwners]);

  useEffect(() => {
    setStickyNotes(parseStickyNotes(node));
  }, [node.id, node.meta?.stickyNotesJson]);

  useModalA11y(panelRef, () => useBlueprintStore.getState().closeDossier(), {
    closeOnEscape: true,
    autoFocus: true,
    blockBackground: true,
  });

  useLayoutEffect(() => {
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const panel = panelRef.current;
    const card = document.querySelector<HTMLElement>(`[data-node-id="${node.id}"]`);
    if (!panel || !card) return;
    const panelRect = panel.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    if (panelRect.width <= 0 || cardRect.width <= 0) return;
    const dx = cardRect.left + cardRect.width / 2 - (panelRect.left + panelRect.width / 2);
    const dy = cardRect.top + cardRect.height / 2 - (panelRect.top + panelRect.height / 2);
    panel.animate(
      [
        {
          transform: `translate(${dx}px, ${dy}px) scale(${cardRect.width / panelRect.width}, ${cardRect.height / panelRect.height})`,
          opacity: 0.45,
          borderRadius: "12px",
        },
        { transform: "translate(0, 0) scale(1)", opacity: 1, borderRadius: "20px" },
      ],
      { duration: 280, easing: "cubic-bezier(0.22, 0.61, 0.36, 1)" },
    );
  }, [node.id]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      titleRef.current?.focus();
      titleRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [node.id]);

  const toggleOwner = (owner: OwnerEntry) => {
    setSaveState("idle");
    setSelectedOwners((prev) =>
      prev.some((item) => item.userId === owner.userId)
        ? prev.filter((item) => item.userId !== owner.userId)
        : [...prev, owner],
    );
  };

  const saveCard = async () => {
    const nextTitle = title.trim();
    if (!nextTitle) {
      setSaveState("error");
      return;
    }
    const primaryOwner = selectedOwners[0] ?? null;
    const ownerName = selectedOwners.map((item) => item.displayName).join("、") || "待认领";
    const nextDue = formatDueLabel(dueInput);
    const nextMeta: Record<string, string | number | boolean> = {
      ...(node.meta ?? {}),
      ownerIdsJson: JSON.stringify(selectedOwners),
    };
    if (resourceCard) delete nextMeta.cardColor;
    else nextMeta.cardColor = cardColor;
    delete nextMeta.path;
    const saved = await useBlueprintStore.getState().updateNode(node.id, {
      title: nextTitle,
      summary: summary.trim(),
      ownerId: primaryOwner ? primaryOwner.userId : null,
      ownerName,
      ...(todoCard ? { dueLabel: nextDue } : {}),
      meta: nextMeta,
    });
    setSaveState(saved ? "saved" : "error");
  };

  const persistStickyNotes = async (nextNotes: StickyNote[]) => {
    setStickyNotes(nextNotes);
    await useBlueprintStore.getState().updateNode(node.id, {
      meta: { ...(node.meta ?? {}), stickyNotesJson: JSON.stringify(nextNotes) },
    });
  };

  const addStickyNote = () => {
    const text = noteDraft.trim();
    if (!text) return;
    const nextNote: StickyNote = {
      id: `sticky-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      text,
      color: noteColor,
      createdAt: Date.now(),
    };
    setNoteDraft("");
    void persistStickyNotes([nextNote, ...stickyNotes]);
  };

  const updateStickyText = (id: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) {
      void persistStickyNotes(stickyNotes.filter((item) => item.id !== id));
      return;
    }
    void persistStickyNotes(
      stickyNotes.map((item) => (item.id === id ? { ...item, text: trimmed } : item)),
    );
  };

  const cycleStickyColor = (id: string) => {
    void persistStickyNotes(
      stickyNotes.map((item) => {
        if (item.id !== id) return item;
        const idx = STICKY_COLORS.findIndex((c) => c.id === item.color);
        const next = STICKY_COLORS[(idx + 1) % STICKY_COLORS.length]?.id ?? "butter";
        return { ...item, color: next };
      }),
    );
  };

  const removeStickyNote = (id: string) => {
    void persistStickyNotes(stickyNotes.filter((item) => item.id !== id));
  };

  const edgeText = (wireId: string): string => {
    const wire = edges.find((entry) => entry.id === wireId);
    if (!wire) return "";
    const outgoing = wire.fromNode === node.id;
    const other = nodeMap.get(outgoing ? wire.toNode : wire.fromNode);
    const label = PIN_TYPE_LABEL[wire.type];
    return `${outgoing ? "去向" : "来自"} ${other?.title ?? "已删掉的卡"} · ${label}`;
  };

  return (
    <div className="bp-dossier-backdrop">
      <div
        ref={panelRef}
        className="bp-dossier"
        data-testid="dossier"
        role="dialog"
        aria-modal="true"
        aria-label={`${node.code} ${node.title} 的工坊卷宗`}
      >
        <button
          type="button"
          className="bp-dossier-close"
          aria-label="收起卷宗回到画桌"
          onClick={() => useBlueprintStore.getState().closeDossier()}
        >
          收起
        </button>

        {/* 左页：工程记录 */}
        <section className="bp-dossier-page bp-dossier-page--left" aria-label="工程记录">
          <p className="bp-dossier-eyebrow">工程记录</p>
          <p className="bp-dossier-code">
            {node.code} · {KIND_LABEL[node.kind]}
          </p>

          <form
            className="bp-dossier-editor"
            data-testid="dossier-editor"
            onSubmit={(event) => {
              event.preventDefault();
              void saveCard();
            }}
          >
            <label className="bp-field bp-field--wide">
              <span>标题</span>
              <input
                ref={titleRef}
                value={title}
                maxLength={120}
                onChange={(event) => {
                  setTitle(event.target.value);
                  setSaveState("idle");
                }}
              />
            </label>
            <label className="bp-field bp-field--wide">
              <span>摘要</span>
              <textarea
                value={summary}
                maxLength={120}
                rows={3}
                onChange={(event) => {
                  setSummary(event.target.value);
                  setSaveState("idle");
                }}
              />
            </label>
            {!resourceCard ? (
              <div className="bp-field bp-field--wide">
                <span>卡片颜色</span>
                <div className="bp-card-color-picker" role="radiogroup" aria-label="卡片颜色">
                  {CARD_COLORS.map((color) => (
                    <button
                      key={color.id}
                      type="button"
                      role="radio"
                      aria-checked={cardColor === color.id}
                      aria-label={color.label}
                      className={`bp-card-color-option bp-card-color-option--${color.id}${cardColor === color.id ? " is-active" : ""}`}
                      onClick={() => {
                        setCardColor(color.id);
                        setSaveState("idle");
                      }}
                    >
                      <span aria-hidden="true" />
                      <small>{color.label}</small>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            {todoCard ? (
              <div className="bp-field">
                <span>截止时间</span>
                <input
                  type="datetime-local"
                  aria-label="截止时间"
                  value={dueInput}
                  onChange={(event) => {
                    setDueInput(event.target.value);
                    setSaveState("idle");
                  }}
                />
                <div className="bp-due-presets">
                  <button type="button" onClick={() => { setDueInput(quickDueValue("today")); setSaveState("idle"); }}>
                    今天 18:00
                  </button>
                  <button type="button" onClick={() => { setDueInput(quickDueValue("tomorrow")); setSaveState("idle"); }}>
                    明天 18:00
                  </button>
                  <button type="button" onClick={() => { setDueInput(quickDueValue("friday")); setSaveState("idle"); }}>
                    本周五
                  </button>
                  {dueInput ? (
                    <button type="button" onClick={() => { setDueInput(""); setSaveState("idle"); }}>
                      清除
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="bp-dossier-save-row">
              <button type="submit" className="bp-dossier-save" disabled={title.trim().length === 0}>
                保存
              </button>
              <span className="bp-dossier-save-state" role="status">
                {saveState === "saved" ? "已保存" : saveState === "error" ? "保存失败" : ""}
              </span>
            </div>
          </form>

          {node.nudgeCount && node.nudgeCount > 0 ? (
            <p className="bp-dossier-record-foot">已催 {node.nudgeCount} 次</p>
          ) : null}

          <div className="bp-dossier-section">
            <h3 className="bp-dossier-section-title">上下游连线</h3>
            {edges.length === 0 ? (
              <p className="bp-empty-line">暂无</p>
            ) : (
              <ul className="bp-wire-list">
                {edges.map((wire) => (
                  <li key={wire.id} className={`bp-wire-entry bp-wire-entry--${wire.type}`}>
                    {edgeText(wire.id)}
                  </li>
                ))}
              </ul>
            )}
          </div>

        </section>

        {/* 右页：便签纸想法墙 */}
        <section className="bp-dossier-page bp-dossier-page--right" aria-label="想法便签">
          <div className="bp-sticky-header">
            <p className="bp-dossier-eyebrow">便签墙</p>
            <span className="bp-sticky-count">{stickyNotes.length} 张便签</span>
          </div>

          <div className="bp-sticky-composer">
            <div className="bp-sticky-swatches" role="radiogroup" aria-label="便签纸颜色">
              {STICKY_COLORS.map((swatch) => (
                <button
                  key={swatch.id}
                  type="button"
                  role="radio"
                  aria-checked={noteColor === swatch.id}
                  aria-label={swatch.label}
                  className={`bp-sticky-swatch bp-sticky-swatch--${swatch.id}${noteColor === swatch.id ? " is-active" : ""}`}
                  onClick={() => setNoteColor(swatch.id)}
                />
              ))}
            </div>
            <textarea
              className="bp-sticky-input"
              rows={2}
              value={noteDraft}
              placeholder="贴一张便签，快捷记下想法、灵感或待办…"
              aria-label="写一张便签"
              onChange={(event) => setNoteDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  addStickyNote();
                }
              }}
            />
            <div className="bp-sticky-composer-foot">
              <small>Enter 贴上 · Shift+Enter 换行</small>
              <button
                type="button"
                className="bp-sticky-post"
                disabled={noteDraft.trim().length === 0}
                onClick={addStickyNote}
              >
                贴上便签
              </button>
            </div>
          </div>

          {stickyNotes.length === 0 ? (
            <div className="bp-sticky-empty">
              <p>还没有便签</p>
              <small>选一张便签纸颜色，随手贴下你的第一个想法</small>
            </div>
          ) : (
            <div className="bp-sticky-grid" role="list" aria-label="已贴便签">
              {stickyNotes.map((item, idx) => (
                <article
                  key={item.id}
                  role="listitem"
                  className={`bp-sticky-note bp-sticky-note--${item.color}`}
                  data-tilt={idx % 2 === 0 ? "left" : "right"}
                >
                  <div className="bp-sticky-note-top">
                    <button
                      type="button"
                      className="bp-sticky-color-btn"
                      aria-label="切换便签颜色"
                      title="换个颜色"
                      onClick={() => cycleStickyColor(item.id)}
                    />
                    <span className="bp-sticky-time">
                      {new Date(item.createdAt).toLocaleString("zh-CN", {
                        month: "numeric",
                        day: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                    <button
                      type="button"
                      className="bp-sticky-del"
                      aria-label="撕掉这张便签"
                      title="撕掉便签"
                      onClick={() => removeStickyNote(item.id)}
                    >
                      ×
                    </button>
                  </div>
                  <textarea
                    className="bp-sticky-note-body"
                    defaultValue={item.text}
                    aria-label="编辑便签内容"
                    rows={3}
                    onBlur={(event) => {
                      if (event.target.value.trim() !== item.text) {
                        updateStickyText(item.id, event.target.value);
                      }
                    }}
                  />
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
