import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_GEMINI_MODELS,
  GeminiChainExhausted,
  GeminiDeadlineReached,
  classifyGeminiError,
  createChainState,
  generateWithFallback,
  geminiModels,
} from "../lib/gemini-chain.mjs";

// Errors shaped like @google/generative-ai 0.24's GoogleGenerativeAIFetchError:
// a numeric status, and the API's message plus JSON details in .message.
const apiError = (status, text) =>
  Object.assign(new Error(`[GoogleGenerativeAI Error]: Error fetching from https://x: [${status} X] ${text}`), { status });
const dailyQuota = () => apiError(429, 'Quota exceeded [{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]');
const perMinute = () => apiError(429, "Resource exhausted. Please retry in 7.5s.");
const blocked = () => Object.assign(new Error("[GoogleGenerativeAI Error]: Candidate was blocked due to SAFETY"), { response: {} });

// call() stub: each model answers from its own queue; an Error is thrown.
function script(answers) {
  const calls = [];
  const call = async (model, prompt) => {
    calls.push(model);
    const next = answers[model]?.shift();
    if (next === undefined) throw new Error(`unexpected call to ${model}`);
    if (next instanceof Error) throw next;
    return next;
  };
  return { call, calls };
}

const quiet = () => {};
const noWait = async () => {};
const opts = (over) => ({ prompt: "p", sleep: noWait, log: quiet, ...over });

test("default chain is three current models, none retired", () => {
  assert.deepEqual(DEFAULT_GEMINI_MODELS, ["gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.8-flash"]);
  for (const retired of ["gemini-2.0-flash", "gemini-2.0-flash-lite", "gemini-2.5-flash", "gemini-1.5-flash"]) {
    assert.ok(!DEFAULT_GEMINI_MODELS.includes(retired), retired);
  }
  assert.equal(new Set(DEFAULT_GEMINI_MODELS).size, 3);
});

test("GEMINI_MODELS overrides the chain; blank falls back to defaults", () => {
  assert.deepEqual(geminiModels({ GEMINI_MODELS: " a , b,," }), ["a", "b"]);
  assert.deepEqual(geminiModels({ GEMINI_MODELS: " " }), DEFAULT_GEMINI_MODELS);
  assert.deepEqual(geminiModels({}), DEFAULT_GEMINI_MODELS);
});

test("classifies the errors the SDK throws", () => {
  assert.equal(classifyGeminiError(dailyQuota()), "daily-quota");
  assert.equal(classifyGeminiError(perMinute()), "rate-limit");
  assert.equal(classifyGeminiError(apiError(404, "no longer available to new users")), "gone");
  assert.equal(classifyGeminiError(apiError(400, "Thinking level is not supported")), "refused");
  assert.equal(classifyGeminiError(apiError(503, "high demand")), "transient");
  assert.equal(classifyGeminiError(new Error("fetch failed")), "transient");
  assert.equal(classifyGeminiError(blocked()), "blocked");
  // status only in the message text still classifies
  assert.equal(classifyGeminiError(new Error("Error fetching from https://x: [404 Not Found] gone")), "gone");
});

test("primary answers: one call, no fallback", async () => {
  const { call, calls } = script({ "gemini-3.5-flash-lite": ['  {"relevant": true}  '] });
  const out = await generateWithFallback(opts({ call }));
  assert.deepEqual(out, { text: '{"relevant": true}', model: "gemini-3.5-flash-lite" });
  assert.deepEqual(calls, ["gemini-3.5-flash-lite"]);
});

test("retired primary (404) falls back, is annotated once, and is skipped for later items", async () => {
  const logs = [];
  const state = createChainState();
  const { call, calls } = script({
    "gemini-3.5-flash-lite": [apiError(404, "gone")],
    "gemini-3.6-flash": ["{}", "{}"],
  });
  await generateWithFallback(opts({ call, state, log: (l) => logs.push(l) }));
  await generateWithFallback(opts({ call, state, log: (l) => logs.push(l) }));
  assert.deepEqual(calls, ["gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.6-flash"]);
  assert.equal(logs.filter((l) => l.startsWith("::warning title=Gemini fallback (gone)::gemini-3.5-flash-lite")).length, 1);
});

test("400 moves on without retrying and without killing the model for the run", async () => {
  const state = createChainState();
  const { call, calls } = script({
    "gemini-3.5-flash-lite": [apiError(400, "bad"), "{}"],
    "gemini-3.6-flash": ["{}"],
  });
  await generateWithFallback(opts({ call, state }));
  await generateWithFallback(opts({ call, state }));
  assert.deepEqual(calls, ["gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.5-flash-lite"]);
});

