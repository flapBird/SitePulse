/**
 * 查询结果缓存：Cloudflare Cache API（caches.default）为主，内存 Map 兜底。
 *
 * - 同一 Worker 内先查内存（纳秒级），未命中再查边缘缓存（同 PoP 共享）。
 * - 都未命中才执行 loader，并把结果写回两层。
 * - forceRefresh（手动刷新）跳过读取，但仍回写，避免刷新流量打爆 GA4 配额；
 *   同一 key 的连续 force 请求有防抖窗口（见 isForceRefreshDebounced）。
 * - skipCachingWhen 可让特定结果（如配额冷却错误）不写缓存，避免把
 *   「冷却中」的报错固化到整个 TTL。
 * - 纯净模块：cacheStorage 由调用方注入（Workers 传 caches.default，测试传 undefined）。
 */

interface CacheEntry<T> {
  data: T;
  /** 写入时间（ISO 字符串），用于前端展示「数据更新时间」 */
  cachedAt: string;
  expiresAt: number;
}

const memory = new Map<string, CacheEntry<unknown>>();

/** 手动刷新防抖：记录每个 key 最近一次放行的 force 请求时间 */
const lastForceAt = new Map<string, number>();

export interface CacheResult<T> {
  data: T;
  cachedAt: string;
  fromCache: boolean;
}

/**
 * 手动刷新防抖：同一 key 在 windowMs 内的连续 force 请求只放行第一次，
 * 其余应退化为普通缓存读取（返回 true 表示这次 force 应被抑制）。
 * 防止「连点刷新」变成对 GA4 的连发回源。
 */
export function isForceRefreshDebounced(key: string, windowMs = 3000, now = Date.now()): boolean {
  const last = lastForceAt.get(key) ?? 0;
  if (now - last < windowMs) return true;
  lastForceAt.set(key, now);
  return false;
}

/** loader 结果是否为配额冷却错误（这类结果不写缓存，冷却结束后下次请求即可恢复） */
export function isQuotaCooldownData(data: unknown): boolean {
  const code = (data as { error?: { code?: string } } | null | undefined)?.error?.code;
  return code === "QUOTA_COOLDOWN";
}

function cacheKeyUrl(key: string): string {
  // Cache API 需要绝对 URL 作为键；用固定主机名 + 编码后的键，与站点域名无关
  return `https://sitepulse.internal/__cache/${encodeURIComponent(key)}`;
}

function cacheStorage(): Cache | undefined {
  const cachesRef = (globalThis as { caches?: { default?: Cache } }).caches;
  return cachesRef?.default;
}

export async function getCachedJson<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
  options: { forceRefresh?: boolean; now?: Date; skipCachingWhen?: (data: T) => boolean } = {},
): Promise<CacheResult<T>> {
  const nowMs = (options.now ?? new Date()).getTime();
  const force = options.forceRefresh === true;

  if (!force) {
    const mem = memory.get(key) as CacheEntry<T> | undefined;
    if (mem && mem.expiresAt > nowMs) {
      return { data: mem.data, cachedAt: mem.cachedAt, fromCache: true };
    }

    const storage = cacheStorage();
    if (storage) {
      try {
        const hit = await storage.match(cacheKeyUrl(key));
        if (hit) {
          const entry = (await hit.json()) as CacheEntry<T>;
          const writtenAt = Date.parse(entry.cachedAt);
          if (Number.isFinite(writtenAt) && writtenAt + ttlSeconds * 1000 > nowMs) {
            memory.set(key, { ...entry, expiresAt: writtenAt + ttlSeconds * 1000 });
            return { data: entry.data, cachedAt: entry.cachedAt, fromCache: true };
          }
        }
      } catch {
        // 边缘缓存异常不影响业务：当作未命中
      }
    }
  }

  const data = await loader();
  const cachedAt = (options.now ?? new Date()).toISOString();
  if (!options.skipCachingWhen?.(data)) {
    const entry: CacheEntry<T> = { data, cachedAt, expiresAt: nowMs + ttlSeconds * 1000 };
    memory.set(key, entry);

    const storage = cacheStorage();
    if (storage) {
      try {
        const res = new Response(JSON.stringify(entry), {
          headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${ttlSeconds}` },
        });
        // put 需要 GET 请求对象作为键
        await storage.put(new Request(cacheKeyUrl(key), { method: "GET" }), res);
      } catch {
        // 写缓存失败不影响返回
      }
    }
  }

  return { data, cachedAt, fromCache: false };
}

/** 清空内存缓存与刷新防抖记录（测试用） */
export function clearMemoryCache(): void {
  memory.clear();
  lastForceAt.clear();
}
