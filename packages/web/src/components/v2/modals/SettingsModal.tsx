/**
 * 「设置」浮窗：账号、主题、灵动岛、启动提示音。
 * 数据默认存于安装目录，云端默认全量毫秒级同步，无需在此暴露存储与同步配置。
 */
import { useState } from "react";

import { BOOT_SOUND_KEY } from "../../BootWave.js";
import { ThemeModeCard } from "../../settings/ThemeModeCard.js";
import { IslandSettingsCard } from "../../settings/IslandSettingsCard.js";
import { useAuthStore } from "../../../store/auth.js";
import { ModalFrame } from "./ModalFrame.js";

export interface SettingsModalProps {
  onClose: () => void;
}

/** 启动提示音：设置页读的是同一把 localStorage 钥匙，缺省为开。 */
function readBootSound(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(BOOT_SOUND_KEY) !== "off";
  } catch {
    return true;
  }
}

export function SettingsModal({ onClose }: SettingsModalProps) {
  const [bootSound, setBootSound] = useState<boolean>(() => readBootSound());
  const user = useAuthStore((state) => state.user);
  const logout = useAuthStore((state) => state.logout);

  const toggleBootSound = () => {
    const next = !bootSound;
    setBootSound(next);
    try {
      if (next) window.localStorage.removeItem(BOOT_SOUND_KEY);
      else window.localStorage.setItem(BOOT_SOUND_KEY, "off");
    } catch {
      // 隐私模式写不了盘：这次会话内仍然按刚选的状态生效。
    }
  };

  return (
    <ModalFrame
      eyebrow="设置"
      title="设置"
      onClose={onClose}
    >
      <section className="vm-section" aria-labelledby="vm-account-heading">
        <div className="vm-section__head">
          <h3 id="vm-account-heading" className="vm-section__title">账号</h3>
        </div>
        <div className="vm-card vm-card--flat vm-inline">
          <span className="vm-row__main">
            <span className="vm-name">{user?.displayName ?? "未登录"}</span>
            <span className="vm-meta">{user?.username ?? ""}</span>
          </span>
          <button type="button" className="vm-btn" onClick={logout} disabled={!user}>
            退出登录
          </button>
        </div>
      </section>

      <ThemeModeCard />
      <IslandSettingsCard />

      <section className="vm-section" aria-labelledby="vm-sound-heading">
        <div className="vm-section__head">
          <h3 id="vm-sound-heading" className="vm-section__title">
            启动提示音
          </h3>
        </div>
        <div className="vm-card vm-card--flat vm-inline">
          <button
            type="button"
            role="switch"
            aria-checked={bootSound}
            aria-label="启动时播放提示音"
            className="vm-btn vm-btn--small"
            onClick={toggleBootSound}
          >
            {bootSound ? "已开启" : "已关闭"}
          </button>
        </div>
      </section>

      <div className="vm-foot">
        <button type="button" className="vm-btn" onClick={onClose}>
          关闭
        </button>
      </div>
    </ModalFrame>
  );
}
