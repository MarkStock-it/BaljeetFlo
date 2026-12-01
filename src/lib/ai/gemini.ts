const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

/**
 * Model candidates, best first.
 *
 * Google retires flash models on a rolling schedule: gemini-2.0-flash now
 * answers 404 "no longer available", which broke every AI path at once for
 * every user. A single hardcoded id is therefore a time bomb, so calls walk
 * this list. The first model that answers (anything other than 404) is
 * remembered for the life of the process, and only a 404 sends us back to
 * the chain. Verified working against a live AQ auth key.
 */
const MODEL_CHAIN = ["gemini-3.6-flash", "gemini-2.5-flash"];
let resolvedModel: string | null = null;

/** Per-attempt ceiling. The chain tries at most two models. */
const REQUEST_TIMEOUT_MS = 15_000;

/** Testing seam: forget which model answered, so a test can walk the chain. */
export function resetModelCache() {
  resolvedModel = null;
  healthCache.clear();
}

export class GeminiError extends Error {
  status: number;
  /** Google's own error text, when it sent one. Surfaced for debugging. */
  detail?: string;
  constructor(message: string, status: number, detail?: string) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

/**
 * Auth: every call sends the key in the x-goog-api-key header.
 *
 * Google migrated keys from standard (AIza...) to authorization keys (AQ.,
 * bound to a service account). Both types authenticate the native
 * generateContent endpoint the same way: x-goog-api-key header or ?key=.
 * Authorization: Bearer is the one that breaks (401 API_KEY_SERVICE_BLOCKED),
 * so it is never used here. The header beats ?key= because query strings
 * leak into access logs.
 */
function authHeaders(apiKey: string): HeadersInit {
  return {
    "Content-Type": "application/json",
    "x-goog-api-key": apiKey,
  };
}

/** Trim the paste damage that breaks keys: whitespace, newlines, stray quotes. */
export function cleanKeyInput(raw: string): string {
  return raw
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
}

type GoogleErrorBody = { code?: number; status?: string; message?: string };

async function readErrorBody(res: Response): Promise<GoogleErrorBody> {
  try {
    const data = (await res.json()) as { error?: GoogleErrorBody };
    return data?.error ?? {};
  } catch {
    return {};
  }
}

/** One line of Google's message, safe for a sentence. */
function summarise(message: string | undefined, fallback: string): string {
  if (!message) return fallback;
  const firstSentence = message.split(/(?<=\.)\s/)[0] ?? message;
  return firstSentence.replace(/\s+/g, " ").trim().slice(0, 180);
}

/**
 * POST to the first model that can serve. Two failures are worth walking past:
 * 404 (this id was retired) and 503 (this model is at capacity). Any other
 * answer is about the request or the key and is returned as-is, so a walk
 * never hides a real error or burns quota twice.
 */
const WALK_ON = new Set([404, 503]);

async function callChain(apiKey: string, body: unknown): Promise<Response> {
  const order = resolvedModel
    ? [resolvedModel, ...MODEL_CHAIN.filter((m) => m !== resolvedModel)]
    : MODEL_CHAIN;

  let last: Response | null = null;
  for (const model of order) {
    const res = await fetch(`${BASE}/${model}:generateContent`, {
      method: "POST",
      headers: authHeaders(apiKey),
      body: JSON.stringify(body),
      // A stalled upstream must never hold a user's request open. A timeout
      // throws, which every caller already handles as a network failure.
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!WALK_ON.has(res.status)) {
      resolvedModel = model;
      return res;
    }
    last = res;
  }
  return last as Response;
}

/** Map a failed response to a typed error that carries Google's own words. */
async function toGeminiError(res: Response): Promise<GeminiError> {
  const err = await readErrorBody(res);
  const detail = summarise(err.message, `HTTP ${res.status}`);
  switch (res.status) {
    case 400:
      return new GeminiError("invalid_key", 401, detail);
    case 401:
      // AQ keys authenticate as service-account tokens: a truncated or forged
      // AQ key lands here with ACCESS_TOKEN_TYPE_UNSUPPORTED, which reads like
      // an OAuth problem but is a broken key string. An AIza key sent as
      // Bearer also lands here; we never send Bearer, so 401 means bad key.
      return new GeminiError("invalid_key", 401, detail);
    case 403:
      // Key is valid but restricted in AI Studio to something other than the
      // Gemini API, or blocked at project level.
      return new GeminiError("key_restricted", 403, detail);
    case 404:
      // Every candidate in the chain is retired. Needs a code update, not a
      // new key, so it must not read like the user's fault.
      return new GeminiError("model_unavailable", 404, detail);
    case 429:
      return new GeminiError("quota_exceeded", 429, detail);
    case 503:
      return new GeminiError("model_overloaded", 503, detail);
    default:
      return new GeminiError("gemini_error", res.status, detail);
  }
}

/**
 * One request through the chain, unwrapped to parsed JSON.
 *
 * Every failure mode becomes a GeminiError. A model that answers with prose
 * instead of JSON is a GeminiError too: it used to throw a raw SyntaxError,
 * which callers that only catch GeminiError let escape as a 500.
 */
async function onceJson<T>(apiKey: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await callChain(apiKey, body);
  } catch {
    throw new GeminiError("network_error", 503);
  }
  if (!res.ok) throw await toGeminiError(res);
  const data = await res.json();
  const text: string | undefined = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new GeminiError("empty_response", 502);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new GeminiError("bad_json", 502);
  }
}

