import { GoogleGenAI, ApiError, ThinkingLevel } from "@google/genai";
import { researchPrompt, reportPrompt, parseReport } from "./shared.js";

const MODEL = process.env.GEMINI_MODEL || "gemini-flash-latest";
// Server key (local/private deployments). Visitors can also send their own key per request.
const SERVER_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const RESEARCH_TIMEOUT_MS = 240_000;
const REPORT_TIMEOUT_MS = 150_000;

const isOverloaded = (err) =>
  (err instanceof ApiError && [500, 503, 504].includes(err.status)) ||
  err?.name === "TimeoutError" || /timed? ?out/i.test(err?.message || "");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRetry(fn, send) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isOverloaded(err)) throw err;
      lastErr = err;
      send({ type: "progress", message: "Gemini is busy, retrying..." });
      await sleep(attempt === 0 ? 3000 : 8000);
    }
  }
  throw lastErr;
}

// `mode` (from MODES in shared.js) supplies the prompts and report schema for this analysis type.
async function researchOnce(ai, mode, brief, useSearch, send, signal, webContext) {
  const stream = await ai.models.generateContentStream({
    model: MODEL,
    contents: researchPrompt(brief, useSearch, undefined, webContext),
    config: {
      systemInstruction: mode.researchSystem,
      ...(useSearch && { tools: [{ googleSearch: {} }] }),
      maxOutputTokens: 16000,
      abortSignal: signal,
      httpOptions: { timeout: RESEARCH_TIMEOUT_MS },
    },
  });

  const sources = new Map();
  const queries = new Set();
  let notesText = "";
  let lastReport = 0;

  for await (const chunk of stream) {
    if (signal.aborted) break;
    if (chunk.promptFeedback?.blockReason) {
      throw new Error(`Gemini blocked this request (${chunk.promptFeedback.blockReason})`);
    }
    const meta = chunk.candidates?.[0]?.groundingMetadata;
    for (const q of meta?.webSearchQueries || []) {
      if (!queries.has(q)) { queries.add(q); send({ type: "search", query: q }); }
    }
    for (const g of meta?.groundingChunks || []) {
      if (g.web?.uri && !sources.has(g.web.uri)) sources.set(g.web.uri, { title: g.web.title || g.web.uri, url: g.web.uri });
    }
    if (chunk.text) notesText += chunk.text;
    if (notesText.length - lastReport > 1500) {
      lastReport = notesText.length;
      send({ type: "progress", message: `Writing research notes… (${sources.size} sources so far)` });
    }
  }
  return { notesText, sources, searches: queries.size };
}

async function research(ai, mode, brief, send, signal, web) {
  // Search already done (Tavily): just write notes from those results.
  if (web) {
    const found = await withRetry(() => researchOnce(ai, mode, brief, false, send, signal, web.context), send);
    return { ...found, sources: web.sources, searches: web.searches, liveSearch: true };
  }
  try {
    const found = await withRetry(() => researchOnce(ai, mode, brief, true, send, signal), send);
    return { ...found, liveSearch: true };
  } catch (err) {
    // 429 on a grounded request usually means this key has no Google Search quota; plain calls still work.
    if (!(err instanceof ApiError && err.status === 429)) throw err;
    console.warn("Gemini Google Search rejected (429). Falling back to model knowledge:", err.message);
    send({ type: "progress", message: "⚠ Google Search isn't enabled for this Gemini key — continuing with Gemini's own knowledge (not live-verified)." });
    const found = await withRetry(() => researchOnce(ai, mode, brief, false, send, signal), send);
    return { ...found, liveSearch: false };
  }
}

async function buildReportOnce(ai, mode, brief, notesText, sourceList, signal) {
  const response = await ai.models.generateContent({
    model: MODEL,
    contents: reportPrompt(brief, notesText, sourceList),
    config: {
      systemInstruction: mode.formatSystem,
      responseMimeType: "application/json",
      responseJsonSchema: mode.jsonObject,
      // Doctor reports rank up to 25 doctors, so leave room beyond the business report's size.
      maxOutputTokens: 32000,
      // Formatting existing notes needs little reasoning; keeps this step fast.
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      abortSignal: signal,
      httpOptions: { timeout: REPORT_TIMEOUT_MS },
    },
  });
  return response.text ? parseReport(response.text, mode.schema) : null;
}

const buildReport = (ai, mode, brief, notesText, sourceList, send, signal) =>
  withRetry(() => buildReportOnce(ai, mode, brief, notesText, sourceList, signal), send);

function describeError(err) {
  if (err instanceof ApiError) {
    if (err.status === 400 && /api key/i.test(err.message)) return "Invalid Gemini API key";
    if (err.status === 403) return "This Gemini key doesn't have access";
    if (err.status === 404) return `Gemini model "${MODEL}" not found (check GEMINI_MODEL in .env)`;
    if (err.status === 429) return "Gemini quota reached (429) — check your key's tier at https://aistudio.google.com/usage";
    if (isOverloaded(err)) return "Gemini is overloaded right now";
    return `Gemini API error ${err.status}`;
  }
  if (isOverloaded(err)) return "Gemini timed out";
  return err.message || "Unexpected error";
}

export const geminiInfo = { id: "gemini", label: "Gemini", model: MODEL, hasServerKey: Boolean(SERVER_KEY) };

// Builds a provider bound to one API key: the visitor's key if given, otherwise the server's.
export function createGemini(userKey) {
  const apiKey = userKey || SERVER_KEY;
  if (!apiKey) return null;
  const ai = new GoogleGenAI({ apiKey });
  return {
    ...geminiInfo,
    usesVisitorKey: Boolean(userKey),
    research: (mode, brief, send, signal, web) => research(ai, mode, brief, send, signal, web),
    buildReport: (mode, brief, notesText, sourceList, send, signal) => buildReport(ai, mode, brief, notesText, sourceList, send, signal),
    describeError,
    isAbort: (err) => err?.name === "AbortError",
  };
}
