// Google ranking check through Serper (google.serper.dev): where a website ranks on Google
// for given keywords, searched from other countries (international) or from one city (local).
const SERVER_KEY = process.env.SERPER_API_KEY;

export const serperInfo = { hasServerKey: Boolean(SERVER_KEY), serverKey: SERVER_KEY };

// Countries the page offers. gl = Google country code; name doubles as Serper's location.
export const COUNTRIES = {
  in: "India",
  ae: "United Arab Emirates",
  sa: "Saudi Arabia",
  qa: "Qatar",
  om: "Oman",
  kw: "Kuwait",
  bh: "Bahrain",
  gb: "United Kingdom",
  us: "United States",
};

export const MAX_KEYWORDS = 5;
export const MAX_COUNTRIES = 6;
// Results are fetched 10 at a time and paging stops once the site is found, so a top-10 site costs 1 search.
const MAX_PAGES = 10; // checks the top 100 (Google pages 1-10)
const PARALLEL = 4;

async function serper(apiKey, endpoint, body, signal) {
  const res = await fetch(`https://google.serper.dev/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": apiKey },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const err = new Error(
      res.status === 401 || res.status === 403 ? "Invalid Serper API key"
        : res.status === 429 ? "Serper rate limit / credits reached"
          : `Serper API error ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// "https://www.Example.com/page" -> "example.com"
export function domainOf(url) {
  try {
    const full = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    return new URL(full).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

const isOurs = (link, domain) => {
  const host = domainOf(link || "");
  return Boolean(host) && (host === domain || host.endsWith(`.${domain}`));
};

// Arabic keywords are searched in Arabic so Google returns the results Arabic speakers see.
const languageOf = (keyword) => (/[؀-ۿ]/.test(keyword) ? "ar" : "en");

// Organic Google position of `domain` for one keyword from one place.
async function organicRank(apiKey, keyword, place, domain, signal) {
  const base = { q: keyword, gl: place.gl, hl: languageOf(keyword), ...(place.location && { location: place.location }) };
  const top = [];
  let seen = 0;
  let searches = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await serper(apiKey, "search", { ...base, page }, signal);
    searches++;
    const organic = data.organic || [];
    let hit = null;
    for (const r of organic) {
      seen++;
      if (top.length < 3) top.push({ title: r.title, domain: domainOf(r.link), link: r.link });
      if (!hit && isOurs(r.link, domain)) hit = { position: seen, page, url: r.link, title: r.title };
    }
    // Finish the page first so "Top 3" is complete even when the site itself is #1.
    if (hit) return { ...hit, top, searches };
    if (organic.length < 5) break; // ran out of results
  }
  return { position: null, page: null, checked: seen, top, searches };
}

// Google Maps (local pack) position, matched by website or business name.
async function mapsRank(apiKey, keyword, place, domain, business, signal) {
  const data = await serper(apiKey, "places", {
    q: keyword, gl: place.gl, hl: languageOf(keyword), ...(place.location && { location: place.location }),
  }, signal);
  const places = data.places || [];
  const nameWords = (business || "").toLowerCase().split(/\s+/).filter((w) => w.length >= 3 && w !== "dr" && w !== "the");
  const idx = places.findIndex((p) =>
    (p.website && isOurs(p.website, domain)) ||
    (nameWords.length && nameWords.every((w) => (p.title || "").toLowerCase().includes(w))));
  return {
    position: idx === -1 ? null : idx + 1,
    checked: places.length,
    top: places.slice(0, 3).map((p) => ({ title: p.title, rating: p.rating ?? null, reviews: p.ratingCount ?? null })),
  };
}

// One keyword from one place. A city Serper doesn't recognise is retried country-wide and flagged.
async function checkOne(apiKey, job, domain, business, withMaps, signal) {
  const run = async (place) => ({
    organic: await organicRank(apiKey, job.keyword, place, domain, signal),
    maps: withMaps ? await mapsRank(apiKey, job.keyword, place, domain, business, signal).catch((err) => {
      if (signal.aborted) throw err;
      return { error: err.message };
    }) : null,
  });
  try {
    return { ...job, ...(await run(job.place)) };
  } catch (err) {
    if (signal.aborted) throw err;
    if (err.status === 400 && job.place.location && job.place.city) {
      const fallback = { gl: job.place.gl, location: COUNTRIES[job.place.gl] };
      return { ...job, note: `City "${job.place.city}" not recognised by Google — searched country-wide instead.`, ...(await run(fallback)) };
    }
    if (err.status === 401 || err.status === 403 || err.status === 429) throw err; // stops the whole check
    return { ...job, error: err.message };
  }
}

/**
 * input: { website, business?, keywords[], scope: "international"|"local", countries[] (gl codes), city?, country? }
 * Returns one row per keyword x place.
 */
export async function checkRankings(apiKey, input, send, signal) {
  const domain = domainOf(input.website);
  const local = input.scope === "local";
  const places = local
    ? [{ gl: input.country, location: `${input.city}, ${COUNTRIES[input.country]}`, city: input.city, label: `${input.city} (${COUNTRIES[input.country]})` }]
    : input.countries.map((gl) => ({ gl, location: COUNTRIES[gl], label: COUNTRIES[gl] }));

  const jobs = input.keywords.flatMap((keyword) => places.map((place) => ({ keyword, place })));
  send({ type: "progress", message: `Checking ${input.keywords.length} keyword(s) from ${places.length} location(s) on Google${local ? " + Google Maps" : ""}...` });

  const rows = [];
  let done = 0;
  for (let i = 0; i < jobs.length; i += PARALLEL) {
    const batch = await Promise.all(jobs.slice(i, i + PARALLEL).map((job) => checkOne(apiKey, job, domain, input.business, local, signal)));
    for (const r of batch) {
      done++;
      const where = r.organic?.position ? `#${r.organic.position} (page ${r.organic.page})` : r.error ? `error: ${r.error}` : `not in top ${r.organic?.checked ?? 0}`;
      send({ type: "progress", message: `${done}/${jobs.length} · "${r.keyword}" from ${r.place.label}: ${where}` });
      rows.push({
        keyword: r.keyword,
        location: r.place.label,
        organic: r.organic ? { position: r.organic.position, page: r.organic.page, url: r.organic.url ?? null, checked: r.organic.checked ?? null, top: r.organic.top } : null,
        maps: r.maps,
        note: r.note ?? null,
        error: r.error ?? null,
        searches: r.organic?.searches ?? 0,
      });
    }
  }
  return { domain, scope: local ? "local" : "international", rows, depth: MAX_PAGES * 10 };
}
