// Optional search layer: when a Tavily key is available (server or visitor), searches run here
// and the results are handed to the AI, instead of the AI's own built-in web search.
const SERVER_KEY = process.env.TAVILY_API_KEY;
// Normal vs deep research: deep reads more results and more of each page.
const LIMITS = {
  normal: { results: 6, chars: 2500 },
  deep: { results: 10, chars: 4000 },
};
// Deep research: how many names get their own rating search, and how many searches run at once.
const DEEP_MAX_NAMES = 25;
const DEEP_BATCH = 5;

export const tavilyInfo = { hasServerKey: Boolean(SERVER_KEY), serverKey: SERVER_KEY };

async function searchOnce(apiKey, query, signal, maxResults = LIMITS.normal.results) {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    // chunks_per_source returns the passages most relevant to the query (e.g. the rating line), not just the page intro.
    body: JSON.stringify({ query, search_depth: "advanced", max_results: maxResults, chunks_per_source: 3 }),
    signal,
  });
  if (!res.ok) {
    if (res.status === 401) throw new Error("Invalid Tavily API key");
    if (res.status === 429 || res.status === 432) throw new Error("Tavily quota reached");
    throw new Error(`Tavily API error ${res.status}`);
  }
  return (await res.json()).results || [];
}

// Doctor review/listing sites patients use, picked from the area the user typed.
const DOCTOR_SITES = [
  { match: /india|hyderabad|mumbai|delhi|bangalore|bengaluru|chennai|kolkata|pune|ahmedabad|jaipur|lucknow|noida|gurgaon|gurugram|kochi|telangana|maharashtra|karnataka|kerala|tamil/i, sites: ["Practo", "JustDial", "Lybrate"] },
  { match: /\buk\b|united kingdom|england|scotland|wales|london|manchester|birmingham|leeds|glasgow|liverpool|edinburgh|bristol/i, sites: ["Doctify", "Top Doctors", "NHS"] },
  { match: /gulf|uae|dubai|abu dhabi|sharjah|ajman|saudi|riyadh|jeddah|dammam|qatar|doha|oman|muscat|kuwait|bahrain|manama/i, sites: ["Okadoc", "Vezeeta"] },
];

function queriesFor(mode, { business, location, industry, clinic }) {
  if (mode === "doctor") {
    const sites = DOCTOR_SITES.find((s) => s.match.test(location))?.sites || ["Google reviews"];
    const name = business.replace(/^dr\.?\s+/i, ""); // the user may already have typed "Dr."
    // Two queries on the target, the rest build a 20-25 doctor list for the area.
    return [
      `Dr ${name} ${industry} ${clinic || ""} ${location} reviews rating`.replace(/\s+/g, " "),
      `"Dr ${name}" ${location} Google reviews rating`,
      `Dr ${name} ${industry} qualifications experience consultation fee`,
      `best ${industry} doctors in ${location}`,
      `top 25 ${industry} in ${location} list`,
      `${industry} doctors ${location} highest rated most reviews`,
      `best hospitals for ${industry} in ${location} doctors`,
      ...sites.map((s) => `${s} ${industry} ${location}`),
    ];
  }
  const category = industry || business;
  return [
    `${business} ${location} reviews pricing`,
    `"${business}" ${location} Google rating reviews`,
    `best ${category} in ${location} competitors`,
    `top rated ${category} ${location} ratings reviews`,
    `${category} market trends ${location}`,
  ];
}

// Runs a few broad queries in parallel; returns text for the prompt plus the source list.
export async function tavilyResearch(apiKey, mode, input, send, signal, deep = false) {
  const limits = deep ? LIMITS.deep : LIMITS.normal;
  const queries = queriesFor(mode, input);
  queries.forEach((q) => send({ type: "search", query: q }));
  send({ type: "progress", message: `Searching the web with Tavily (${queries.length} queries${deep ? ", deep" : ""})...` });

  const results = await Promise.all(queries.map((q) => searchOnce(apiKey, q, signal, limits.results)));
  return { ...collect(results.flat(), limits.chars), searches: queries.length };
}

// Turns raw Tavily results into prompt text, a source list and lowercase page texts for the rating check.
function collect(results, chars) {
  const sources = new Map();
  for (const r of results) {
    if (r.url && !sources.has(r.url)) sources.set(r.url, { title: r.title || r.url, url: r.url, content: r.content || "" });
  }
  const context = [...sources.values()]
    .map((s, i) => `[${i + 1}] ${s.title}\n${s.url}\n${s.content.slice(0, chars)}`)
    .join("\n\n");
  return {
    context,
    sources: new Map([...sources].map(([url, { title }]) => [url, { title, url }])),
    texts: [...sources.values()].map((s) => `${s.title}\n${s.content}`.toLowerCase()),
  };
}