/**
 * The app's own key, from the environment.
 *
 * Bring-your-own-key was the only path, so one dead personal key (or a fresh
 * account that skipped setup) took every AI feature down at once and left the
 * app on the regex fallback. GEMINI_API_KEY is the server-wide key the app
 * falls back to. It is read on the server only and never reaches the browser.
 */
export function appApiKey(): string | null {
  const raw = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_GEMINI_API_KEY ?? "";
  const clean = cleanKeyInput(raw);
  return clean.length > 0 ? clean : null;
}

/** Failures that mean "this key is no good", not "this request is no good". */
const KEY_PROBLEMS = new Set([401, 403, 429]);

/**
 * One request, with one retry on the app's shared key.
 *
 * Revoked, restricted and rate-limited keys all look identical to the user
 * ("the AI stopped working"), and the personal key used to be the only one
 * the app had. When it fails, the shared key gets the same request once, so a
 * stale key degrades to a working answer instead of to the regex parser. The
 * log names the status, so a genuinely dead key is still visible.
 */
async function postJson<T>(apiKey: string, body: unknown): Promise<T> {
  try {
    return await onceJson<T>(apiKey, body);
  } catch (e) {
    const shared = appApiKey();
    const retryable = e instanceof GeminiError && KEY_PROBLEMS.has(e.status);
    if (!retryable || !shared || shared === apiKey) throw e;
    console.warn(
      `[gemini] key failed status=${(e as GeminiError).status}, retrying with GEMINI_API_KEY`
    );
    return onceJson<T>(shared, body);
  }
}

/**
 * Minimal Gemini REST call (no SDK). JSON-mode via responseSchema.
 * Throws GeminiError on any failure; callers must fall back gracefully
 * (regex parser / templated copy).
 */
