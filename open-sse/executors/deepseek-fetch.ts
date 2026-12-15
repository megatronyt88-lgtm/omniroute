/**
 * DeepSeek Web Fetch Executor
 *
 * Fetches a URL through the DeepSeek Fetch API (same key as deepseek-search
 * and the DeepSeek chat provider).
 * POST https://api.deepseek.com/v1/tools/fetch with bearer auth.
 *
 * Fetch returns Markdown only (`{ title, content }`), so other OmniRoute
 * fetch formats are rejected with 400 before any network call. Content is
 * capped at 100,000 characters.
 *
 * Errors follow the OpenAI-compatible shape (`error.message`); the upstream
 * message is sanitized before it reaches the caller and the key is never
 * echoed. The key only ever goes to the fixed Fetch URL and redirects are
 * refused.
 * Docs: https://api-docs.deepseek.com/guides/search
 */

import { sanitizeErrorMessage, buildErrorBody } from "../utils/error.ts";
import type { WebFetchResult, WebFetchFormat, WebFetchCredentials } from "../handlers/webFetch.ts";

const DEEPSEEK_FETCH_URL = "https://api.deepseek.com/v1/tools/fetch";
const DEEPSEEK_FETCH_TIMEOUT_MS = 30_000;
export const DEEPSEEK_FETCH_MAX_CHARACTERS = 100_000;
/** DeepSeek rejects fetch URLs longer than 8192 characters. */
const DEEPSEEK_FETCH_URL_MAX_LENGTH = 8192;

interface DeepseekFetchOptions {
  url: string;
  format: WebFetchFormat;
  includeMetadata: boolean;
  credentials: WebFetchCredentials;
}

function fail(status: number, message: string): WebFetchResult {
  const body = buildErrorBody(status, message);
  return { success: false, status, error: body.error.message };
}

async function readUpstreamError(response: Response): Promise<string> {
  const raw = await response.text().catch(() => "");
  let message = "";
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } };
    if (typeof parsed?.error?.message === "string") message = parsed.error.message;
  } catch {
    message = raw;
  }
  return sanitizeErrorMessage(
    `DeepSeek error ${response.status}: ${message || `HTTP ${response.status}`}`
  );
}

/**
 * Execute a DeepSeek Fetch request.
 */
export async function deepseekFetch(opts: DeepseekFetchOptions): Promise<WebFetchResult> {
  const { url, format, includeMetadata, credentials } = opts;

  if (!credentials.apiKey) return fail(401, "DeepSeek API key required");
  if (format !== "markdown") {
    return fail(
      400,
      `Provider 'deepseek-search' only supports format 'markdown', got '${String(format)}'`
    );
  }
  if (url.length > DEEPSEEK_FETCH_URL_MAX_LENGTH) {
    return fail(400, `URL must be at most ${DEEPSEEK_FETCH_URL_MAX_LENGTH} characters`);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    const err = new Error(`deepseek-fetch timeout after ${DEEPSEEK_FETCH_TIMEOUT_MS}ms`);
    err.name = "TimeoutError";
    controller.abort(err);
  }, DEEPSEEK_FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(DEEPSEEK_FETCH_URL, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${credentials.apiKey}`,
      },
      body: JSON.stringify({ url }),
      signal: controller.signal,
    });

    if (!response.ok) {
      return fail(response.status, await readUpstreamError(response));
    }

    const payload = ((await response.json()) ?? {}) as { title?: unknown; content?: unknown };
    const raw = typeof payload.content === "string" ? payload.content : "";
    if (!raw.trim()) return fail(502, "DeepSeek returned no extractable content");

    const truncated = raw.length > DEEPSEEK_FETCH_MAX_CHARACTERS;
    const content = truncated ? raw.slice(0, DEEPSEEK_FETCH_MAX_CHARACTERS) : raw;

    return {
      success: true,
      data: {
        provider: "deepseek-search",
        url,
        content,
        links: [],
        metadata: includeMetadata
          ? {
              title: typeof payload.title === "string" && payload.title ? payload.title : null,
              description: null,
              ...(truncated ? { truncated: true } : {}),
            }
          : null,
        screenshot_url: null,
      },
    };
  } catch (err: unknown) {
    // The abort reason above is named "TimeoutError"; an external abort surfaces as
    // "AbortError". Both must reach the 504 branch.
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      return fail(504, "DeepSeek request timed out");
    }
    const msg =
      err instanceof Error ? sanitizeErrorMessage(err.message) : sanitizeErrorMessage(String(err));
    return fail(502, msg);
  } finally {
    clearTimeout(timeoutId);
  }
}
