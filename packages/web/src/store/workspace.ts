import { create } from "zustand";

interface WorkspaceUiState {
  switcherOpen: boolean;
  exposeOpen: boolean;
  setSwitcherOpen: (open: boolean) => void;
  setExposeOpen: (open: boolean) => void;
  resetForTests: () => void;
}

export const useWorkspaceUiStore = create<WorkspaceUiState>()((set) => ({
  switcherOpen: false,
  exposeOpen: false,
  setSwitcherOpen: (switcherOpen) => set({ switcherOpen }),
  setExposeOpen: (exposeOpen) => set({ exposeOpen }),
  resetForTests: () => set({ switcherOpen: false, exposeOpen: false }),
}));