// Every business/doctor named in the report (target first), once each.
export function reportNames(report) {
  const seen = new Map();
  for (const e of [report.target, ...(report.competitors || []), ...(report.ranking || [])]) {
    if (!e?.name) continue;
    const key = normName(e.name);
    if (key && !seen.has(key)) seen.set(key, { name: e.name, clinic: e.clinic && e.clinic !== "Unknown" ? e.clinic : "" });
  }
  return [...seen.values()].slice(0, DEEP_MAX_NAMES);
}

// Deep research: one rating search per name, a few at a time so Tavily isn't flooded.
export async function deepRatingSearch(apiKey, names, location, send, signal) {
  send({ type: "progress", message: `Deep research: searching ratings for ${names.length} names one by one...` });
  const results = [];
  for (let i = 0; i < names.length; i += DEEP_BATCH) {
    const batch = names.slice(i, i + DEEP_BATCH).map(({ name, clinic }) => {
      const q = `${name} ${clinic} ${location} rating reviews`.replace(/\s+/g, " ");
      send({ type: "search", query: q });
      return searchOnce(apiKey, q, signal, 5).catch((err) => {
        if (signal.aborted) throw err;
        console.warn(`[Tavily] deep search failed for "${name}":`, err.message);
        return [];
      });
    });
    results.push(...(await Promise.all(batch)).flat());
    send({ type: "progress", message: `Deep research: ${Math.min(i + DEEP_BATCH, names.length)}/${names.length} names searched` });
  }
  return collect(results, LIMITS.deep.chars);
}

// Fills ratings found by deep research into every matching entry, but only ones the pages really show.
export function applyRatings(report, found, texts) {
  const byName = new Map(found.filter((f) => typeof f.rating === "number").map((f) => [normName(f.name), f]));
  let added = 0, updated = 0;
  for (const e of [report.target, ...(report.competitors || []), ...(report.ranking || [])]) {
    const f = e && byName.get(normName(e.name));
    if (!f || !ratingSeen(e.name, f.rating, texts)) continue;
    if (e.rating === f.rating && e.review_count === f.review_count) continue;
    if (typeof e.rating === "number") updated++; else added++;
    e.rating = f.rating;
    e.review_count = f.review_count ?? e.review_count ?? null;
  }
  return { added, updated };
}

const normName = (name) => nameTokens(name || "").join(" ");

// ---------- Rating check: keep a rating only if the search results actually show it ----------
const NAME_STOPWORDS = new Set(["dr", "the", "and", "clinic", "hospital", "hospitals", "centre", "center", "care", "pvt", "ltd", "limited", "inc", "llc", "co"]);

function nameTokens(name) {
  return name.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/)
    .filter((w) => w.length >= 3 && !NAME_STOPWORDS.has(w));
}

// Ways a rating like 4.6 can be written on a page: "4.6", "4,6", or 9.2 on a 10-point scale.
function ratingPatterns(rating) {
  const forms = new Set([rating.toFixed(1), rating.toFixed(1).replace(".", ",")]);
  if (Number.isInteger(rating)) forms.add(`${rating}/5`).add(`${rating} star`);
  else forms.add(String(rating));
  const tenScale = (rating * 2).toFixed(1);
  if (Number(tenScale) <= 10) forms.add(`${tenScale}/10`);
  return [...forms].map((f) => new RegExp(`(^|[^\\d.,])${f.replace(/[.\/]/g, "\\$&")}(?![\\d])`));
}

// True when some source mentions this name and shows the rating within ~400 characters of it.
function ratingSeen(name, rating, texts) {
  const tokens = nameTokens(name);
  if (!tokens.length) return false;
  const anchor = tokens.reduce((a, b) => (b.length > a.length ? b : a));
  const patterns = ratingPatterns(rating);
  for (const text of texts) {
    if (!tokens.every((t) => text.includes(t)) && !(tokens.length > 2 && tokens.filter((t) => text.includes(t)).length >= 2)) continue;
    for (let i = text.indexOf(anchor); i !== -1; i = text.indexOf(anchor, i + 1)) {
      const window = text.slice(Math.max(0, i - 400), i + 400);
      if (patterns.some((p) => p.test(window))) return true;
    }
  }
  return false;
}

// Clears ratings (and their review counts) that no search result backs up. Returns how many were kept/removed.
export function verifyRatings(report, texts) {
  const entries = [report.target, ...(report.competitors || []), ...(report.ranking || [])].filter(Boolean);
  let kept = 0, removed = 0;
  for (const e of entries) {
    if (typeof e.rating !== "number") continue;
    if (ratingSeen(e.name, e.rating, texts)) { kept++; continue; }
    e.rating = null;
    e.review_count = null;
    removed++;
  }
  return { kept, removed };
}
