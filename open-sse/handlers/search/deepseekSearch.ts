/**
 * DeepSeek Search (https://api-docs.deepseek.com/api/search/) for the unified
 * search gateway.
 *
 * POST https://api.deepseek.com/v1/tools/search with bearer auth (the same key
 * as the DeepSeek chat provider). Request: `query` (1–128 chars, supports
 * `site:`/`-site:` operators), `count` (1–50), optional `ori_question`,
 * `localization` (IP) and `need_content`. Response: `results[]` with
 * `rerank_score` (0–3), `title`, `url`, `snippet`, `summary`, `content`,
 * `site_name`, `site_icon`, `date` (RFC 3339) and `authority` (0–4, -1 unknown).
 *
 * The operator's key only ever goes to the registry URL: no base URL override
 * is honored, and redirects are refused (`redirect: "error"`).
 *
 * Billing is per successful request ($0.75/1k, see searchRegistry.ts), so
 * `need_content` defaults to off unless the caller asked for full-page content.
 */

import type { SearchProviderConfig } from "../../config/searchRegistry.ts";
import type { SearchResult } from "../search.ts";

const DEEPSEEK_SEARCH_PROVIDER_ID = "deepseek-search";

const QUERY_MAX_CHARS = 128;
const ORI_QUESTION_MAX_CHARS = 128;
const MAX_RESULTS = 50;

interface DeepseekSearchParams {
  query: string;
  searchType?: string;
  maxResults: number;
  token?: string;
  domainFilter?: string[];
  contentOptions?: { full_page?: boolean };
  providerOptions?: Record<string, unknown>;
  providerSpecificData?: Record<string, unknown>;
  /** Accepted for builder-signature compatibility; DeepSeek has no equivalent. */
  country?: string;
  language?: string;
  timeRange?: string;
  offset?: number;
}

type MakeResult = (
  providerId: string,
  item: {
    title?: string;
    url?: string;
    snippet?: string;
    score?: number;
    published_at?: string;
    favicon_url?: string;
    source_type?: string;
    full_text?: string;
    text_format?: string;
    provider_raw?: Record<string, unknown> | null;
  },
  index: number,
  now: string
) => SearchResult;

