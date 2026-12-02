/**
 * 四个预留浮窗的总入口：只读 `useBlueprintStore().modal`，null 时什么都不挂。
 *
 * 外壳（V2Shell）里放一个 `<V2Modals />` 即可；浮窗的显隐、Esc、遮罩点击、焦点陷阱
 * 与关闭后焦点归还都在 `ModalFrame` 里，这里只负责按 modal 选择内容。
 */
import type { WorkspaceTeam } from "@heming/shared";

import { useBlueprintStore, type V2Modal } from "../../../store/blueprint.js";
import "../../../styles/v2-modals.css";

import { ApiSettingsModal } from "./ApiSettingsModal.js";
import { OpenPlatformModal } from "./OpenPlatformModal.js";
import { SettingsModal } from "./SettingsModal.js";
import { TeamAndFriendsModal } from "./TeamAndFriendsModal.js";

export interface V2ModalsProps {
  /** 覆盖当前团队 id；缺省读图 store 的 teamId。 */
  teamId?: string;
  /** 新建团队成功后交给外壳切团队；不传就只刷新列表。 */
  onSelectTeam?: (team: WorkspaceTeam) => void;
}

const MODAL_TITLES: Record<V2Modal, string> = {
  team: "团队与好友",
  model: "API 设置",
  settings: "设置",
  openPlatform: "开放平台",
};

/** 浮窗标题映射；外壳做无障碍标注或菜单文案时可直接用。 */
export function modalTitle(kind: V2Modal): string {
  return MODAL_TITLES[kind];
}

export function V2Modals({ teamId, onSelectTeam }: V2ModalsProps) {
  const modal = useBlueprintStore((state) => state.modal);
  const closeModal = useBlueprintStore((state) => state.closeModal);

  if (modal === null) return null;

  if (modal === "team") {
    return (
      <TeamAndFriendsModal onClose={closeModal} teamId={teamId} onSelectTeam={onSelectTeam} />
    );
  }
  if (modal === "model") {
    return <ApiSettingsModal onClose={closeModal} />;
  }
  if (modal === "settings") {
    return <SettingsModal onClose={closeModal} />;
  }
  if (modal === "openPlatform") {
    return <OpenPlatformModal onClose={closeModal} teamId={teamId} />;
  }

  return null;
}
