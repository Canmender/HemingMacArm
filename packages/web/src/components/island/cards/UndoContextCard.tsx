/**
 * Expanded 卡片的「本轮改动可撤回」视图（文档 §4.4 场景五）。
 *
 * 与 `TurnUndoBar` 共用同一套 `file_undo` 状态机（见 `lib/island/undo.ts`），
 * 逐文件撤回 + 全部撤回；12s 内有效，过期后活动自然消失（真正还在的改动仍可在
 * 输入区上方的撤回条里处理）。
 */
import type { IslandTurnUndoActivity } from "../../../lib/island/types.js";

const MAX_VISIBLE_PATHS = 6;

export interface UndoContextCardProps {
  activity: IslandTurnUndoActivity;
  /** 正在撤回的文件（一次一个），用于禁用按钮与显示进度。 */
  busyPath?: string | null;
  onUndoAll: () => void;
  onUndoOne: (path: string) => void;
}

export function UndoContextCard({ activity, busyPath = null, onUndoAll, onUndoOne }: UndoContextCardProps) {
  const visible = activity.paths.slice(0, MAX_VISIBLE_PATHS);
  const hidden = activity.paths.length - visible.length;
  const busy = busyPath !== null;

  return (
    <div className="island-card">
      <p className="island-meta">本轮修改了 {activity.paths.length} 个文件 · 可撤回</p>
      <ul className="island-path-list">
        {visible.map((path) => {
          const name = path.split(/[\\/]/).pop() ?? path;
          const isBusy = busyPath === path;
          return (
            <li key={path} className="island-path-row">
              <span className="island-path-name island-mono" title={path}>
                {name}
              </span>
              <button
                type="button"
                className="island-btn island-btn--ghost"
                disabled={busy}
                aria-label={`撤回 ${name}`}
                onClick={() => onUndoOne(path)}
              >
                {isBusy ? "撤回中…" : "撤回"}
              </button>
            </li>
          );
        })}
      </ul>
      {hidden > 0 ? <p className="island-meta">还有 {hidden} 个文件，去会话里查看完整清单</p> : null}
      <div className="island-decide">
        <button type="button" className="island-btn island-btn--primary" disabled={busy} onClick={onUndoAll}>
          {busy ? "撤回中…" : `全部撤回（${activity.paths.length}）`}
        </button>
      </div>
      <p className="island-note">
        撤回只覆盖本轮写入前的备份，且每份备份只能用一次；已经保存过的旧版本无法再撤销。
      </p>
    </div>
  );
}
