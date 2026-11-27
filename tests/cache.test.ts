import { describe, expect, it, vi } from "vitest";
import {
  clearMemoryCache,
  getCachedJson,
  isForceRefreshDebounced,
  ttlWithErrorFallback,
} from "../lib/cache";

describe("getCachedJson", () => {
  it("TTL 内命中缓存，loader 只执行一次", async () => {
    clearMemoryCache();
    const loader = vi.fn(async () => ({ value: 1 }));
    const first = await getCachedJson("test:k1", 60, loader);
    const second = await getCachedJson("test:k1", 60, loader);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(second.cachedAt).toBe(first.cachedAt);
    expect(second.data).toEqual({ value: 1 });
  });

  it("TTL 过期后重新加载", async () => {
    clearMemoryCache();
    const loader = vi.fn(async () => ({ n: 1 }));
    const t0 = new Date("2026-01-01T00:00:00Z");
    await getCachedJson("test:k2", 60, loader, { now: t0 });
    // 61 秒后过期
    const later = await getCachedJson("test:k2", 60, loader, {
      now: new Date(t0.getTime() + 61_000),
    });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(later.fromCache).toBe(false);
  });

  it("forceRefresh 跳过读取并回写", async () => {
    clearMemoryCache();
    let n = 0;
    await getCachedJson("test:k3", 60, async () => ({ call: ++n }));
    const forced = await getCachedJson("test:k3", 60, async () => ({ call: ++n }), { forceRefresh: true });
    expect(forced.fromCache).toBe(false);
    expect(forced.data).toEqual({ call: 2 });
    // 回写后常规读取命中新值
    const again = await getCachedJson("test:k3", 60, async () => ({ call: ++n }));
    expect(again.fromCache).toBe(true);
    expect(again.data).toEqual({ call: 2 });
  });

  it("loader 抛错时不上缓存且异常透传", async () => {
    clearMemoryCache();
    const loader = vi.fn(async () => {
      throw new Error("boom");
    });
    await expect(getCachedJson("test:k4", 60, loader)).rejects.toThrow("boom");
    await expect(getCachedJson("test:k4", 60, loader)).rejects.toThrow("boom");
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("ttlFor：错误结果按短 TTL 过期，正常结果按默认 TTL", async () => {
    clearMemoryCache();
    let errorCalls = 0;
    let okCalls = 0;
    const t0 = new Date("2026-01-01T00:00:00Z");
    const errorLoader = async () => ({ error: { code: "QUOTA_COOLDOWN" }, call: ++errorCalls });
    const okLoader = async () => ({ call: ++okCalls });
    const ttlFor = ttlWithErrorFallback(300, 30);

    // 错误结果：31 秒后（短 TTL 30s）应过期并重新执行 loader
    await getCachedJson("test:err", 300, errorLoader, { now: t0, ttlFor });
    await getCachedJson("test:err", 300, errorLoader, { now: new Date(t0.getTime() + 31_000), ttlFor });
    expect(errorCalls).toBe(2);

    // 正常结果：300 秒内仍命中
    await getCachedJson("test:ok", 300, okLoader, { now: t0, ttlFor });
    await getCachedJson("test:ok", 300, okLoader, { now: new Date(t0.getTime() + 31_000), ttlFor });
    expect(okCalls).toBe(1);
    await getCachedJson("test:ok", 300, okLoader, { now: new Date(t0.getTime() + 301_000), ttlFor });
    expect(okCalls).toBe(2);
  });
});

describe("isForceRefreshDebounced", () => {
  it("窗口内的连续 force 只放行第一次", () => {
    clearMemoryCache();
    const t0 = 1_000_000;
    expect(isForceRefreshDebounced("k", 3000, t0)).toBe(false);
    expect(isForceRefreshDebounced("k", 3000, t0 + 1000)).toBe(true);
    expect(isForceRefreshDebounced("k", 3000, t0 + 2999)).toBe(true);
    expect(isForceRefreshDebounced("k", 3000, t0 + 3000)).toBe(false);
  });

  it("不同 key 互不影响", () => {
    clearMemoryCache();
    const t0 = 2_000_000;
    expect(isForceRefreshDebounced("a", 3000, t0)).toBe(false);
    expect(isForceRefreshDebounced("b", 3000, t0)).toBe(false);
    expect(isForceRefreshDebounced("a", 3000, t0 + 500)).toBe(true);
    expect(isForceRefreshDebounced("b", 3000, t0 + 500)).toBe(true);
  });
});
