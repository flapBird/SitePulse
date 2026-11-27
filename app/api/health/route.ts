import { getQuotaCooldowns, getQuotaSnapshot } from "@/lib/ga4";
import { getCredential, getEnv, isPasswordProtected } from "@/lib/env";
import { requireSession } from "@/lib/guards";
import { loadSitesConfig } from "@/lib/sites";

export const dynamic = "force-dynamic";

/** 健康检查 / 配置自检：前端据此展示全局提示（受登录保护） */
export async function GET(request: Request) {
  const denied = await requireSession(request);
  if (denied) return denied;

  const env = getEnv();
  const loaded = await loadSitesConfig(env.SITES_KV);
  const cred = getCredential();
  return Response.json(
    {
      ok: true,
      credentialsConfigured: cred.ok,
      credentialsError: cred.ok ? undefined : cred.message,
      passwordProtected: isPasswordProtected(),
      kvAvailable: loaded.kvAvailable,
      kvWarning: loaded.kvWarning,
      siteCount: loaded.config.sites.length,
      source: loaded.source,
      // GA4 配额观测：各属性最近一次响应带回的 propertyQuota 快照，
      // 以及仍处于 429 熔断冷却中的属性（propertyId → 剩余秒数）
      quota: {
        properties: getQuotaSnapshot(),
        coolingDown: getQuotaCooldowns(),
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
