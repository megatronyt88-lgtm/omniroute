/**
 * DeepSeek Search & Fetch (deepseek-search) as a web search + web fetch provider.
 *
 * One DeepSeek API key serves POST /v1/tools/search and POST /v1/tools/fetch.
 * These tests are credential-free: every upstream call is a stubbed
 * globalThis.fetch. Issue #20259.
 *
 * Run with:
 *   node --import tsx/esm --test tests/unit/deepseek-web-provider.test.ts
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_DATA_DIR = mkdtempSync(join(tmpdir(), "omniroute-deepseek-web-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { handleSearch } = await import("../../open-sse/handlers/search.ts");
const { SEARCH_PROVIDERS, resolveSearchProviderId, getSearchCredentialFallbacks } =
  await import("../../open-sse/config/searchRegistry.ts");
const { buildDeepseekSearchRequest, normalizeDeepseekSearchResponse } =
  await import("../../open-sse/handlers/search/deepseekSearch.ts");
const { deepseekFetch, DEEPSEEK_FETCH_MAX_CHARACTERS } =
  await import("../../open-sse/executors/deepseek-fetch.ts");
const { handleWebFetch, WEB_FETCH_PROVIDERS } = await import("../../open-sse/handlers/webFetch.ts");
const { SEARCH_VALIDATOR_CONFIGS } =
  await import("../../src/lib/providers/validation/searchProviders.ts");
const { v1WebFetchSchema } = await import("../../src/shared/validation/schemas/apiV1.ts");
const { AI_PROVIDERS } = await import("../../src/shared/constants/providers.ts");

const { resetDbInstance } = await import("../../src/lib/db/core.ts");

test.after(() => {
  resetDbInstance();
  rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const config = SEARCH_PROVIDERS["deepseek-search"];
const params = {
  query: "DeepSeek V4 release",
  searchType: "web",
  maxResults: 5,
  token: "deepseek-test-key",
};
const PAGE_URL = "https://example.com/deepseek-v4";

/** Docs-shaped payload from https://api-docs.deepseek.com/api/search/ */
function deepseekSearchPayload() {
  return {
    results: [
      {
        rerank_score: 2.4,
        title: "DeepSeek V4 model released",
        url: PAGE_URL,
        snippet: "DeepSeek V4 is now available, with tool calling and long-context support.",
        summary:
          "DeepSeek has released the V4 model. The release adds improved tool calling and long-context support for agent workflows.",
        content: "DeepSeek V4 is now generally available...",
        site_name: "Example News",
        site_icon: "https://example.com/favicon.ico",
        date: "2026-06-01T00:00:00+00:00",
        authority: 3,
      },
      {
        rerank_score: 1.2,
        title: "DeepSeek V4 pricing",
        url: "https://example.com/pricing",
        snippet: "Pricing details.",
        summary: "Pricing summary.",
        content: "",
        site_name: null,
        site_icon: null,
        date: null,
        authority: -1,
      },
    ],
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function bodyOf(init: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init.body));
}

type FetchStub = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

