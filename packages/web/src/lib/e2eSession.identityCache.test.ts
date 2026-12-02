/** REQ-012(a)：3 个 imported CryptoKey 按 IDENTITY_KEY 原文缓存，变更/清空立即失效。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDENTITY_KEY, exportOwnDeviceKeys, resetE2eAsyncState } from "./e2eSession.js";
import { resetSecureStorageState } from "./secureStorage.js";

describe("REQ-012(a) identity import cache", () => {
  beforeEach(() => {
    localStorage.clear();
    resetSecureStorageState();
    resetE2eAsyncState();
  });
  afterEach(() => vi.restoreAllMocks());

  it("同一身份重复读取零 importKey；清空身份后重新导入", async () => {
    const spy = vi.spyOn(crypto.subtle, "importKey");
    // 只统计 3 个身份私钥的导入；SPK 签名验签用 ["verify"]，不属于该缓存。
    const identityImports = () =>
      spy.mock.calls.filter((c) => {
        const usages = (c as unknown as unknown[])[4] as string[] | undefined;
        return (
          (c as unknown as unknown[])[0] === "jwk" &&
          (usages?.includes("deriveBits") || usages?.includes("sign"))
        );
      }).length;

    const first = await exportOwnDeviceKeys();
    const afterFirst = identityImports();
    expect(afterFirst).toBe(3); // ikEcdh / ikSign / spkPriv

    const second = await exportOwnDeviceKeys();
    expect(second).toEqual(first);
    expect(identityImports()).toBe(afterFirst); // 命中内存缓存，零重复 importKey

    localStorage.removeItem(IDENTITY_KEY);
    const third = await exportOwnDeviceKeys();
    expect(third).not.toEqual(first);
    expect(identityImports()).toBeGreaterThan(afterFirst); // 立刻失效并重导
  });
});
