/**
 * 团队与好友浮窗：建队、搜人加好友、处理申请、邀请入队、删好友。
 * 契约里的好友只用来找人，所以这里不测任何消息能力。
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { WorkspaceTeam, TeamWorkspaceSnapshot } from "@heming/shared";

vi.mock("../../../lib/api.js", () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.name = "ApiError";
    }
  },
  fetchWorkspaceTeams: vi.fn(),
  fetchWorkspaceTeam: vi.fn(),
  createWorkspaceTeam: vi.fn(),
  updateWorkspaceMemberRole: vi.fn(),
  login: vi.fn(),
  fetchMe: vi.fn(),
  updateProfile: vi.fn(),
  setToken: vi.fn(),
  getToken: vi.fn(() => null),
  setOnUnauthorized: vi.fn(),
}));

vi.mock("../../../lib/v2Api.js", () => ({
  LOCAL_TEAM_ID: "local-desk",
  friendsApi: {
    search: vi.fn(),
    request: vi.fn(),
    requests: vi.fn(),
    review: vi.fn(),
    list: vi.fn(),
    remove: vi.fn(),
    inviteToTeam: vi.fn(),
  },
}));

import {
  createWorkspaceTeam,
  fetchWorkspaceTeam,
  fetchWorkspaceTeams,
  updateWorkspaceMemberRole,
} from "../../../lib/api.js";
import { friendsApi } from "../../../lib/v2Api.js";
import { useAuthStore } from "../../../store/auth.js";
import { useBlueprintStore } from "../../../store/blueprint.js";
import { TeamAndFriendsModal } from "./TeamAndFriendsModal.js";

const team: WorkspaceTeam = {
  id: "team-1",
  name: "周三晚班",
  goal: "把登录改造收尾",
  ownerId: "u-owner",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};

const friend = {
  userId: "f1",
  username: "ali",
  displayName: "阿里",
  online: true,
  sharedTeamCount: 2,
};

const stranger = { id: "u2", username: "bo", displayName: "小博" };

const incomingRequest = {
  id: "r1",
  fromUserId: "u9",
  fromDisplayName: "小林",
  toUserId: "me",
  toDisplayName: "我",
  note: "一起画登录",
  status: "pending" as const,
  createdAt: "2026-01-02T03:04:05.000Z",
};

const secondRequest = {
  id: "r2",
  fromUserId: "u8",
  fromDisplayName: "阿岚",
  toUserId: "me",
  toDisplayName: "我",
  status: "pending" as const,
  createdAt: "2026-01-03T03:04:05.000Z",
};

function snapshot(teamValue: WorkspaceTeam, members: number): TeamWorkspaceSnapshot {
  return {
    team: teamValue,
    members: Array.from({ length: members }, (_, index) => ({
      user: index === 0
        ? { id: teamValue.ownerId, username: "owner", displayName: "所有者" }
        : { id: `u-${index}`, username: `user${index}`, displayName: `成员${index}` },
      role: index === 0 ? "owner" as const : "member" as const,
      joinedAt: "2026-01-02T00:00:00.000Z",
      online: index < 2,
    })),
    plans: [],
    tasks: [],
  } as unknown as TeamWorkspaceSnapshot;
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({
    user: { id: team.ownerId, username: "owner", displayName: "所有者" },
    token: "test-token",
    status: "authed",
  });
  useBlueprintStore.setState({ teamId: team.id });
  (fetchWorkspaceTeams as Mock).mockResolvedValue({ teams: [team] });
  (fetchWorkspaceTeam as Mock).mockResolvedValue(snapshot(team, 3));
  (friendsApi.list as Mock).mockResolvedValue({ friends: [friend] });
  (friendsApi.requests as Mock).mockResolvedValue({ incoming: [], outgoing: [] });
  (friendsApi.search as Mock).mockResolvedValue({ users: [stranger] });
  (friendsApi.request as Mock).mockResolvedValue({ request: incomingRequest });
  (friendsApi.review as Mock).mockResolvedValue({ ok: true });
  (friendsApi.remove as Mock).mockResolvedValue({ ok: true });
  (friendsApi.inviteToTeam as Mock).mockResolvedValue({ ok: true, member: {} });
  (createWorkspaceTeam as Mock).mockResolvedValue(snapshot(team, 1));
  (updateWorkspaceMemberRole as Mock).mockResolvedValue({
    ...snapshot(team, 3),
    members: snapshot(team, 3).members.map((member) => member.user.id === "u-1"
      ? { ...member, role: "manager" as const }
      : member),
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("TeamAndFriendsModal", () => {
  it("加载后列出团队（队名/目标/成员数）与好友（在线、同队数）", async () => {
    render(<TeamAndFriendsModal onClose={() => {}} />);

    const teamList = screen.getByRole("list", { name: "团队列表" });
    expect(await within(teamList).findByText("周三晚班")).toBeInTheDocument();
    expect(within(teamList).getByText("把登录改造收尾")).toBeInTheDocument();
    expect(await within(teamList).findByText("3 位成员")).toBeInTheDocument();

    const friendList = screen.getByRole("list", { name: "好友列表" });
    expect(await within(friendList).findByText("阿里")).toBeInTheDocument();
    expect(within(friendList).getByText(/同队 2 个/)).toBeInTheDocument();
    expect(within(friendList).getByRole("img", { name: "在线" })).toBeInTheDocument();
  });

  it("回车搜索 → 加好友 → 发申请并刷新好友列表", async () => {
    (friendsApi.list as Mock).mockResolvedValueOnce({ friends: [] }).mockResolvedValue({ friends: [friend] });
    render(<TeamAndFriendsModal onClose={() => {}} />);

    const searchInput = screen.getByRole("searchbox", { name: "按名字或账号搜索好友" });
    fireEvent.change(searchInput, { target: { value: "小博" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });

    expect(await screen.findByText("小博")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "加 小博 为好友" }));

    await waitFor(() => expect(friendsApi.request).toHaveBeenCalledWith("u2", undefined));
    expect(await screen.findByText(/已向 小博 递出好友申请/)).toBeInTheDocument();
    await waitFor(() => expect(friendsApi.list).toHaveBeenCalledTimes(2));
  });

  it("加好友时把备注一起递过去", async () => {
    render(<TeamAndFriendsModal onClose={() => {}} />);

    fireEvent.change(screen.getByRole("searchbox", { name: "按名字或账号搜索好友" }), {
      target: { value: "小博" },
    });
    fireEvent.keyDown(screen.getByRole("searchbox", { name: "按名字或账号搜索好友" }), { key: "Enter" });
    await screen.findByText("小博");

    fireEvent.change(screen.getByRole("textbox", { name: "好友申请备注" }), {
      target: { value: "一起画登录" },
    });
    fireEvent.click(screen.getByRole("button", { name: "加 小博 为好友" }));

    await waitFor(() => expect(friendsApi.request).toHaveBeenCalledWith("u2", "一起画登录"));
  });

  it("待处理里同意与拒绝好友申请分别调 review", async () => {
    (friendsApi.requests as Mock).mockResolvedValue({
      incoming: [incomingRequest, secondRequest],
      outgoing: [
        {
          id: "r3",
          fromUserId: "me",
          fromDisplayName: "我",
          toUserId: "u7",
          toDisplayName: "老周",
          status: "pending" as const,
          createdAt: "2026-01-04T03:04:05.000Z",
        },
      ],
    });
    render(<TeamAndFriendsModal onClose={() => {}} />);

    fireEvent.click(await screen.findByRole("button", { name: "同意 小林 的好友申请" }));
    await waitFor(() => expect(friendsApi.review).toHaveBeenCalledWith("r1", "accept"));

    fireEvent.click(await screen.findByRole("button", { name: "拒绝 阿岚 的好友申请" }));
    await waitFor(() => expect(friendsApi.review).toHaveBeenCalledWith("r2", "reject"));

    expect(screen.getByText("等待对方回应")).toBeInTheDocument();
  });

  it("没有申请时给一句中文空态", async () => {
    render(<TeamAndFriendsModal onClose={() => {}} />);
    expect(await screen.findByText("还没有人向你递来好友申请")).toBeInTheDocument();
  });

  it("团队所有者可以把成员设为管理者", async () => {
    render(<TeamAndFriendsModal onClose={() => {}} />);
    const select = await screen.findByRole("combobox", { name: "设置 成员1 的角色" });
    fireEvent.change(select, { target: { value: "manager" } });
    await waitFor(() => expect(updateWorkspaceMemberRole).toHaveBeenCalledWith("team-1", "u-1", "manager"));
    expect(await screen.findByText("成员1已设为管理者。")).toBeInTheDocument();
  });

  it("邀请好友入队明确声明目标团队，并支持在行内提示", async () => {
    render(<TeamAndFriendsModal onClose={() => {}} />);

    fireEvent.click(await screen.findByRole("button", { name: "邀请 阿里 加入 周三晚班" }));
    await waitFor(() => expect(friendsApi.inviteToTeam).toHaveBeenCalledWith("team-1", "f1"));
    expect(await screen.findByText("已邀请 阿里 加入 周三晚班。")).toBeInTheDocument();
  });

  it("已同意的历史好友申请不会再出现在待处理列表里", async () => {
    (friendsApi.requests as Mock).mockResolvedValue({
      incoming: [
        { ...incomingRequest, id: "r-accepted", status: "accept" as const },
        secondRequest,
      ],
      outgoing: [
        {
          id: "r-out-accepted",
          fromUserId: "me",
          fromDisplayName: "我",
          toUserId: "u7",
          toDisplayName: "老周",
          status: "accept" as const,
          createdAt: "2026-01-04T03:04:05.000Z",
        },
      ],
    });
    render(<TeamAndFriendsModal onClose={() => {}} />);

    expect(await screen.findByText("阿岚")).toBeInTheDocument();
    expect(screen.queryByText("小林")).toBeNull();
    expect(screen.queryByText("老周")).toBeNull();
  });

  it("删好友要两步确认：第一下只亮确认，第二下才真的删", async () => {
    render(<TeamAndFriendsModal onClose={() => {}} />);

    fireEvent.click(await screen.findByRole("button", { name: "删除好友 阿里" }));
    expect(friendsApi.remove).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "确认删除好友 阿里" }));
    await waitFor(() => expect(friendsApi.remove).toHaveBeenCalledWith("f1"));
    expect(await screen.findByText("已把 阿里 从好友里去掉。")).toBeInTheDocument();
  });

  it("内联建团队成功后刷新列表并回调选中", async () => {
    const onSelectTeam = vi.fn();
    render(<TeamAndFriendsModal onClose={() => {}} onSelectTeam={onSelectTeam} />);
    await screen.findByText("周三晚班");
    expect(fetchWorkspaceTeams).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("队名"), { target: { value: "新队" } });
    fireEvent.change(screen.getByLabelText("一句话目标（可选）"), {
      target: { value: "一起画" },
    });
    fireEvent.click(screen.getByRole("button", { name: "建团队" }));

    await waitFor(() =>
      expect(createWorkspaceTeam).toHaveBeenCalledWith({ name: "新队", goal: "一起画" }),
    );
    await waitFor(() => expect(fetchWorkspaceTeams).toHaveBeenCalledTimes(2));
    expect(onSelectTeam).toHaveBeenCalledWith(team);
    expect(await screen.findByText(/团队「周三晚班」建好了/)).toBeInTheDocument();
  });

  it("团队列表读失败时行内提示，不抛白屏", async () => {
    (fetchWorkspaceTeams as Mock).mockRejectedValue(new Error("boom"));
    render(<TeamAndFriendsModal onClose={() => {}} />);
    expect(await screen.findByText("团队列表没读到，稍后再试。")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "我的团队" })).toBeInTheDocument();
  });
});
