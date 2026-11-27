import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearQuotaStateForTest,
  getAccessToken,
  getQuotaCooldowns,
  getQuotaSnapshot,
  isQuotaCoolingDown,
  mapApiError,
  normalizePropertyId,
  parsePropertyQuota,
  parseServiceAccount,
  pemToPkcs8,
  runReport,
} from "../lib/ga4";

function b64UrlDecode(value: string): string {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  return atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
}

async function makeTestCredentials(email: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  let bin = "";
  for (const byte of new Uint8Array(pkcs8)) bin += String.fromCharCode(byte);
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(bin)}\n-----END PRIVATE KEY-----`;
  return { cred: { client_email: email, private_key: pem }, publicKey: pair.publicKey };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  clearQuotaStateForTest();
});

describe("parseServiceAccount", () => {
  it("解析合法 JSON", () => {
    const cred = parseServiceAccount(
      JSON.stringify({ client_email: "a@b.iam.gserviceaccount.com", private_key: "xxx" }),
    );
    expect(cred.client_email).toBe("a@b.iam.gserviceaccount.com");
  });

  it("拒绝非法 JSON 与缺失字段", () => {
    expect(() => parseServiceAccount("{not json")).toThrow(/JSON/);
    expect(() => parseServiceAccount(JSON.stringify({}))).toThrow(/client_email/);
  });
});

describe("normalizePropertyId", () => {
  it("接受纯数字与 properties/ 前缀", () => {
    expect(normalizePropertyId("123456789")).toBe("123456789");
    expect(normalizePropertyId(" properties/123456789 ")).toBe("123456789");
  });

  it("拒绝非数字", () => {
    expect(() => normalizePropertyId("abc")).toThrow(/纯数字/);
  });
});

describe("mapApiError", () => {
  it("按状态码归一化", () => {
    expect(mapApiError(403, "permission denied").code).toBe("PERMISSION");
    expect(mapApiError(401, "invalid token").code).toBe("AUTH");
    expect(mapApiError(404, "Property not found").code).toBe("NOT_FOUND");
    expect(mapApiError(429, "quota").code).toBe("QUOTA");
    expect(mapApiError(503, "backend").code).toBe("REQUEST");
    expect(mapApiError(403, "permission denied").message).toContain("查看者");
  });
});

describe("pemToPkcs8", () => {
  it("剥离 PEM 头尾并解码", () => {
    const bytes = pemToPkcs8("-----BEGIN PRIVATE KEY-----\nAQID\n-----END PRIVATE KEY-----\n");
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
  });
});

describe("getAccessToken", () => {
  it("签发 RS256 JWT 并换取 token", async () => {
    const { cred, publicKey } = await makeTestCredentials(`t${Date.now()}@test.iam.gserviceaccount.com`);

    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      const params = new URLSearchParams(body);
      const assertion = params.get("assertion") ?? "";
      const [headerPart, payloadPart, sigPart] = assertion.split(".");
      expect(params.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");

      const header = JSON.parse(b64UrlDecode(headerPart));
      const payload = JSON.parse(b64UrlDecode(payloadPart));
      expect(header).toEqual({ alg: "RS256", typ: "JWT" });
      expect(payload.scope).toBe("https://www.googleapis.com/auth/analytics.readonly");
      expect(payload.iss).toBe(cred.client_email);
      expect(payload.aud).toBe("https://oauth2.googleapis.com/token");

      // 用公钥验证签名
      const spki = await crypto.subtle.exportKey("spki", publicKey);
      const imported = await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
        "verify",
      ]);
      const sigBytes = Uint8Array.from(atob(sigPart.replaceAll("-", "+").replaceAll("_", "/") + "=="), (c) =>
        c.charCodeAt(0),
      );
      const ok = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        imported,
        sigBytes,
        new TextEncoder().encode(`${headerPart}.${payloadPart}`),
      );
      expect(ok).toBe(true);

      return new Response(JSON.stringify({ access_token: "test-token", expires_in: 3600 }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const token = await getAccessToken(cred);
    expect(token).toBe("test-token");

    // 第二次调用命中缓存，不再请求 OAuth
    await getAccessToken(cred);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("OAuth 失败时抛出 AUTH 错误", async () => {
    const { cred } = await makeTestCredentials(`t${Date.now() + 1}@test.iam.gserviceaccount.com`);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { message: "invalid_grant" } }), { status: 400 })),
    );
    await expect(getAccessToken(cred)).rejects.toMatchObject({ code: "AUTH" });
  });
});

/** 同时模拟 OAuth 端点与 GA4 数据端点的 fetch（凭据 email 唯一，token 缓存互不干扰） */
function stubGa4Fetch(handlers: {
  onToken?: () => Response;
  onApi: (url: string, body: string) => Response;
}): { apiUrls: string[]; apiBodies: string[] } {
  const apiUrls: string[] = [];
  const apiBodies: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.startsWith("https://oauth2.googleapis.com/token")) {
        return handlers.onToken?.() ?? new Response(JSON.stringify({ access_token: "test-token", expires_in: 3600 }), { status: 200 });
      }
      apiUrls.push(href);
      const body = String(init?.body ?? "");
      apiBodies.push(body);
      return handlers.onApi(href, body);
    }),
  );
  return { apiUrls, apiBodies };
}

describe("配额观测与 429 熔断", () => {
  it("请求自动携带 returnPropertyQuota，响应中的配额被记录到快照", async () => {
    const { cred } = await makeTestCredentials(`q${Date.now()}@test.iam.gserviceaccount.com`);
    const { apiUrls, apiBodies } = stubGa4Fetch({
      onApi: (url) => {
        expect(url).toContain("/properties/123456:runReport");
        return new Response(
          JSON.stringify({
            rows: [],
            propertyQuota: {
              tokensPerDay: { consumed: 50, remaining: "199950" },
              tokensPerProjectPerHour: { consumed: 10, remaining: 13000 },
            },
          }),
          { status: 200 },
        );
      },
    });

    await runReport(cred, "123456", { metrics: [{ name: "activeUsers" }] });

    expect(apiUrls).toHaveLength(1);
    expect(JSON.parse(apiBodies[0]).returnPropertyQuota).toBe(true);
    expect(getQuotaSnapshot()["123456"].quota.tokensPerProjectPerHour).toEqual({
      consumed: 10,
      remaining: 13000,
    });
    expect(getQuotaSnapshot()["123456"].quota.tokensPerDay).toEqual({ consumed: 50, remaining: 199950 });
  });

  it("429 不重试，且触发该属性 10 分钟冷却", async () => {
    const { cred } = await makeTestCredentials(`q${Date.now() + 1}@test.iam.gserviceaccount.com`);
    const { apiUrls } = stubGa4Fetch({
      onApi: () => new Response(JSON.stringify({ error: { message: "Exhausted property quota" } }), { status: 429 }),
    });

    await expect(runReport(cred, "234567", { metrics: [{ name: "activeUsers" }] })).rejects.toMatchObject({
      code: "QUOTA",
    });
    // 429 不再自动重试：只发一次 API 请求
    expect(apiUrls).toHaveLength(1);
    expect(isQuotaCoolingDown("234567")).toBe(true);
    expect(getQuotaCooldowns()["234567"]).toBeGreaterThan(0);
  });

  it("冷却期内的请求本地直接失败，不再发网络请求", async () => {
    const { cred } = await makeTestCredentials(`q${Date.now() + 2}@test.iam.gserviceaccount.com`);
    const { apiUrls } = stubGa4Fetch({
      onApi: () => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429 }),
    });

    await expect(runReport(cred, "345678", {})).rejects.toMatchObject({ code: "QUOTA" });
    await expect(runReport(cred, "345678", {})).rejects.toMatchObject({ code: "QUOTA_COOLDOWN" });
    // 第一次 429 之后再无网络请求（第二次由冷却直接拦截）
    expect(apiUrls).toHaveLength(1);
  });

  it("端点不支持 returnPropertyQuota 时自动降级重试，并按方法记住", async () => {
    const { cred } = await makeTestCredentials(`q${Date.now() + 3}@test.iam.gserviceaccount.com`);
    const { apiUrls, apiBodies } = stubGa4Fetch({
      onApi: (_url, body) => {
        if (body.includes("returnPropertyQuota")) {
          return new Response(
            JSON.stringify({
              error: { message: 'Invalid JSON payload received. Unknown name "returnPropertyQuota": Cannot find field.' },
            }),
            { status: 400 },
          );
        }
        return new Response(JSON.stringify({ rows: [] }), { status: 200 });
      },
    });

    const first = await runReport(cred, "456789", { metrics: [{ name: "activeUsers" }] });
    expect(first.rows).toEqual([]);
    // 带字段请求 400 后，去掉字段降级重试成功
    expect(apiUrls).toHaveLength(2);
    expect(JSON.parse(apiBodies[0]).returnPropertyQuota).toBe(true);
    expect("returnPropertyQuota" in JSON.parse(apiBodies[1])).toBe(false);

    // 该方法已被记住：后续请求直接不带该字段，不再触发 400
    await runReport(cred, "456789", { metrics: [{ name: "activeUsers" }] });
    expect(apiUrls).toHaveLength(3);
    expect("returnPropertyQuota" in JSON.parse(apiBodies[2])).toBe(false);
  });
});

describe("parsePropertyQuota", () => {
  it("解析字段并容忍字符串数值", () => {
    const quota = parsePropertyQuota({
      tokensPerHour: { consumed: 1, remaining: "39999" },
      concurrentRequests: { consumed: 0, remaining: 10 },
    });
    expect(quota?.tokensPerHour).toEqual({ consumed: 1, remaining: 39999 });
    expect(quota?.concurrentRequests).toEqual({ consumed: 0, remaining: 10 });
    expect(quota?.tokensPerDay).toBeUndefined();
  });

  it("非法输入返回 undefined", () => {
    expect(parsePropertyQuota(undefined)).toBeUndefined();
    expect(parsePropertyQuota({})).toBeUndefined();
    expect(parsePropertyQuota("x")).toBeUndefined();
  });
});