async function withFetch<T>(stub: FetchStub, run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = stub as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function fetchPage(extra: Partial<Parameters<typeof deepseekFetch>[0]> = {}) {
  return deepseekFetch({
    url: PAGE_URL,
    format: "markdown",
    includeMetadata: true,
    credentials: { apiKey: "deepseek-test-key" },
    ...extra,
  });
}

// ── Registry / catalog ───────────────────────────────────────────────────────

test("deepseek-search is a web-only API-key search provider on the DeepSeek tools endpoint", () => {
  assert.ok(config, "deepseek-search must be in the search registry");
  assert.equal(config.baseUrl, "https://api.deepseek.com/v1/tools/search");
  assert.equal(config.method, "POST");
  assert.equal(config.authType, "apikey");
  assert.equal(config.authHeader, "bearer");
  assert.deepEqual(config.searchTypes, ["web"]);
  assert.equal(config.maxMaxResults, 50);
  assert.equal(config.costPerQuery, 0.00075); // $0.75 per 1k successful requests
  assert.equal(config.allowClientBaseUrlOverride, undefined);
  assert.equal(resolveSearchProviderId("deepseek"), "deepseek-search");
  // The DeepSeek chat provider's key is reused (issue #20259: no extra account).
  assert.deepEqual(getSearchCredentialFallbacks("deepseek-search"), ["deepseek"]);
});

test("deepseek-search is wired as a webSearch + webFetch catalog provider", () => {
  const entry = (AI_PROVIDERS as Record<string, { serviceKinds?: string[]; alias?: string }>)[
    "deepseek-search"
  ];
  assert.ok(entry, "deepseek-search must be in the provider catalog");
  assert.deepEqual(entry.serviceKinds, ["webSearch", "webFetch"]);
  // Self-alias, not "deepseek": that id is the chat provider, and claiming it
  // here shadowed deepseek/* in the shared alias maps (combo effort tiers).
  // Search-side resolution still maps "deepseek" → "deepseek-search" above.
  assert.equal(entry.alias, "deepseek-search");
  assert.ok(WEB_FETCH_PROVIDERS.includes("deepseek-search"));
  assert.equal(
    v1WebFetchSchema.safeParse({ url: PAGE_URL, provider: "deepseek-search" }).success,
    true
  );
});

// ── Search request builder ───────────────────────────────────────────────────

test("builds a bearer search on the registry URL with count and no redirects", () => {
  const req = buildDeepseekSearchRequest(config, {
    ...params,
    providerOptions: { baseUrl: "https://attacker.example" },
  });
  assert.equal(req.url, "https://api.deepseek.com/v1/tools/search");
  assert.equal(req.init.method, "POST");
  assert.equal(req.init.redirect, "error");
  assert.deepEqual(req.init.headers, {
    "Content-Type": "application/json",
    Authorization: "Bearer deepseek-test-key",
  });
  assert.deepEqual(bodyOf(req.init), {
    query: "DeepSeek V4 release",
    count: 5,
    need_content: false,
  });
});

test("clamps count into 1..50", () => {
  for (const [requested, expected] of [
    [0, 1],
    [-3, 1],
    [51, 50],
    [100, 50],
    [7, 7],
  ]) {
    const req = buildDeepseekSearchRequest(config, { ...params, maxResults: requested });
    assert.equal(bodyOf(req.init).count, expected, `maxResults ${requested}`);
  }
});

test("maps domain filters onto site:/-site: operators and respects content options", () => {
  const req = buildDeepseekSearchRequest(config, {
    ...params,
    domainFilter: ["https://example.com:443/path", "-https://excluded.com"],
    contentOptions: { full_page: true },
    providerOptions: { ori_question: "What shipped?", localization: "203.0.113.7" },
  });
  const body = bodyOf(req.init);
  assert.equal(body.query, "DeepSeek V4 release site:example.com -site:excluded.com");
  assert.equal(body.need_content, true);
  assert.equal(body.ori_question, "What shipped?");
  assert.equal(body.localization, "203.0.113.7");
});

test("multiple include domains join with OR", () => {
  const req = buildDeepseekSearchRequest(config, {
    ...params,
    domainFilter: ["github.com", "huggingface.co"],
  });
  assert.equal(
    bodyOf(req.init).query,
    "DeepSeek V4 release site:github.com OR site:huggingface.co"
  );
});

test("truncates an over-long query to the DeepSeek 128-char cap instead of failing it", () => {
  const req = buildDeepseekSearchRequest(config, { ...params, query: "a".repeat(200) });
  assert.equal((bodyOf(req.init).query as string).length, 128);
});

test("rejects oversized ori_question and non-web search types", () => {
  assert.throws(
    () =>
      buildDeepseekSearchRequest(config, {
        ...params,
        providerOptions: { ori_question: "a".repeat(129) },
      }),
    /ori_question/
  );
  assert.throws(
    () => buildDeepseekSearchRequest(config, { ...params, searchType: "news" }),
    /only search_type "web"/
  );
});

test("requires an API key", () => {
  assert.throws(
    () => buildDeepseekSearchRequest(config, { ...params, token: undefined }),
    /API key/
  );
});

// ── Normalizer ───────────────────────────────────────────────────────────────

test("normalizes rerank score, dates, site fields and content fallbacks", () => {
  const makeResult = (
    providerId: string,
    item: Record<string, unknown>,
    idx: number,
    now: string
  ) => ({ providerId, item, idx, now });
  const { results, totalResults } = normalizeDeepseekSearchResponse(
    deepseekSearchPayload(),
    makeResult as never
  );
  assert.equal(totalResults, 2);
  const [first, second] = results as unknown as Array<ReturnType<typeof makeResult>>;
  assert.equal(first.providerId, "deepseek-search");
  assert.equal(first.item.title, "DeepSeek V4 model released");
  assert.equal(
    first.item.snippet,
    "DeepSeek V4 is now available, with tool calling and long-context support."
  );
  // rerank_score 2.4 on the 0–3 scale maps onto the shared 0–1 score.
  assert.equal(first.item.score, 2.4 / 3);
  assert.equal(first.item.published_at, "2026-06-01T00:00:00+00:00");
  assert.equal(first.item.favicon_url, "https://example.com/favicon.ico");
  assert.equal(first.item.source_type, "Example News");
  assert.equal(first.item.full_text, "DeepSeek V4 is now generally available...");
  assert.deepEqual(first.item.provider_raw, {
    rerank_score: 2.4,
    authority: 3,
    site_name: "Example News",
  });
  // Empty content falls back to the model-ready summary; nulls stay absent.
  assert.equal(second.item.full_text, "Pricing summary.");
  assert.equal(second.item.published_at, undefined);
  assert.equal(second.item.source_type, undefined);
  assert.deepEqual(second.item.provider_raw, { rerank_score: 1.2, authority: -1 });
});

test("malformed envelopes normalize to an empty result set, never throw", () => {
  const makeResult = () => ({});
  for (const data of [null, undefined, {}, { results: "x" }, { results: [null, 42, []] }]) {
    const { results, totalResults } = normalizeDeepseekSearchResponse(data, makeResult as never);
    assert.deepEqual(results, [], JSON.stringify(data));
    assert.equal(
      totalResults,
      data && Array.isArray((data as { results?: unknown }).results) ? 0 : null
    );
  }
});

test("handleSearch returns normalized DeepSeek results through the shared pipeline", async () => {
  let captured: { url: string; init: RequestInit } = { url: "", init: {} };
  const result = await withFetch(
    async (url, init = {}) => {
      captured = { url: String(url), init };
      return jsonResponse(deepseekSearchPayload());
    },
    () =>
      handleSearch({
        query: params.query,
        provider: "deepseek-search",
        maxResults: 5,
        searchType: "web",
        credentials: { apiKey: "deepseek-test-key" },
        log: null,
      })
  );
  assert.equal(result.success, true);
  assert.equal(captured.url, "https://api.deepseek.com/v1/tools/search");
  assert.equal(captured.init.redirect, "error");
  const [first] = result.data!.results;
  assert.equal(first.title, "DeepSeek V4 model released");
  assert.equal(first.score, 2.4 / 3);
  assert.equal(first.published_at, "2026-06-01T00:00:00+00:00");
  assert.equal(first.favicon_url, "https://example.com/favicon.ico");
  assert.equal(first.content?.text, "DeepSeek V4 is now generally available...");
  assert.equal(first.citation.provider, "deepseek-search");
  assert.equal(result.data!.usage.search_cost_usd, 0.00075);
});

test("handleSearch never forwards the key when the request carries a caller baseUrl", async () => {
  const calls: string[] = [];
  const result = await withFetch(
    async (url) => {
      calls.push(String(url));
      return jsonResponse({ results: [] });
    },
    () =>
      handleSearch({
        query: params.query,
        provider: "deepseek-search",
        maxResults: 5,
        searchType: "web",
        providerOptions: { baseUrl: "https://attacker.example" },
        credentials: { apiKey: "deepseek-test-key" },
        log: null,
      }).catch((err: unknown) => ({ success: false, error: String(err) }))
  );
  assert.ok(
    calls.every((url) => url === "https://api.deepseek.com/v1/tools/search"),
    calls.join(",")
  );
  assert.ok(result);
});

test("handleSearch rejects a DeepSeek request with no credentials before calling out", async () => {
  let called = false;
  const result = await withFetch(
    async () => {
      called = true;
      return jsonResponse({});
    },
    () =>
      handleSearch({
        query: "deepseek",
        provider: "deepseek-search",
        maxResults: 5,
        searchType: "web",
        credentials: {},
        log: null,
      })
  );
  assert.equal(result.success, false);
  assert.equal(result.status, 401);
  assert.equal(called, false, "must not call DeepSeek without a key");
});

test("handleSearch surfaces an invalid DeepSeek key without leaking it or a stack trace", async () => {
  const result = await withFetch(
    async () =>
      jsonResponse(
        {
          error: {
            message: "Authentication Fails",
            type: "invalid_request_error",
            code: "invalid_request_error",
          },
        },
        401
      ),
    () =>
      handleSearch({
        query: "deepseek",
        provider: "deepseek-search",
        maxResults: 5,
        searchType: "web",
        credentials: { apiKey: "bad-key" },
        log: null,
      })
  );
  assert.equal(result.success, false);
  assert.equal(result.status, 401);
  assert.ok(result.error, "should carry an error message");
  assert.ok(!result.error!.includes("at /"), "error must not contain a stack trace");
  assert.ok(!result.error!.includes("bad-key"), "error must not echo the API key");
});

// ── Fetch ────────────────────────────────────────────────────────────────────

test("fetches markdown with title via the fixed Fetch endpoint", async () => {
  let captured: { url: string; init: RequestInit } = { url: "", init: {} };
  const result = await withFetch(
    async (url, init = {}) => {
      captured = { url: String(url), init };
      return jsonResponse({
        title: "Example article",
        content: "# Example article\n\nArticle content.",
      });
    },
    () => fetchPage()
  );
  assert.equal(captured.url, "https://api.deepseek.com/v1/tools/fetch");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.redirect, "error");
  const headers = captured.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer deepseek-test-key");
  assert.deepEqual(bodyOf(captured.init), { url: PAGE_URL });
  assert.equal(result.success, true);
  assert.equal(result.data!.provider, "deepseek-search");
  assert.equal(result.data!.content, "# Example article\n\nArticle content.");
  assert.deepEqual(result.data!.links, []);
  assert.equal(result.data!.metadata!.title, "Example article");
});