export async function geminiJson<T>(opts: {
  apiKey: string;
  prompt: string;
  schema: Record<string, unknown>;
}): Promise<T> {
  return postJson<T>(opts.apiKey, {
    contents: [{ parts: [{ text: opts.prompt }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: opts.schema,
      temperature: 0.4,
    },
  });
}

/**
 * Vision call for receipt photos: the image rides in the same request as the
 * prompt, through the same model chain and the same auth header.
 *
 * The receipt path used to hardcode gemini-2.0-flash in a ?key= URL, which is
 * the exact combination that breaks twice: that model is retired (404) and the
 * query string leaks the key into access logs.
 */
export async function geminiImageJson<T>(opts: {
  apiKey: string;
  prompt: string;
  imageBase64: string;
  mime: string;
}): Promise<T> {
  return postJson<T>(opts.apiKey, {
    contents: [
      {
        parts: [
          { text: opts.prompt },
          { inlineData: { mimeType: opts.mime || "image/jpeg", data: opts.imageBase64 } },
        ],
      },
    ],
    generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
  });
}

export type KeyCheck = { ok: true; clean: string } | { ok: false; message: string };

/**
 * Validation ping used during key setup. Shape checks run first, because the
 * dominant real-world AQ failure is a copy-paste truncation that Google
 * reports as a misleading 401 "Expected OAuth 2 access token". Failures carry
 * Google's status and message so the actual cause is visible rather than
 * hidden behind "did not respond". Returns the cleaned key, so storage never
 * holds paste damage.
 */
export async function validateKey(raw: string): Promise<KeyCheck> {
  const key = cleanKeyInput(raw);

  if (!key) {
    return { ok: false, message: "That field is empty. Paste the key exactly as AI Studio shows it." };
  }

  const isLegacy = key.startsWith("AIza");
  const isAuth = key.startsWith("AQ.");
  if (!isLegacy && !isAuth) {
    return {
      ok: false,
      message:
        "That doesn't look like a Gemini API key. New keys start with AQ. and older ones with AIza.",
    };
  }
  if (isAuth && key.length < 40) {
    return {
      ok: false,
      message:
        "The key looks cut off. AQ keys are long, so copy the whole thing from AI Studio and paste it again.",
    };
  }

  let res: Response;
  try {
    res = await callChain(key, { contents: [{ parts: [{ text: "ping" }] }] });
  } catch {
    return { ok: false, message: "Couldn't reach Google from this server. Check the connection and try again." };
  }

  if (res.ok) return { ok: true, clean: key };

  const err = await readErrorBody(res);
  const detail = summarise(err.message, "no details sent");
  const code = res.status;

  // Every branch below keeps the HTTP code visible so a failure is
  // diagnosable, while the wording stays in the app's voice. Google's own
  // text is developer jargon, so it goes to the server log instead of the
  // screen, except for codes we have no sentence for.
  if (code !== 503) {
    console.warn(`[gemini] key check failed status=${code} status_text=${err.status ?? "-"} detail=${detail}`);
  }

  if (code === 503) {
    // The request authenticated and the model is out of capacity, which is
    // proof the key itself is fine. Never block a user on Google's load.
    return { ok: true, clean: key };
  }
  if (code === 429) {
    return { ok: false, message: "The key works, but its quota is used up right now (429)." };
  }
  if (code === 403) {
    return {
      ok: false,
      message: "This key is restricted and can't reach the Gemini API (403). In AI Studio, restrict it to the Gemini API, or make a fresh key.",
    };
  }
  if (code === 401 || code === 400) {
    return {
      ok: false,
      message: isAuth
        ? `Google rejected this key (${code}). Usually that means it got shortened while copying. Paste the full key from AI Studio once more.`
        : `Google rejected this key (${code}). It may have been revoked. Create a new one in AI Studio and paste it here.`,
    };
  }
  return { ok: false, message: `Google returned ${code}. ${detail}` };
}

/**
 * Key status is checked with a live ping, but a status screen that pings on
 * every render would burn quota and add a second of latency to a settings page.
 * Five minutes is short enough that a revoked key shows up while the user is
 * still looking at the page.
 */
const healthCache = new Map<string, { at: number; result: KeyCheck }>();
const HEALTH_TTL_MS = 5 * 60_000;

export async function keyHealth(raw: string): Promise<KeyCheck> {
  const key = cleanKeyInput(raw);
  const hit = healthCache.get(key);
  if (hit && Date.now() - hit.at < HEALTH_TTL_MS) return hit.result;
  const result = await validateKey(key);
  healthCache.set(key, { at: Date.now(), result });
  return result;
}
