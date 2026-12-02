import { create } from "zustand";
import type {
  LlmProcessTraceState,
  ProcessStepEntry,
} from "../components/island/PipelineProcessModal.js";

export interface PipelineProgressState {
  stage: string;
  percent: number;
  active: boolean;
  tone?: "normal" | "error";
}

interface PipelineProcessStoreState {
  open: boolean;
  title: string;
  syncing: boolean;
  lastSyncedLabel: string | null;
  progress: PipelineProgressState | null;
  steps: ProcessStepEntry[];
  llmTrace: LlmProcessTraceState | null;

  openWindow: () => void;
  closeWindow: () => void;
  toggleWindow: () => void;
  setSyncing: (syncing: boolean) => void;
  setLastSyncedLabel: (label: string | null) => void;
  startSession: (title: string, openModal?: boolean) => void;
  appendStep: (status: ProcessStepEntry["status"], title: string, detail?: string) => void;
  setProgress: (progress: PipelineProgressState | null) => void;
  setLlmTrace: (
    next:
      | LlmProcessTraceState
      | null
      | ((prev: LlmProcessTraceState | null) => LlmProcessTraceState | null),
  ) => void;
  reset: () => void;
}

export const usePipelineProcessStore = create<PipelineProcessStoreState>((set) => ({
  open: false,
  title: "聊天采集与模型过程",
  syncing: false,
  lastSyncedLabel: null,
  progress: null,
  steps: [],
  llmTrace: null,

  openWindow: () => set({ open: true }),
  closeWindow: () => set({ open: false }),
  toggleWindow: () => set((state) => ({ open: !state.open })),
  setSyncing: (syncing) => set({ syncing }),
  setLastSyncedLabel: (lastSyncedLabel) => set({ lastSyncedLabel }),

  startSession: (title, openModal = true) =>
    set({
      open: openModal,
      title,
      steps: [],
      llmTrace: null,
      progress: null,
    }),

  appendStep: (status, title, detail) =>
    set((state) => {
      const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
      return {
        steps: [
          ...state.steps.map((s) => (s.status === "running" ? { ...s, status: "ok" as const } : s)),
          { id: `step_${Date.now()}_${state.steps.length}`, time, status, title, detail },
        ],
      };
    }),

  setProgress: (progress) => set({ progress }),

  setLlmTrace: (next) =>
    set((state) => ({
      llmTrace: typeof next === "function" ? next(state.llmTrace) : next,
    })),

  reset: () =>
    set({
      open: false,
      title: "聊天采集与模型过程",
      syncing: false,
      lastSyncedLabel: null,
      progress: null,
      steps: [],
      llmTrace: null,
    }),
}));
