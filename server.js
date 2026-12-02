import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sampleReport } from "./sample.js";
import { claudeInfo, createClaude } from "./providers/claude.js";
import { geminiInfo, createGemini } from "./providers/gemini.js";
import { tavilyInfo, tavilyResearch, verifyRatings, reportNames, deepRatingSearch, applyRatings } from "./providers/tavily.js";
import { MODES } from "./providers/shared.js";
import { serperInfo, checkRankings, COUNTRIES, MAX_KEYWORDS, MAX_COUNTRIES, domainOf } from "./providers/serper.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

// Fallback order. Each entry builds a provider for a given key (or the server key when none is given).
const PROVIDER_TYPES = [
  { info: claudeInfo, create: createClaude },
  { info: geminiInfo, create: createGemini },
];
const HAS_SERVER_KEYS = PROVIDER_TYPES.some((t) => t.info.hasServerKey);

const cleanKey = (k) => (typeof k === "string" ? k.trim().slice(0, 400) : "");

// Visitor keys are used for this request only and never stored or logged.
// If the visitor sends any key, server keys are NOT mixed in, so the owner's keys are never spent on their behalf.
function buildProviders(apiKeys = {}) {
  const visitor = { claude: cleanKey(apiKeys.claude), gemini: cleanKey(apiKeys.gemini) };
  const usingVisitorKeys = Boolean(visitor.claude || visitor.gemini);
  return PROVIDER_TYPES
    .map(({ info, create }) => {
      if (usingVisitorKeys) return visitor[info.id] ? create(visitor[info.id]) : null;
      return create();
    })
    .filter(Boolean);
}

const app = express();
app.use(express.json({ limit: "100kb" }));
app.use(express.static(path.join(here, "public")));

// One NDJSON line per event so the browser can show live progress.
function sender(res) {
  return (event) => res.write(JSON.stringify(event) + "\n");
}

app.get("/api/status", (_req, res) => {
  const serverProviders = PROVIDER_TYPES.filter((t) => t.info.hasServerKey).map((t) => t.info);
  res.json({
    live: HAS_SERVER_KEYS,
    model: serverProviders[0]?.model ?? null,
    providers: serverProviders.map((p) => ({ id: p.id, label: p.label, model: p.model })),
    tavily: tavilyInfo.hasServerKey,
    serper: serperInfo.hasServerKey,
    // Every provider the page can accept a visitor key for.
    supported: PROVIDER_TYPES.map((t) => ({ id: t.info.id, label: t.info.label, model: t.info.model })),
  });
});

app.get("/api/sample", (_req, res) => {
  res.json(sampleReport);
});

// Runs one pipeline step on each provider in order until one returns a usable result.
async function withProviderFallback(providers, step, run, send, signal) {
  const failures = [];
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    let reason;
    try {
      const result = await run(p);
      if (result) return { provider: p, result };
      reason = "no usable result";
    } catch (err) {
      if (signal.aborted || p.isAbort(err)) throw err;
      console.error(`[${p.label}] ${step} failed:`, err);
      reason = p.describeError(err);
    }
    failures.push(`${p.label}: ${reason}`);
    const next = providers[i + 1];
    if (next) send({ type: "progress", message: `⚠ ${p.label} failed (${reason}) — switching to ${next.label}...` });
  }
  const err = new Error(`All AI providers failed — ${failures.join(" · ")}`);
  err.userFacing = true;
  throw err;
}