function readSetting(params: DeepseekSearchParams, key: string): string | undefined {
  for (const source of [params.providerOptions, params.providerSpecificData]) {
    const value = source?.[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    // A present-but-wrong-typed setting must not be silently dropped.
    if (value !== undefined) throw new Error(`DeepSeek option "${key}" must be a string`);
  }
  return undefined;
}

/** Boolean option: accepts only an actual boolean; anything else present is an error. */
function readBooleanSetting(params: DeepseekSearchParams, key: string): boolean | undefined {
  for (const source of [params.providerOptions, params.providerSpecificData]) {
    const value = source?.[key];
    if (typeof value === "boolean") return value;
    if (value !== undefined) throw new Error(`DeepSeek option "${key}" must be a boolean`);
  }
  return undefined;
}

/** `https://example.com:443/path` → `example.com` (DeepSeek site: takes a host). */
function toDeepseekDomain(entry: string): string {
  let parsed: URL;
  try {
    parsed = new URL(`https://${entry.trim().replace(/^https?:\/\//i, "")}`);
  } catch {
    throw new Error("Invalid DeepSeek domain filter");
  }
  if (!parsed.hostname) throw new Error("Invalid DeepSeek domain filter");
  return parsed.hostname;
}

/**
 * Append the domain filter as DeepSeek query operators: includes become
 * `site:<host>` clauses joined with ` OR `, excludes become `-site:<host>`.
 */
function applyDomainOperators(query: string, filters: string[] | undefined): string {
  if (!filters?.length) return query;
  const includes = filters.filter((d) => !d.startsWith("-")).map(toDeepseekDomain);
  const excludes = filters
    .filter((d) => d.startsWith("-"))
    .map((d) => toDeepseekDomain(d.slice(1)));
  const parts = [query];
  if (includes.length) parts.push(includes.map((d) => `site:${d}`).join(" OR "));
  for (const domain of excludes) parts.push(`-site:${domain}`);
  return parts.join(" ");
}

export function buildDeepseekSearchRequest(
  config: SearchProviderConfig,
  params: DeepseekSearchParams
): { url: string; init: RequestInit } {
  if (!params.token) throw new Error("DeepSeek Search requires an API key");
  if (params.searchType && params.searchType !== "web") {
    throw new Error('DeepSeek Search supports only search_type "web"');
  }

  const oriQuestion = readSetting(params, "ori_question");
  if (oriQuestion && oriQuestion.length > ORI_QUESTION_MAX_CHARS) {
    throw new Error(`DeepSeek ori_question must not exceed ${ORI_QUESTION_MAX_CHARS} characters`);
  }
  const localization = readSetting(params, "localization");
  const needContentOption = readBooleanSetting(params, "need_content");

  // Reserve room for the complete domain operators: truncating the assembled
  // query could silently cut a -site: exclusion and return excluded domains.
  const domainSuffix = applyDomainOperators("", params.domainFilter).trim();
  if (domainSuffix && domainSuffix.length + 1 >= QUERY_MAX_CHARS) {
    throw new Error(`DeepSeek domain filters exceed the ${QUERY_MAX_CHARS}-character query limit`);
  }
  const queryBudget = domainSuffix ? QUERY_MAX_CHARS - domainSuffix.length - 1 : QUERY_MAX_CHARS;

  const body: Record<string, unknown> = {
    // DeepSeek caps the query at 128 chars (400 beyond it); truncate rather
    // than fail a call the shared /v1/search validation (500) let through.
    query: applyDomainOperators(params.query.slice(0, queryBudget), params.domainFilter).slice(
      0,
      QUERY_MAX_CHARS
    ),
    count: Math.min(Math.max(Math.trunc(params.maxResults) || 1, 1), MAX_RESULTS),
    need_content: params.contentOptions?.full_page === true || needContentOption === true,
    ...(oriQuestion ? { ori_question: oriQuestion } : {}),
    ...(localization ? { localization } : {}),
  };

  return {
    // Always the registry endpoint: the operator key never follows a caller- or
    // connection-supplied base URL.
    url: config.baseUrl,
    init: {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${params.token}` },
      body: JSON.stringify(body),
    },
  };
}

interface DeepseekSearchItem {
  rerank_score?: unknown;
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  summary?: unknown;
  content?: unknown;
  site_name?: unknown;
  site_icon?: unknown;
  date?: unknown;
  authority?: unknown;
}

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export function normalizeDeepseekSearchResponse(
  data: unknown,
  makeResult: MakeResult
): { results: SearchResult[]; totalResults: number | null } {
  const rows = (data as { results?: unknown } | null)?.results;
  if (!Array.isArray(rows)) return { results: [], totalResults: null };
  const now = new Date().toISOString();
  const items = rows.filter(
    (row): row is DeepseekSearchItem => !!row && typeof row === "object" && !Array.isArray(row)
  );
  const results = items.map((item, idx) => {
    const rerankScore = finiteNumber(item.rerank_score);
    const authority = finiteNumber(item.authority);
    const siteName = optionalString(item.site_name);
    const summary = optionalString(item.summary);
    const content = optionalString(item.content);
    const providerRaw: Record<string, unknown> = {};
    if (rerankScore !== undefined) providerRaw.rerank_score = rerankScore;
    if (authority !== undefined) providerRaw.authority = authority;
    if (siteName !== undefined) providerRaw.site_name = siteName;
    return makeResult(
      DEEPSEEK_SEARCH_PROVIDER_ID,
      {
        title: optionalString(item.title),
        url: optionalString(item.url),
        snippet: optionalString(item.snippet) || summary || "",
        // rerank_score is 0–3; the shared SearchResult score is 0–1.
        score: rerankScore !== undefined ? rerankScore / 3 : undefined,
        published_at: optionalString(item.date),
        favicon_url: optionalString(item.site_icon),
        source_type: siteName,
        // Page content when need_content was on; otherwise the model-ready
        // summary is the useful full text.
        full_text: content?.trim() ? content : summary,
        text_format: "text",
        provider_raw: Object.keys(providerRaw).length ? providerRaw : null,
      },
      idx,
      now
    );
  });
  return { results, totalResults: results.length };
}
