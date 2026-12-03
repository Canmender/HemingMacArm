/**
 * 用户自定义身份与大模型提示词配置：
 * - 供用户在日程面板或全局设置中填写自己的姓名、身份、职称/职务及自定义补充说明；
 * - 持久化于 localStorage，在调用日程识别、截屏识屏、工作流智能体等大模型接口时随系统提示词一并注入，
 *   帮助大模型准确判断消息是否针对用户本人、是否需要报名，或属于用户指派给他人执行的事项。
 */

import { create } from "zustand";

export interface UserAiProfile {
  /** 用户姓名或群聊中常用称呼/昵称（如：张三、张老师）。 */
  name: string;
  /** 用户身份/角色（如：在校大学生、班长、科研助理、项目负责人）。 */
  identity: string;
  /** 职称或职务（如：学习委员、副教授、高级工程师、部门主管）。 */
  jobTitle: string;
  /** 额外自定义提示词（如判断规则、需要转发/指派他人的分工说明、特殊关注群等）。 */
  customPrompt: string;
}

export const EMPTY_USER_AI_PROFILE: UserAiProfile = {
  name: "",
  identity: "",
  jobTitle: "",
  customPrompt: "",
};

const STORAGE_KEY = "heming.userAiProfile.v1";

function sanitizeProfile(raw: Partial<UserAiProfile> | null | undefined): UserAiProfile {
  return {
    name: typeof raw?.name === "string" ? raw.name.trim().slice(0, 60) : "",
    identity: typeof raw?.identity === "string" ? raw.identity.trim().slice(0, 100) : "",
    jobTitle: typeof raw?.jobTitle === "string" ? raw.jobTitle.trim().slice(0, 100) : "",
    customPrompt: typeof raw?.customPrompt === "string" ? raw.customPrompt.trim().slice(0, 1200) : "",
  };
}

function loadProfile(): UserAiProfile {
  if (typeof window === "undefined") return { ...EMPTY_USER_AI_PROFILE };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...EMPTY_USER_AI_PROFILE };
    const parsed = JSON.parse(raw) as Partial<UserAiProfile>;
    return sanitizeProfile(parsed);
  } catch {
    return { ...EMPTY_USER_AI_PROFILE };
  }
}

function saveProfile(profile: UserAiProfile): void {
  if (typeof window === "undefined") return;
  try {
    if (!hasUserAiProfile(profile)) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(profile));
    }
  } catch {
    /* 忽略隐私模式或配额受限 */
  }
}

export function hasUserAiProfile(profile?: Partial<UserAiProfile> | null): boolean {
  if (!profile) return false;
  return Boolean(
    profile.name?.trim() ||
      profile.identity?.trim() ||
      profile.jobTitle?.trim() ||
      profile.customPrompt?.trim(),
  );
}

/** 将用户自定义身份与提示词格式化为可拼接到系统提示词中的结构化段落；未配置时返回空字符串。 */
export function formatUserAiProfilePrompt(profile?: Partial<UserAiProfile> | null): string {
  if (!hasUserAiProfile(profile)) return "";
  const clean = sanitizeProfile(profile);
  const lines: string[] = ["【用户自定义身份与判断背景（高优先级参考）】"];
  if (clean.name) lines.push(`- 姓名/常用称呼：${clean.name}`);
  if (clean.identity) lines.push(`- 身份/角色：${clean.identity}`);
  if (clean.jobTitle) lines.push(`- 职称/职务：${clean.jobTitle}`);
  if (clean.customPrompt) lines.push(`- 自定义补充说明：${clean.customPrompt}`);
  lines.push(
    "- 请结合以上身份信息判断每条日程/待办与「我」的关系：区分是本人亲自执行（self）、需决定是否报名/可选参加（signup），还是由我转发/组织/指派他人执行（delegate）。",
  );
  return lines.join("\n");
}

export interface UserProfileStoreState {
  profile: UserAiProfile;
  updateProfile: (patch: Partial<UserAiProfile>) => void;
  resetProfile: () => void;
}

export const useUserProfileStore = create<UserProfileStoreState>((set, get) => ({
  profile: loadProfile(),

  updateProfile(patch) {
    const next = sanitizeProfile({ ...get().profile, ...patch });
    saveProfile(next);
    set({ profile: next });
  },

  resetProfile() {
    const empty = { ...EMPTY_USER_AI_PROFILE };
    saveProfile(empty);
    set({ profile: empty });
  },
}));
