import { mapWithConcurrency } from "@/lib/async";
import { getCachedJson, isForceRefreshDebounced, ttlWithErrorFallback } from "@/lib/cache";
import { getCredential, getEnv } from "@/lib/env";
import { requireSession } from "@/lib/guards";
import { MAX_CONCURRENCY, fetchSiteRealtime } from "@/lib/queries";
import { loadSitesConfig } from "@/lib/sites";
import type { RealtimeResponse, SiteRealtime } from "@/lib/types";

export const dynamic = "force-dynamic";

/** 每站点实时数据缓存时长：略大于首页 60s 轮询间隔，消除「每轮必 MISS」的贴边回源 */
const CACHE_TTL_SECONDS = 90;

const UNKNOWN_ERROR = { code: "UNKNOWN", message: "查询失败：未知错误" } as const;

/**
 * 全部站点实时数据（过去 30 分钟）。
 *
 * 缓存按站点拆分（键 = 站点 id + Property ID，不含全量配置 hash）：
 * 管理页增删改任何一个站点，只影响该站点自身的缓存，其余站点照常命中，
 * 不再出现「保存一次配置 → 全量回源风暴」。
 * 错误结果只缓存 30 秒（ttlWithErrorFallback）：部署修复或配额冷却结束后快速自愈。
 * ?refresh=1 跳过缓存读取（手动刷新），3 秒内对同一站点的重复刷新自动防抖。
 */
export async function GET(request: Request) {
  const denied = await requireSession(request);
  if (denied) return denied;

  const forceParam = new URL(request.url).searchParams.get("refresh") === "1";
  const env = getEnv();
  const loaded = await loadSitesConfig(env.SITES_KV);
  const cred = getCredential();
  const sites = loaded.config.sites;

  const settled = await mapWithConcurrency(sites, MAX_CONCURRENCY, async (site) => {
    const cacheKey = `realtime:v3:${site.id}:${site.propertyId}`;
    const forceRefresh = forceParam && !isForceRefreshDebounced(cacheKey);
    return getCachedJson<Omit<SiteRealtime, "fetchedAt">>(
      cacheKey,
      CACHE_TTL_SECONDS,
      async () => {
        if (!cred.ok) {
          // 凭据未配置：站点表格仍可展示清单，错误挂在各站点上
          return {
            siteId: site.id,
            activeUsers: 0,
            pageviews: 0,
            trend: [],
            error: { code: cred.code, message: cred.message },
          };
        }
        return fetchSiteRealtime(cred.cred, site);
      },
      { forceRefresh, ttlFor: ttlWithErrorFallback(CACHE_TTL_SECONDS) },
    );
  });

  const siteResults: SiteRealtime[] = settled.map((item, index) =>
    item.status === "fulfilled"
      ? { ...item.value.data, fetchedAt: item.value.cachedAt }
      : {
          siteId: sites[index].id,
          activeUsers: 0,
          pageviews: 0,
          trend: [],
          error: { ...UNKNOWN_ERROR },
          fetchedAt: new Date().toISOString(),
        },
  );

  const totals = siteResults.reduce(
    (acc, s) => ({
      activeUsers: acc.activeUsers + (s.error ? 0 : s.activeUsers),
      pageviews: acc.pageviews + (s.error ? 0 : s.pageviews),
    }),
    { activeUsers: 0, pageviews: 0 },
  );

  const newestFetchedAt = siteResults.reduce(
    (latest, s) => (s.fetchedAt > latest ? s.fetchedAt : latest),
    siteResults[0]?.fetchedAt ?? new Date().toISOString(),
  );

  const allCached = settled.every((item) => item.status === "fulfilled" && item.value.fromCache);

  return Response.json(
    {
      fetchedAt: newestFetchedAt,
      credentialsConfigured: cred.ok,
      credentialsError: cred.ok ? undefined : cred.message,
      sites: siteResults,
      totals,
    } satisfies RealtimeResponse,
    { headers: { "Cache-Control": "no-store", "X-Cache": allCached ? "HIT" : "MISS" } },
  );
}