test("503s are retried with backoff, then the next model answers", async () => {
  const waits = [];
  const { call, calls } = script({
    "gemini-3.5-flash-lite": [apiError(503, "x"), apiError(503, "x"), apiError(503, "x")],
    "gemini-3.6-flash": ["{}"],
  });
  const out = await generateWithFallback(opts({ call, sleep: async (ms) => waits.push(ms) }));
  assert.equal(out.model, "gemini-3.6-flash");
  assert.deepEqual(calls, ["gemini-3.5-flash-lite", "gemini-3.5-flash-lite", "gemini-3.5-flash-lite", "gemini-3.6-flash"]);
  assert.deepEqual(waits, [5000, 10000]);
});

test("a 503 then success stays on the primary", async () => {
  const { call, calls } = script({ "gemini-3.5-flash-lite": [apiError(503, "x"), "{}"] });
  const out = await generateWithFallback(opts({ call }));
  assert.equal(out.model, "gemini-3.5-flash-lite");
  assert.equal(calls.length, 2);
});

test("network errors are treated like 503s", async () => {
  const { call } = script({
    "gemini-3.5-flash-lite": [new Error("fetch failed"), new Error("fetch failed"), new Error("fetch failed")],
    "gemini-3.6-flash": ["{}"],
  });
  assert.equal((await generateWithFallback(opts({ call }))).model, "gemini-3.6-flash");
});

test("per-minute 429 waits the suggested delay and retries the same model", async () => {
  const waits = [];
  const { call, calls } = script({ "gemini-3.5-flash-lite": [perMinute(), "{}"] });
  const out = await generateWithFallback(opts({ call, sleep: async (ms) => waits.push(ms) }));
  assert.equal(out.model, "gemini-3.5-flash-lite");
  assert.deepEqual(waits, [7500]);
  assert.equal(calls.length, 2);
});

test("daily quota on the primary goes straight to the next model", async () => {
  const { call, calls } = script({ "gemini-3.5-flash-lite": [dailyQuota()], "gemini-3.6-flash": ["{}"] });
  const out = await generateWithFallback(opts({ call }));
  assert.equal(out.model, "gemini-3.6-flash");
  assert.deepEqual(calls, ["gemini-3.5-flash-lite", "gemini-3.6-flash"]);
});

test("a safety block or an unusable answer tries the next model", async () => {
  const { call, calls } = script({
    "gemini-3.5-flash-lite": [blocked()],
    "gemini-3.6-flash": ["Sorry, I can't help with that."],
    "gemini-3.8-flash": ['{"relevant": false}'],
  });
  const out = await generateWithFallback(opts({ call, accept: (t) => /\{[\s\S]*\}/.test(t) }));
  assert.deepEqual(out, { text: '{"relevant": false}', model: "gemini-3.8-flash" });
  assert.deepEqual(calls, ["gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.8-flash"]);
});

test("every model out of quota or retired: GeminiChainExhausted, and the next item makes no calls", async () => {
  const state = createChainState();
  const { call, calls } = script({
    "gemini-3.5-flash-lite": [dailyQuota()],
    "gemini-3.6-flash": [apiError(404, "gone")],
    "gemini-3.8-flash": [dailyQuota()],
  });
  await assert.rejects(generateWithFallback(opts({ call, state })), (err) => {
    assert.ok(err instanceof GeminiChainExhausted);
    assert.match(err.message, /gemini-3\.6-flash \(gone\)/);
    return true;
  });
  await assert.rejects(generateWithFallback(opts({ call, state })), GeminiChainExhausted);
  assert.equal(calls.length, 3);
});

test("an item that fails on every model for passing reasons rethrows without ending the run", async () => {
  const state = createChainState();
  const fail = () => [apiError(503, "x"), apiError(503, "x"), apiError(503, "x")];
  const { call, calls } = script({ "gemini-3.5-flash-lite": fail(), "gemini-3.6-flash": fail(), "gemini-3.8-flash": fail() });
  await assert.rejects(generateWithFallback(opts({ call, state })), (err) => {
    assert.ok(!(err instanceof GeminiChainExhausted));
    assert.equal(err.status, 503);
    return true;
  });
  assert.equal(calls.length, 9);
  assert.equal(state.dead.size, 0);
});

test("past the deadline no new call starts, including retries in progress", async () => {
  const before = script({ "gemini-3.5-flash-lite": ["{}"] });
  await assert.rejects(generateWithFallback(opts({ call: before.call, deadline: 1000, now: () => 1000 })), GeminiDeadlineReached);
  assert.equal(before.calls.length, 0);

  let clock = 0;
  const { call, calls } = script({ "gemini-3.5-flash-lite": [apiError(503, "x"), "{}"] });
  const slow = async (m, p) => { clock = 2000; return call(m, p); }; // first call runs past the deadline
  await assert.rejects(generateWithFallback(opts({ call: slow, deadline: 1500, now: () => clock })), GeminiDeadlineReached);
  assert.equal(calls.length, 1);
});
