/**
 * 云端协作同步：把本机画桌与偏好快照上传到服务端，便于跨设备与团队成员协作。
 */
import { getApiBase, getToken } from "./api.js";
import { useBlueprintStore } from "../store/blueprint.js";

const LAST_SYNC_KEY = "heming.cloudSync.lastAt";
const AUTO_SYNC_KEY = "heming.cloudSync.auto";

export interface CloudSyncState {
  lastAt: string | null;
  auto: boolean;
}

export interface CloudSyncResult {
  ok: boolean;
  updatedAt: string;
  teamSynced: boolean;
}

function apiUrl(path: string): string {
  const base = getApiBase().replace(/\/+$/, "");
  return base ? `${base}${path}` : path;
}

export function getCloudSyncState(): CloudSyncState {
  if (typeof window === "undefined") return { lastAt: null, auto: true };
  try {
    return {
      lastAt: window.localStorage.getItem(LAST_SYNC_KEY),
      auto: window.localStorage.getItem(AUTO_SYNC_KEY) !== "off",
    };
  } catch {
    return { lastAt: null, auto: true };
  }
}

export function setAutoCloudSync(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (enabled) window.localStorage.removeItem(AUTO_SYNC_KEY);
    else window.localStorage.setItem(AUTO_SYNC_KEY, "off");
  } catch {
    /* 隐私模式下忽略 */
  }
}

export async function uploadLocalDataToCloud(): Promise<CloudSyncResult> {
  const token = getToken();
  if (!token) {
    throw new Error("请先登录账号再上传云端");
  }
  const bp = useBlueprintStore.getState();
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    teamId: bp.teamId || null,
    activeBoardId: bp.activeBoardId || null,
    personalBoards: bp.personalBoards,
    nodes: bp.nodes,
    wires: bp.wires,
    theme: typeof window !== "undefined" ? window.localStorage.getItem("heming.theme") : null,
  };
  const res = await fetch(apiUrl("/api/cloud/sync"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ scope: "workspace", payload }),
  });
  if (!res.ok) {
    throw new Error(`上传失败（${res.status}）`);
  }
  const data = (await res.json()) as CloudSyncResult;
  try {
    window.localStorage.setItem(LAST_SYNC_KEY, data.updatedAt);
  } catch {
    /* 忽略 */
  }
  return data;
}

/**
 * 自动协作同步：画桌/连线变化后防抖上传；联网恢复时也会补一次。
 * 只有用户开启自动同步、且当前已登录时才发请求，失败静默等待下一次变化。
 */
export function startCloudAutoSync(): () => void {
  if (typeof window === "undefined") return () => {};
  let timer: number | null = null;
  let inFlight = false;
  let lastFingerprint = "";

  const schedule = () => {
    if (!getCloudSyncState().auto || !getToken()) return;
    const bp = useBlueprintStore.getState();
    const fingerprint = JSON.stringify({
      teamId: bp.teamId,
      nodes: bp.nodes.map((node) => [node.id, node.title, node.summary, node.status, node.x, node.y, node.meta]),
      wires: bp.wires.map((wire) => [wire.id, wire.fromNode, wire.toNode, wire.meta]),
    });
    if (fingerprint === lastFingerprint) return;
    lastFingerprint = fingerprint;
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      if (!getCloudSyncState().auto || !getToken()) return;
      if (inFlight) {
        schedule();
        return;
      }
      inFlight = true;
      void uploadLocalDataToCloud()
        .catch(() => {
          // 自动同步失败不打扰用户；下一次画桌变化或联网恢复会重试。
        })
        .finally(() => {
          inFlight = false;
        });
    }, 150);
  };

  const unsubscribe = useBlueprintStore.subscribe(schedule);
  window.addEventListener("online", schedule);
  schedule();
  return () => {
    unsubscribe();
    window.removeEventListener("online", schedule);
    if (timer !== null) window.clearTimeout(timer);
  };
}

export async function pullCloudData(): Promise<{ updatedAt: string; payload: Record<string, unknown> } | null> {
  const token = getToken();
  if (!token) return null;
  const res = await fetch(apiUrl("/api/cloud/sync?scope=workspace"), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  return (await res.json()) as { updatedAt: string; payload: Record<string, unknown> } | null;
}