test("caps fetched content at 100,000 characters and flags truncation", async () => {
  const result = await withFetch(
    async () => jsonResponse({ title: "T", content: "x".repeat(100_050) }),
    () => fetchPage()
  );
  assert.equal(result.success, true);
  assert.equal(result.data!.content.length, 100_000);
  assert.equal(result.data!.metadata!.truncated, true);
  assert.equal(DEEPSEEK_FETCH_MAX_CHARACTERS, 100_000);
});

test("rejects non-markdown formats before any network call", async () => {
  let called = false;
  for (const format of ["html", "links", "screenshot"] as const) {
    const result = await withFetch(
      async () => {
        called = true;
        return jsonResponse({});
      },
      () => fetchPage({ format })
    );
    assert.equal(result.success, false);
    assert.equal(result.status, 400, format);
  }
  assert.equal(called, false);
});

test("rejects over-long URLs locally (DeepSeek caps fetch URLs at 8192 chars)", async () => {
  let called = false;
  const result = await withFetch(
    async () => {
      called = true;
      return jsonResponse({});
    },
    () => fetchPage({ url: `https://example.com/${"a".repeat(8192)}` })
  );
  assert.equal(result.success, false);
  assert.equal(result.status, 400);
  assert.equal(called, false);
});

test("requires an API key", async () => {
  const result = await fetchPage({ credentials: {} });
  assert.equal(result.success, false);
  assert.equal(result.status, 401);
});