app.post("/api/analyze", async (req, res) => {
  const body = req.body || {};
  const modeId = body.mode === "doctor" ? "doctor" : "business";
  const mode = MODES[modeId];
  const deep = body.deep === true || body.deep === "on";
  // Doctor mode reuses the business fields: name -> business, specialty -> industry, profile link -> website.
  const { business, location, industry, website, clinic, notes, apiKeys } = modeId === "doctor"
    ? { ...body, business: body.doctor, industry: body.specialty, website: body.profile }
    : body;
  const providers = buildProviders(apiKeys);
  if (!providers.length) {
    return res.status(400).json({ error: "Add your Claude or Gemini API key in the \"Your API keys\" section to run a live analysis." });
  }
  if (modeId === "doctor" && (!business?.trim() || !industry?.trim() || !location?.trim())) {
    return res.status(400).json({ error: "Doctor name, specialty and area are required." });
  }
  if (!business?.trim() || !location?.trim()) {
    return res.status(400).json({ error: "Business name and location are required." });
  }

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  const send = sender(res);

  const controller = new AbortController();
  const { signal } = controller;
  const started = Date.now();
  // Keep the connection alive (and the user informed) during long silent model calls.
  const heartbeat = setInterval(() => {
    send({ type: "heartbeat", elapsed: Math.round((Date.now() - started) / 1000) });
  }, 10_000);
  res.on("close", () => { if (!res.writableFinished) controller.abort(); clearInterval(heartbeat); });

  const brief = (modeId === "doctor" ? [
    `Target doctor: ${business.trim()}`,
    `Specialty: ${industry.trim()}`,
    `Area to cover: ${location.trim()}`,
    clinic?.trim() && `Clinic / hospital: ${clinic.trim()}`,
    website?.trim() && `Profile / website: ${website.trim()}`,
    notes?.trim() && `Extra context from the user: ${notes.trim()}`,
  ] : [
    `Target business: ${business.trim()}`,
    `Location: ${location.trim()}`,
    industry?.trim() && `Industry / category: ${industry.trim()}`,
    website?.trim() && `Website: ${website.trim()}`,
    notes?.trim() && `Extra context from the user: ${notes.trim()}`,
  ]).filter(Boolean).join("\n");

  try {
    // ---------- Phase 1: live research with web search ----------
    const subject = modeId === "doctor" ? "the doctor and rival doctors in the area" : "the business and its local market";
    send({ type: "stage", stage: "research", message: `Researching ${subject} (${providers[0].label}${providers[0].usesVisitorKey ? ", your key" : ""})...` });

    // Visitor's Tavily key first; the server's Tavily key (like the AI server keys) isn't spent on visitor-key runs.
    const tavilyKey = cleanKey(apiKeys?.tavily) || (!providers[0].usesVisitorKey && tavilyInfo.serverKey);
    let web = null;
    if (tavilyKey) {
      try {
        web = await tavilyResearch(tavilyKey, modeId, { business: business.trim(), location: location.trim(), industry: industry?.trim(), clinic: clinic?.trim() }, send, signal, deep);
      } catch (err) {
        if (signal.aborted) return;
        console.error("[Tavily] search failed:", err);
        send({ type: "progress", message: `⚠ Tavily search failed (${err.message}) — using the AI's own web search instead...` });
      }
    }

    const researched = await withProviderFallback(providers, "research", async (p) => {
      const found = await p.research(mode, brief, send, signal, web);
      return found.notesText.trim() ? found : null;
    }, send, signal);
    if (signal.aborted) return;

    const { notesText, sources, searches, liveSearch } = researched.result;
    send({ type: "progress", message: liveSearch
      ? `Research complete via ${researched.provider.label}: ${searches} searches, ${sources.size} sources`
      : `Research complete via ${researched.provider.label} (from model knowledge)` });

    // ---------- Phase 2: structure into a report ----------
    send({ type: "stage", stage: "analysis", message: "Scoring competitors and building your strategy..." });

    const sourceList = [...sources.values()].slice(0, 40)
      .map((s, i) => `[${i + 1}] ${s.title}`).join("\n");

    const built = await withProviderFallback(providers, "report", async (p) => {
      const report = await p.buildReport(mode, brief, notesText, sourceList, send, signal);
      if (report || signal.aborted) return report;
      send({ type: "progress", message: "Report needed a second pass, retrying..." });
      return p.buildReport(mode, brief, notesText, sourceList, send, signal);
    }, send, signal);
    if (signal.aborted) return;

    // With Tavily we hold the raw page text, so drop any rating it doesn't actually show.
    if (web?.texts) {
      const { kept, removed } = verifyRatings(built.result, web.texts);
      if (kept || removed) send({ type: "progress", message: `Ratings checked against sources: ${kept} confirmed${removed ? `, ${removed} not found in sources (removed)` : ""}` });
    }

    // ---------- Phase 3 (deep research only): search every name for its own rating ----------
    if (deep && !web) {
      send({ type: "progress", message: "⚠ Deep research needs Tavily web search, which isn't available for this run — skipping the extra rating searches." });
    } else if (deep) {
      send({ type: "stage", stage: "analysis", message: "Deep research: checking each competitor's rating..." });
      try {
        const names = reportNames(built.result);
        const found = await deepRatingSearch(tavilyKey, names, location.trim(), send, signal);
        if (signal.aborted) return;
        if (found.texts.length) {
          const ratingsBrief = `Find the public review rating for each of these (area: ${location.trim()}):\n${names.map((n) => `- ${n.name}${n.clinic ? ` (${n.clinic})` : ""}`).join("\n")}\n\nReturn the ratings JSON described in your instructions, not a report.`;
          const read = await withProviderFallback(providers, "deep ratings", (p) =>
            p.buildReport(MODES.ratings, ratingsBrief, found.context, "", send, signal), send, signal);
          if (signal.aborted) return;
          const { added, updated } = applyRatings(built.result, read.result.ratings, found.texts);
          for (const [url, s] of found.sources) if (!sources.has(url)) sources.set(url, s);
          send({ type: "progress", message: `Deep research done: ${added} ratings added, ${updated} corrected (all confirmed in sources)` });
        }
      } catch (err) {
        if (signal.aborted) return;
        console.error("[Deep research] rating step failed:", err);
        send({ type: "progress", message: `⚠ Deep research rating step failed (${err.message}) — showing the normal report.` });
      }
    }

    send({
      type: "result",
      report: {
        ...built.result,
        mode: modeId,
        live_search: liveSearch,
        ai: {
          research: `${researched.provider.label} (${researched.provider.model})`,
          report: `${built.provider.label} (${built.provider.model})`,
          fallback_used: researched.provider !== providers[0] || built.provider !== providers[0],
        },
        sources: [...sources.values()],
        generated_at: new Date().toISOString(),
        input: { business, location, industry, website, ...(clinic && { clinic }) },
      },
    });
  } catch (err) {
    if (signal.aborted) return;
    if (!err.userFacing) console.error(err);
    send({ type: "error", message: err.message || "Unexpected error" });
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
});

// Google ranking check (Serper): where a website ranks for keywords, from other countries or from one city.
app.post("/api/rank", async (req, res) => {
  const body = req.body || {};
  const apiKey = cleanKey(body.apiKeys?.serper) || serperInfo.serverKey;
  if (!apiKey) {
    return res.status(400).json({ error: "Google ranking needs a Serper API key. Add SERPER_API_KEY to the server's .env file, or enter your own Serper key in the \"Your API keys\" section." });
  }
  const website = String(body.website || "").trim().slice(0, 200);
  if (!domainOf(website)) return res.status(400).json({ error: "Enter your website, e.g. myclinic.com" });

  const keywords = [...new Set(String(body.keywords || "").split(/\n|,/).map((k) => k.trim().slice(0, 120)).filter(Boolean))];
  if (!keywords.length) return res.status(400).json({ error: "Enter at least one keyword." });
  if (keywords.length > MAX_KEYWORDS) return res.status(400).json({ error: `Up to ${MAX_KEYWORDS} keywords per check.` });

  const scope = body.scope === "local" ? "local" : "international";
  const countries = [].concat(body.countries || []).filter((c) => COUNTRIES[c]);
  const city = String(body.city || "").trim().slice(0, 120);
  const country = COUNTRIES[body.country] ? body.country : null;
  if (scope === "international" && !countries.length) return res.status(400).json({ error: "Pick at least one country to search from." });
  if (scope === "international" && countries.length > MAX_COUNTRIES) return res.status(400).json({ error: `Up to ${MAX_COUNTRIES} countries per check.` });
  if (scope === "local" && (!city || !country)) return res.status(400).json({ error: "Enter the city and pick its country for a local check." });

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  const send = sender(res);
  const controller = new AbortController();
  res.on("close", () => { if (!res.writableFinished) controller.abort(); });

  try {
    const result = await checkRankings(apiKey, {
      website, business: String(body.business || "").trim().slice(0, 120), keywords, scope, countries, city, country,
    }, send, controller.signal);
    send({ type: "result", rank: { ...result, website, business: body.business || null, generated_at: new Date().toISOString() } });
  } catch (err) {
    if (controller.signal.aborted) return;
    console.error("[Serper] ranking check failed:", err);
    send({ type: "error", message: err.message || "Ranking check failed" });
  } finally {
    res.end();
  }
});

app.listen(PORT, () => {
  console.log(`Competitive Analysis running at http://localhost:${PORT}`);
  const serverProviders = PROVIDER_TYPES.filter((t) => t.info.hasServerKey).map((t) => t.info);
  if (serverProviders.length) {
    console.log(`Server AI keys (in fallback order): ${serverProviders.map((p) => `${p.label} [${p.model}]`).join(" -> ")}`);
  } else {
    console.log("No server API keys - visitors must enter their own Claude/Gemini key in the page.");
  }
  console.log(tavilyInfo.hasServerKey ? "Web search: Tavily" : `Web search: built-in (Claude max searches: ${claudeInfo.maxSearches})`);
  console.log(serperInfo.hasServerKey ? "Google ranking: Serper" : "Google ranking: no SERPER_API_KEY (visitors can enter their own)");
});
