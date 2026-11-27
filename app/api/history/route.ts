import { mapWithConcurrency } from "@/lib/async";
import { getCachedJson, isForceRefreshDebounced, ttlWithErrorFallback } from "@/lib/cache";
import { getCredential, getEnv } from "@/lib/env";
import { requireSession } from "@/lib/guards";
import { MAX_CONCURRENCY, fetchSiteHistory } from "@/lib/queries";
import { loadSitesConfig, siteTimeZone } from "@/lib/sites";
import type { ApiError, HistoryResponse, MetricSet, SiteHistory } from "@/lib/types";

export const dynamic = "force-dynamic";

const CACHE_TTL_SECONDS = 300;

const EMPTY_METRICS: MetricSet = { users: 0, pageviews: 0, sessions: 0 };

const UNKNOWN_ERROR = { code: "UNKNOWN", message: "查询失败：未知错误" } as const;

/** 查询失败/凭据未配置时的空历史结构（与成功结构同形，错误挂在 error 上） */
function emptySiteHistory(siteId: string, error: ApiError): Omit<SiteHistory, "fetchedAt"> {
  return {
    siteId,
    today: { ...EMPTY_METRICS, prev: EMPTY_METRICS, usersChangePct: null, pageviewsChangePct: null },
    yesterday: { ...EMPTY_METRICS, prev: EMPTY_METRICS, usersChangePct: null, pageviewsChangePct: null },
    last7: { ...EMPTY_METRICS, prev: EMPTY_METRICS, usersChangePct: null, pageviewsChangePct: null },
    last30: { ...EMPTY_METRICS, prev: EMPTY_METRICS, usersChangePct: null, pageviewsChangePct: null },
    daily: [],
    hourly: [],
    sameTimeToday: EMPTY_METRICS,
    sameTimeYesterday: EMPTY_METRICS,
    error,
  };
}

/**
 * 全部站点历史统计（今日/昨日/近 7 天/近 30 天 + 趋势 + 异常）。
 *
 * 缓存按站点拆分（键含站点 id + Property ID + 时区 + 异常阈值，不含全量配置
 * hash）：增删改站点、改名称备注只影响对应站点的缓存；只有改阈值才会整体
 * 换键（阈值参与每站点的异常判定，属预期行为）。
 * 错误结果只缓存 30 秒（ttlWithErrorFallback）：部署修复或配置改正后快速自愈。
 * ?refresh=1 跳过缓存读取（手动刷新），3 秒内对同一站点的重复刷新自动防抖。
 */
export async function GET(request: Request) {
  const denied = await requireSession(request);
  if (denied) return denied;

  const forceParam = new URL(request.url).searchParams.get("refresh") === "1";
  const env = getEnv();
  const loaded = await loadSitesConfig(env.SITES_KV);
  const cred = getCredential();
  const threshold = loaded.config.anomalyThreshold;
  const sites = loaded.config.sites;

  const settled = await mapWithConcurrency(sites, MAX_CONCURRENCY, async (site) => {
    const tz = siteTimeZone(site);
    const cacheKey = `history:v3:${site.id}:${site.propertyId}:${encodeURIComponent(tz)}:${threshold}`;
    const forceRefresh = forceParam && !isForceRefreshDebounced(cacheKey);
    return getCachedJson<Omit<SiteHistory, "fetchedAt">>(
      cacheKey,
      CACHE_TTL_SECONDS,
      async () => {
        if (!cred.ok) {
          return emptySiteHistory(site.id, { code: cred.code, message: cred.message });
        }
        return fetchSiteHistory(cred.cred, site, threshold);
      },
      { forceRefresh, ttlFor: ttlWithErrorFallback(CACHE_TTL_SECONDS) },
    );
  });

  const siteResults: SiteHistory[] = settled.map((item, index) =>
    item.status === "fulfilled"
      ? { ...item.value.data, fetchedAt: item.value.cachedAt }
      : { ...emptySiteHistory(sites[index].id, { ...UNKNOWN_ERROR }), fetchedAt: new Date().toISOString() },
  );

  // 全部站点各周期合计（仅统计成功返回的站点）
  const totals: HistoryResponse["totals"] = {
    today: { ...EMPTY_METRICS },
    yesterday: { ...EMPTY_METRICS },
    last7: { ...EMPTY_METRICS },
    last30: { ...EMPTY_METRICS },
  };
  for (const site of siteResults) {
    if (site.error) continue;
    for (const key of ["today", "yesterday", "last7", "last30"] as const) {
      const period = site[key];
      totals[key] = {
        users: totals[key].users + period.users,
        pageviews: totals[key].pageviews + period.pageviews,
        sessions: totals[key].sessions + period.sessions,
      };
    }
  }

  const newestFetchedAt = siteResults.reduce(
    (latest, s) => (s.fetchedAt > latest ? s.fetchedAt : latest),
    siteResults[0]?.fetchedAt ?? new Date().toISOString(),
  );

  const allCached = settled.every((item) => item.status === "fulfilled" && item.value.fromCache);

  return Response.json(
    {
      fetchedAt: newestFetchedAt,
      anomalyThreshold: threshold,
      sites: siteResults,
      totals,
    } satisfies HistoryResponse,
    { headers: { "Cache-Control": "no-store", "X-Cache": allCached ? "HIT" : "MISS" } },
  );
}
