/**
 * 开放平台浮窗：接入码列表、签发（明文只出现一次）、复制、两步吊销、草图空态。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../../../lib/v2Api.js", () => ({
  externalTokenApi: { list: vi.fn(), create: vi.fn(), revoke: vi.fn() },
  isBackendUnavailable: vi.fn(() => false),
  LOCAL_TEAM_ID: "local-desk",
}));

import { externalTokenApi, LOCAL_TEAM_ID } from "../../../lib/v2Api.js";
import { useBlueprintStore } from "../../../store/blueprint.js";
import { OpenPlatformModal } from "./OpenPlatformModal.js";

const token = {
  id: "tok-1",
  label: "本机检查脚本",
  prefix: "hmk_live_ab12",
  scopes: ["work_items:write" as const],
  createdAt: "2026-01-02T03:04:05.000Z",
};

const createdToken = {
  tokenId: "tok-2",
  rawToken: "hmk_live_raw_9f8e7d6c5b4a",
  prefix: "hmk_live_raw_9f",
  scopes: ["work_items:write" as const],
};

let writeText: Mock;

beforeEach(() => {
  vi.clearAllMocks();
  useBlueprintStore.setState({ teamId: "team-1" });
  (externalTokenApi.list as Mock).mockResolvedValue({ tokens: [token] });
  (externalTokenApi.create as Mock).mockResolvedValue(createdToken);
  (externalTokenApi.revoke as Mock).mockResolvedValue({ ok: true });
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
});

afterEach(() => {
  useBlueprintStore.setState({ teamId: LOCAL_TEAM_ID });
});

describe("OpenPlatformModal", () => {
  it("列出已签发的接入码：名称、前缀、创建时间", async () => {
    render(<OpenPlatformModal onClose={() => {}} />);

    expect(await screen.findByText("本机检查脚本")).toBeInTheDocument();
    expect(screen.getByText("hmk_live_ab12…")).toBeInTheDocument();
    expect(screen.getByText(/共 1 个/)).toBeInTheDocument();
    expect(externalTokenApi.list).toHaveBeenCalledWith("team-1");
  });

  it("本机模式下列表不请求，给一句中文空态", async () => {
    useBlueprintStore.setState({ teamId: LOCAL_TEAM_ID });
    render(<OpenPlatformModal onClose={() => {}} />);

    expect(await screen.findByText("需要团队身份")).toBeInTheDocument();
    expect(externalTokenApi.list).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "签发接入码" })).not.toBeInTheDocument();
  });

  it("签发后显示完整明文、有效期与权限都按表单提交，并刷新列表", async () => {
    render(<OpenPlatformModal onClose={() => {}} />);
    await screen.findByText("本机检查脚本");

    fireEvent.change(screen.getByRole("textbox", { name: "接入码名称" }), {
      target: { value: "本机检查脚本 2 号" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "接入码有效期" }), {
      target: { value: "90" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: /工作项 · 读取/ }));
    fireEvent.click(screen.getByRole("button", { name: "签发接入码" }));

    await waitFor(() =>
      expect(externalTokenApi.create).toHaveBeenCalledWith("team-1", {
        label: "本机检查脚本 2 号",
        scopes: ["work_items:write", "work_items:read"],
        expiresInDays: 90,
      }),
    );
    expect(await screen.findByText(createdToken.rawToken)).toBeInTheDocument();
    expect(screen.getByText("仅显示一次")).toBeInTheDocument();
    expect(externalTokenApi.list).toHaveBeenCalledTimes(2);
  });

  it("复制接入码会写进剪贴板，并提示已复制", async () => {
    render(<OpenPlatformModal onClose={() => {}} />);
    await screen.findByText("本机检查脚本");

    fireEvent.change(screen.getByRole("textbox", { name: "接入码名称" }), {
      target: { value: "复制用" },
    });
    fireEvent.click(screen.getByRole("button", { name: "签发接入码" }));
    await screen.findByText(createdToken.rawToken);

    fireEvent.click(screen.getByRole("button", { name: "复制接入码" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(createdToken.rawToken));
    expect(await screen.findByText("已复制")).toBeInTheDocument();
  });

  it("统一提交示例可整段复制，且只含占位符不含真实令牌", async () => {
    render(<OpenPlatformModal onClose={() => {}} />);
    await screen.findByText("本机检查脚本");

    const example = screen.getByText(/\/api\/v2\/external\/work-items/, { selector: "pre code" });
    expect(example.textContent).toContain("Authorization: Bearer hmk_live_");
    expect(example.textContent).toContain("Idempotency-Key");
    expect(example.textContent).toContain("<任务 id>");

    fireEvent.click(screen.getByRole("button", { name: "复制统一提交示例" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = writeText.mock.calls[0]?.[0] as string;
    expect(copied).toContain("/api/v2/external/work-items/");
    expect(copied).toContain("Bearer hmk_live_");
  });

  it("吊销要两步确认：第一下只亮确认，第二下才真的吊销", async () => {
    render(<OpenPlatformModal onClose={() => {}} />);
    await screen.findByText("本机检查脚本");

    fireEvent.click(screen.getByRole("button", { name: "吊销 本机检查脚本" }));
    expect(externalTokenApi.revoke).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "确认吊销 本机检查脚本" }));
    await waitFor(() => expect(externalTokenApi.revoke).toHaveBeenCalledWith("team-1", "tok-1"));
    expect(await screen.findByText("接入码已吊销，之后用它的请求会被拒绝。")).toBeInTheDocument();
    expect(externalTokenApi.list).toHaveBeenCalledTimes(2);
  });

  it("已吊销的接入码在列表里标出来，且不再给吊销按钮", async () => {
    (externalTokenApi.list as Mock).mockResolvedValue({
      tokens: [{ ...token, revokedAt: "2026-02-01T00:00:00.000Z" }],
    });
    render(<OpenPlatformModal onClose={() => {}} />);

    expect(await screen.findByText(/本机检查脚本 · 已吊销/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "吊销 本机检查脚本" })).not.toBeInTheDocument();
  });
});
