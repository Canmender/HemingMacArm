import { useState } from "react";
import { ProviderBrandMark } from "./ProviderBrandMark.js";

export interface AvatarUser {
  displayName: string;
  avatar?: string;
}

/**
 * 头像（全站统一）：
 * - `variant="neutral"`（默认，传 `user`）：有 avatar → 圆形 <img>（object-cover），
 *   加载失败（onError）回退首字；无 avatar → 浅灰圆底首字。**真人/用户**用这一支。
 * - `variant="color"`（传 `name`）：模型 / Agent / 厂商 / 工具的身份标记。
 *   UPG-MODEL-BADGE-001：原先这里是「高饱和实心圆 + 白色大写首字母」
 *   （`--avatar-1..6` 哈希取色），已知品牌（Claude / ChatGPT / Gemini / DeepSeek…）
 *   一页并排五六颗彩球，既认不出品牌也吃光「单一朱砂强调色」的预算。
 *   现在整体交给 `<ProviderBrandMark>`：统一 `.ic-tile` 瓷片，已知品牌显示品牌缩写、
 *   未知来源显示 `PlugIcon`，底色只留墨色 7%/10% 一档，不再有彩球。
 *
 * `model/Avatar.tsx` 兼容层已删除（UPG-MODEL-BADGE-001 的清理项），model/* 直接从这里导入。
 */
export function Avatar({
  user,
  name,
  variant,
  size = 28,
  className = "",
  title,
}: {
  user?: AvatarUser;
  name?: string;
  variant?: "neutral" | "color";
  /** 15/22 用于会话标签与聊天气泡；24 用于链路节点；26+ 用于常规卡片。 */
  size?: 15 | 22 | 24 | 26 | 28 | 29 | 32 | 38 | 40;
  className?: string;
  title?: string;
}) {
  // Hook 必须无条件调用：放在 color 分支之后会让同一个组件在不同 props 下
  // 调用不同数量的 hook，React 会直接报错（Rules of Hooks）。
  const [failed, setFailed] = useState(false);
  const mode = variant ?? (user ? "neutral" : "color");

  if (mode === "color") {
    const label = (name ?? user?.displayName ?? "?").trim() || "?";
    return <ProviderBrandMark brand={label} size={size} className={className} title={title} />;
  }

  const u = user ?? { displayName: name ?? "?" };
  const initial = u.displayName.trim().charAt(0) || "?";
  const fontSize = size >= 38 ? 15 : size >= 32 ? 14 : size >= 26 ? 12 : 11;

  if (u.avatar && !failed) {
    return (
      <img
        src={u.avatar}
        alt=""
        style={{ width: size, height: size }}
        className={`shrink-0 rounded-full object-cover ${className}`}
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <span
      style={{ width: size, height: size, fontSize }}
      className={`flex shrink-0 items-center justify-center rounded-full bg-subtle-4 font-medium text-body ${className}`}
    >
      {initial}
    </span>
  );
}
