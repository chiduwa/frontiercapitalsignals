// Gemini model chain for the daily brief generator.
//
// Google's deprecations page (read 2026-12-17): gemini-2.0-flash and
// gemini-2.0-flash-lite shut down on 2026-06-01, and gemini-2.5-flash was
// retired on 2026-12-01, with its requests routed to gemini-3.5-flash-lite.
// The old pair (2.5-flash, then 2.0-flash-lite) was therefore one live model
// with a dead fallback. These three are separate models with their own
// per-model daily quota and no announced shutdown date. The first is the
// model the site was already being served.
export const DEFAULT_GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.8-flash"];

// GEMINI_MODELS="a,b,c" replaces the chain without a code change, e.g. the
// day Google retires one of the defaults.
export function geminiModels(env = process.env) {
  const list = (env.GEMINI_MODELS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_GEMINI_MODELS;
}

// A per-day quota is gone until midnight Pacific; per-minute limits pass.
export function isDailyQuotaExhausted(message) {
  return (
    Boolean(message?.includes("GenerateRequestsPerDayPerProjectPerModel")) ||
    Boolean(message?.includes("GenerateContentInputTokensPerDay"))
  );
}

// The retry delay Google suggests in a 429, in ms.
export function parseRetryDelay(message) {
  const match = message?.match(/Please retry in (\d+(?:\.\d+)?)s/);
  return match ? parseFloat(match[1]) * 1000 : null;
}

// What a failed call means for the chain:
//   daily-quota  this model is done for the run      -> next model
//   rate-limit   per-minute limit                    -> wait, retry, then next model
//   gone         404: model retired or not offered   -> next model, skip it for the run
//   refused      400/401/403: request shape or access -> next model
//   blocked      safety block or no text             -> next model
//   transient    5xx or network error                -> retry with backoff, then next model
export function classifyGeminiError(err) {
  const message = err?.message ?? String(err);
  const status = typeof err?.status === "number" ? err.status : Number(message.match(/\[(\d{3}) /)?.[1]) || null;
  if (status === 429) return isDailyQuotaExhausted(message) ? "daily-quota" : "rate-limit";
  if (status === 404) return "gone";
  if (status === 400 || status === 401 || status === 403) return "refused";
  if (status === null && err?.response) return "blocked"; // SDK GoogleGenerativeAIResponseError
  return "transient";
}

// Raised when no model in the chain can answer for the rest of the run.
export class GeminiChainExhausted extends Error {
  constructor(reasons) {
    super(`No Gemini model left: ${[...reasons].map(([m, r]) => `${m} (${r})`).join(", ")}`);
    this.name = "GeminiChainExhausted";
    this.reasons = reasons;
  }
}

// Raised when the run's time budget is spent; no further call is started.
export class GeminiDeadlineReached extends Error {
  constructor() {
    super("Gemini time budget for this run is spent");
    this.name = "GeminiDeadlineReached";
  }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// Shared across calls in one run, so a model that is out of quota or retired
// is skipped for later items instead of being asked again.
export function createChainState() {
  return { dead: new Map(), warned: new Set() };
}

/**
 * Ask each model in turn until one returns usable text.
 * call(model, prompt) -> Promise<string>; it throws on API errors.
 * accept(text) -> boolean; an answer it rejects moves on to the next model.
 * deadline: epoch ms after which no new call starts (GeminiDeadlineReached).
 * Throws GeminiChainExhausted when every model is out for the run; otherwise
 * throws the last error when this prompt failed on every model.
 */
export async function generateWithFallback({
  prompt,
  call,
  models = geminiModels(),
  state = createChainState(),
  accept = (text) => text.trim().length > 0,
  maxRetries = 2,
  backoffMs = 5000,
  sleep = sleepMs,
  log = console.log,
  deadline = Infinity,
  now = Date.now,
}) {
  const warnOnce = (model, kind, detail) => {
    const key = `${model}:${kind}`;
    if (state.warned.has(key)) return;
    state.warned.add(key);
    log(`::warning title=Gemini fallback (${kind})::${model}: ${detail}`);
  };

  let lastErr = null;
  for (const model of models) {
    if (state.dead.has(model)) continue;
    for (let attempt = 0; ; attempt++) {
      if (now() >= deadline) throw new GeminiDeadlineReached();
      try {
        const text = (await call(model, prompt)) ?? "";
        if (accept(text)) return { text: text.trim(), model };
        lastErr = new Error(`${model} returned no usable answer`);
        warnOnce(model, "unusable answer", "empty or not the expected format; trying the next model");
        break;
      } catch (err) {
        lastErr = err;
        const kind = classifyGeminiError(err);
        const detail = (err?.message ?? String(err)).slice(0, 300);
        if (kind === "daily-quota" || kind === "gone") {
          state.dead.set(model, kind);
          warnOnce(model, kind, detail);
          break;
        }
        if (kind === "refused" || kind === "blocked") {
          warnOnce(model, kind, detail);
          break;
        }
        if (attempt >= maxRetries) {
          warnOnce(model, kind, `${detail} (gave up after ${maxRetries + 1} tries)`);
          break;
        }
        const waitMs =
          kind === "rate-limit"
            ? parseRetryDelay(err?.message) ?? Math.min(30000 * (attempt + 1), 90000)
            : backoffMs * 2 ** attempt;
        log(`    ${kind === "rate-limit" ? "Rate limited" : "Gemini error"} (${model}). Waiting ${Math.round(waitMs / 1000)}s (attempt ${attempt + 1}/${maxRetries})...`);
        await sleep(waitMs);
      }
    }
  }
  if (models.every((m) => state.dead.has(m))) throw new GeminiChainExhausted(state.dead);
  throw lastErr ?? new Error("No Gemini models configured");
}
