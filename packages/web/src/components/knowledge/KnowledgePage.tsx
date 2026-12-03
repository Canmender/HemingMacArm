/**
 * 云端知识库页（一个团队 = 一套云端知识库）：
 *
 * - 仅展示团队云端共享知识库，每个团队仅对应其唯一的云端知识库；
 * - 顶部按团队切换（每个团队仅对应其唯一的云端知识库）；
 * - 选中团队后直接进入文档搜索、分类、只读渲染、行内新建/编辑与画桌卡片联动。
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import type { VaultBridge, VaultStoreApi } from "../../lib/vault/types.js";
import { useTeamKnowledgeStore } from "../../lib/team/teamKnowledgeStore.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { Button } from "../ui/Button.js";
import { EmptyState } from "../ui/EmptyState.js";
import { BookIcon } from "../icons.js";
import { PageShell } from "../layout/PageShell.js";
import { TeamKnowledgeView } from "./TeamKnowledgeView.js";

export type KnowledgeStore = VaultStoreApi & {
  lineOffsetOf?: (rel: string) => number;
  readText?: (rel: string) => Promise<string | null>;
  loadTreeDir?: (rel: string) => Promise<void>;
};

export interface KnowledgePageProps {
  /** 测试保留字段；云端知识库仅展示团队云端共享知识。 */
  store?: KnowledgeStore;
  editorLoader?: unknown;
  bridge?: VaultBridge;
  /** 嵌入左侧知识库抽屉时隐藏外层 PageShell 标题头，避免双页头。 */
  embedded?: boolean;
  /** 外部（抽屉头）触发新建云端文档的递增序号。 */
  composeNonce?: number;
  /** 外部（抽屉头）当前选中团队变更回调。 */
  onActiveTeamChange?: (team: { id: string; name: string } | null) => void;
}

const TEAM_COLORS = ["var(--v2-sage)", "var(--v2-slate)", "var(--v2-amber)", "var(--v2-cinnabar)"] as const;

function teamDotColor(teamId: string): string {
  let hash = 0;
  for (const ch of teamId) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return TEAM_COLORS[hash % TEAM_COLORS.length]!;
}

export function KnowledgePage({
  embedded = false,
  composeNonce = 0,
  onActiveTeamChange,
}: KnowledgePageProps = {}) {
  const knowledgeTeams = useTeamKnowledgeStore((s) => s.teams);
  const loadKnowledgeTeams = useTeamKnowledgeStore((s) => s.loadTeams);
  const blueprintTeamId = useBlueprintStore((s) => s.teamId);
  const localOnly = useBlueprintStore((s) => s.localOnly);

  const [selectedTeamId, setSelectedTeamId] = useState("");

  useEffect(() => {
    void loadKnowledgeTeams();
  }, [loadKnowledgeTeams]);

  const activeTeam = useMemo(() => {
    if (knowledgeTeams.length === 0) return null;
    if (selectedTeamId) {
      const explicit = knowledgeTeams.find((t) => t.id === selectedTeamId);
      if (explicit) return explicit;
    }
    if (!localOnly && blueprintTeamId) {
      const fromBoard = knowledgeTeams.find((t) => t.id === blueprintTeamId);
      if (fromBoard) return fromBoard;
    }
    return knowledgeTeams[0]!;
  }, [blueprintTeamId, knowledgeTeams, localOnly, selectedTeamId]);

  useEffect(() => {
    onActiveTeamChange?.(activeTeam ? { id: activeTeam.id, name: activeTeam.name } : null);
  }, [activeTeam, onActiveTeamChange]);

  const body = activeTeam ? (
    <div className="v2-kb-root" data-testid="cloud-knowledge-root">
      <div className="v2-kb-team-bar" role="tablist" aria-label="切换团队云端知识库">
        {knowledgeTeams.map((team) => {
          const active = team.id === activeTeam.id;
          return (
            <button
              key={team.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`v2-kb-team-pill${active ? " is-active" : ""}`}
              style={{ "--team-accent": teamDotColor(team.id) } as CSSProperties}
              onClick={() => setSelectedTeamId(team.id)}
            >
              <i className="v2-kb-team-dot" aria-hidden="true" />
              <span>{team.name}</span>
            </button>
          );
        })}
        <span className="v2-kb-team-hint">云端知识库 · 一个团队一套共享库</span>
      </div>
      <TeamKnowledgeView
        teamId={activeTeam.id}
        teamName={activeTeam.name}
        composeNonce={composeNonce}
      />
    </div>
  ) : (
    <EmptyState
      className="min-h-0 flex-1"
      icon={<BookIcon width={20} height={20} />}
      title="云端知识库"
      desc="一个团队对应一套云端知识库。加入或创建团队后，即可在这里统一沉淀与检索团队文档。"
      action={
        <Button
          type="button"
          size="md"
          variant="primary"
          onClick={() => useBlueprintStore.getState().openModal("team")}
        >
          创建或加入团队
        </Button>
      }
    />
  );

  if (embedded) return body;

  return (
    <PageShell
      title="云端知识库"
      subtitle={activeTeam ? `${activeTeam.name} · 团队共享云端知识库` : "一个团队一套云端知识库"}
      width="full"
      scroll={false}
    >
      {body}
    </PageShell>
  );
}
