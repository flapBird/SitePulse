import { getCachedJson, isForceRefreshDebounced, ttlWithErrorFallback } from "@/lib/cache";
import { getCredential, getEnv } from "@/lib/env";
import { requireSession } from "@/lib/guards";
import { DETAIL_RANGE_LABELS, fetchSiteDetail } from "@/lib/queries";
import { loadSitesConfig, siteTimeZone } from "@/lib/sites";
import type { RangeKey, SiteDetail } from "@/lib/types";

export const dynamic = "force-dynamic";

const CACHE_TTL_SECONDS = 300;

function parseRange(value: string | null): RangeKey {
  return value === "today" || value === "yesterday" || value === "7d" || value === "30d"
    ? value
    : "7d";
}

/**
 * 单站点详情：国家/设备/热门页面/流量来源 + 范围趋势。
 * 缓存键只含真正影响数据的字段（站点 + Property + 时区 + 范围），
 * 不含全量配置 hash：其他站点的增删改不再导致本站缓存失效。
 * 错误结果只缓存 30 秒（ttlWithErrorFallback）：部署修复或配置改正后快速自愈。
 * ?refresh=1 跳过缓存读取；3 秒内重复刷新自动防抖。
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = await requireSession(request);
  if (denied) return denied;

  const { id } = await context.params;
  const url = new URL(request.url);
  const range = parseRange(url.searchParams.get("range"));
  const forceParam = url.searchParams.get("refresh") === "1";

  const loaded = await loadSitesConfig(getEnv().SITES_KV);
  const site = loaded.config.sites.find((s) => s.id === id);
  if (!site) {
    return Response.json({ error: `站点不存在：${id}` }, { status: 404 });
  }

  const cred = getCredential();
  const cacheKey = `detail:v3:${site.id}:${site.propertyId}:${encodeURIComponent(siteTimeZone(site))}:${range}`;
  const forceRefresh = forceParam && !isForceRefreshDebounced(cacheKey);

  const result = await getCachedJson<Omit<SiteDetail, "fetchedAt">>(
    cacheKey,
    CACHE_TTL_SECONDS,
    async () => {
      if (!cred.ok) {
        return {
          siteId: site.id,
          range,
          totals: { users: 0, pageviews: 0, sessions: 0 },
          daily: [],
          countries: [],
          devices: [],
          pages: [],
          sources: [],
          error: { code: cred.code, message: cred.message },
        };
      }
      return fetchSiteDetail(cred.cred, site, range);
    },
    { forceRefresh, ttlFor: ttlWithErrorFallback(CACHE_TTL_SECONDS) },
  );

  return Response.json(
    { fetchedAt: result.cachedAt, ...result.data },
    {
      headers: {
        "Cache-Control": "no-store",
        "X-Cache": result.fromCache ? "HIT" : "MISS",
        "X-Range-Label": DETAIL_RANGE_LABELS[range],
      },
    },
  );
}