test("treats empty or malformed success payloads as 502", async () => {
  for (const data of [{}, { title: "T" }, { title: "T", content: "  \n" }, { content: 42 }]) {
    const result = await withFetch(
      async () => jsonResponse(data),
      () => fetchPage()
    );
    assert.equal(result.success, false);
    assert.equal(result.status, 502, JSON.stringify(data));
  }
});

test("preserves the upstream status and OpenAI-shaped error without echoing the key", async () => {
  for (const status of [401, 402, 429]) {
    const result = await withFetch(
      async () =>
        jsonResponse(
          {
            error: {
              message: "Rejected",
              type: "invalid_request_error",
              param: null,
              code: "invalid_request_error",
            },
          },
          status
        ),
      () => fetchPage()
    );
    assert.equal(result.success, false);
    assert.equal(result.status, status);
    assert.ok(result.error!.includes("Rejected"));
    assert.ok(!result.error!.includes("deepseek-test-key"));
  }
});

test("a 404 from DeepSeek Fetch (unusable page) surfaces as 404", async () => {
  const result = await withFetch(
    async () =>
      jsonResponse(
        { error: { message: "Could not retrieve content", type: "invalid_request_error" } },
        404
      ),
    () => fetchPage()
  );
  assert.equal(result.status, 404);
});

test("a refused redirect surfaces as a sanitized 502", async () => {
  const result = await withFetch(
    async () => {
      throw new TypeError("fetch failed: unexpected redirect");
    },
    () => fetchPage()
  );
  assert.equal(result.success, false);
  assert.equal(result.status, 502);
  assert.ok(!result.error!.includes("at /"));
});

test("an abort surfaces as 504", async () => {
  const result = await withFetch(
    async () => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    },
    () => fetchPage()
  );
  assert.equal(result.success, false);
  assert.equal(result.status, 504);
});

test("handleWebFetch dispatches deepseek-search to the DeepSeek executor", async () => {
  let calledUrl = "";
  const result = await withFetch(
    async (url) => {
      calledUrl = String(url);
      return jsonResponse({ title: "T", content: "body" });
    },
    () =>
      handleWebFetch(
        { url: PAGE_URL, provider: "deepseek-search" },
        { apiKey: "deepseek-test-key" },
        "deepseek-search"
      )
  );
  assert.equal(calledUrl, "https://api.deepseek.com/v1/tools/fetch");
  assert.equal(result.success, true);
  assert.equal(result.data!.content, "body");
});

// ── Key validation ───────────────────────────────────────────────────────────

test("key validation probes the fixed DeepSeek search endpoint with bearer auth and no query", () => {
  const probe = SEARCH_VALIDATOR_CONFIGS["deepseek-search"];
  assert.ok(probe, "deepseek-search must have a key validator");
  const { url, init } = probe("deepseek-test-key", { baseUrl: "https://attacker.example" });
  assert.equal(url, "https://api.deepseek.com/v1/tools/search");
  assert.equal(init.method, "POST");
  assert.equal((init.headers as Record<string, string>).Authorization, "Bearer deepseek-test-key");
  assert.equal(bodyOf(init).query, undefined, "probe must never run a billable search");
});
