import { z } from "zod";
import { ReportSchema, DoctorReportSchema } from "../schema.js";

// Ratings are the most-checked numbers in a report, so they must come straight from a source.
const RATING_RULES = `Ratings and review counts (strict):
- Record a rating or review count ONLY when a source you found states it. Copy the number exactly as written (e.g. 4.6, not "about 4.5"), together with the platform and source, e.g. "Rating 4.6/5 from 1,234 Google reviews [source 3]".
- Never estimate, round, average or recall a rating from memory. If no source shows it, write "rating: not found".
- If sources disagree, prefer Google, then the most recent source, and mention the other figure.`;

const RESEARCH_SYSTEM = `You are a senior marketing strategist and competitive-intelligence analyst.
Your job: research a business and its real competitors in a specific location using web search, then write detailed research notes.

Research method:
1. Identify the target business: what it sells, positioning, price tier, reputation (Google/Yelp/Trustpilot ratings if available), website, social presence.
2. Find 4-6 REAL competitors that operate in or serve the same location (direct competitors first, then 1-2 notable indirect/online alternatives). Never invent businesses; only include ones you found evidence for.
3. For each competitor gather: website, offering, pricing signals, target audience, unique selling proposition, review ratings and review themes, marketing channels (SEO, social, ads, local listings, partnerships), and any recent news.
4. Research the local market: demand trends, customer segments, seasonality, and gaps nobody is serving well.

Be specific and factual. When a figure is an estimate, say so. Prefer recent sources.
${RATING_RULES}
Write thorough plain-text research notes covering everything above, organized by business.`;

const FORMAT_SYSTEM = `You convert competitive research notes into a structured marketing competitive analysis report.
Rules:
- Use only facts present in the notes; when a value is unknown use null (or "Unknown" for required text) rather than inventing it.
- Scores are 1-10 comparative judgments across the target and its competitors on the same scale, justified by the notes.
- "rating" and "review_count" are copied exactly from the notes; null when the notes say not found. review_count names the platform (e.g. "1,234 Google reviews").
- Recommendations must be concrete, actionable marketing moves for the TARGET business that exploit specific competitor weaknesses or market gaps. Give 5-8 of them.
- Write concisely: short sentences, no filler.`;

const DOCTOR_RESEARCH_SYSTEM = `You are a healthcare marketing analyst.
Your job: research one doctor and the rival doctors of the same specialty in the area the user chose, using web search, then write detailed research notes.

Area rule: cover exactly the area given. A city means rivals practising in that city; a country or region (e.g. India, UK, Gulf) means the most prominent rivals across it.

Research method:
1. Identify the target doctor: specialty, qualifications, years of experience, clinic/hospital, consultation fee, public rating and review count, what patients praise and complain about, and where they are listed online.
2. Build a list of 20-25 REAL doctors of the same specialty in that area (the target included), the ones patients compare. For each one note: clinic/hospital, rating, review count, years of experience, consultation fee. Never invent doctors; only include ones you found evidence for. If fewer than 20 can be found, list as many as you found.
3. For the 4-6 doctors closest to the target in standing (just above and just below), gather full details as in step 1.
4. Use the review and listing sites patients use in that country (India: Practo, JustDial, Lybrate; UK: NHS, Doctify, Top Doctors; Gulf: Okadoc, Vezeeta, Bayzat/health authority listings), plus Google reviews and hospital pages.

Only use public professional information (listings, reviews, credentials). Do not collect personal or private details.
Be specific and factual. When a figure is an estimate, say so.
${RATING_RULES}
Write thorough plain-text research notes, organized by doctor.`;

const DOCTOR_FORMAT_SYSTEM = `You convert doctor research notes into a structured competitive comparison report.
Rules:
- Use only facts present in the notes; when a value is unknown use null (or "Unknown" for required text) rather than inventing it.
- Scores are 1-10 comparative judgments across the target doctor and the rivals on the same scale, justified by the notes.
- "rating" and "review_count" are copied exactly from the notes; null when the notes say not found. review_count names the platform (e.g. "450 Practo reviews").
- "ranking" lists 20-25 doctors from the notes (fewer only if the notes have fewer), target included, from strongest to weakest. Rank on the same evidence for everyone: rating, review count, experience, credentials, listings. Do not favour the target; mark it with is_target true. If the target would fall outside the list, still include it as the last entry with is_target true.
- "competitors" holds full profiles of the 4-6 rivals ranked closest to the target (just above and just below it).
- Recommendations are concrete moves for the TARGET doctor to win patients over specific rivals (reviews, listings, website, timings, teleconsult, referrals). Give 5-8 of them, ethical and within medical advertising rules.
- Write concisely: short sentences, no filler.`;

// Deep research: reads ratings for a list of names out of per-name search results.
const RATINGS_SYSTEM = `You read web search results and pull out the public review rating of each listed business or doctor.
Rules:
- Only use a rating and review count that the search results state for THAT exact business/doctor. Copy the numbers exactly.
- Rating is out of 5 (convert a 10-point score by halving it). review_count names the platform, e.g. "1,234 Google reviews".
- If several platforms show a rating, prefer Google, then the platform with the most reviews.
- If the results don't show a rating for a name, return rating null and review_count null. Never guess.
- Return one entry per listed name, using the name exactly as listed.`;

const RatingsSchema = z.object({
  ratings: z.array(z.object({
    name: z.string(),
    rating: z.number().nullable(),
    review_count: z.string().nullable(),
  })),
});

// Plain JSON Schema for a report (without zod's $schema marker).
function jsonSchemaOf(schema) {
  const { $schema, ...json } = z.toJSONSchema(schema);
  return json;
}

// Everything that differs between analysis modes: prompts and report schema.
export const MODES = {
  business: { researchSystem: RESEARCH_SYSTEM, formatSystem: FORMAT_SYSTEM, schema: ReportSchema },
  doctor: { researchSystem: DOCTOR_RESEARCH_SYSTEM, formatSystem: DOCTOR_FORMAT_SYSTEM, schema: DoctorReportSchema },
  // Not a user-facing mode: the deep-research rating step reuses buildReport with this format.
  ratings: { formatSystem: RATINGS_SYSTEM, schema: RatingsSchema },
};
for (const m of Object.values(MODES)) {
  m.jsonObject = jsonSchemaOf(m.schema);
  m.jsonString = JSON.stringify(m.jsonObject);
}

export function researchPrompt(brief, useSearch, maxSearches, webContext) {
  if (webContext) {
    return `${brief}\n\n<web_results>\n${webContext}\n</web_results>\n\nThese are live web search results. Base the research notes on them; where they are silent, you may use your own knowledge but flag it as unverified (never for ratings or review counts — those come only from these results). Only name competitors you found evidence for. Write the research notes now.`;
  }
  if (!useSearch) {
    return `${brief}\n\nWeb search is unavailable, so use your own knowledge. Only name competitors you are confident really exist in this location, and flag anything uncertain. Write the research notes now.`;
  }
  const limit = maxSearches
    ? ` You have at most ${maxSearches} web searches, so make each query broad enough to cover several competitors at once.`
    : "";
  return `${brief}\n\nResearch this and its competitors now.${limit}`;
}

export const reportPrompt = (brief, notesText, sourceList) =>
  `${brief}\n\n<research_notes>\n${notesText}\n</research_notes>\n\n<sources>\n${sourceList}\n</sources>\n\nProduce the competitive analysis report.`;

// Pulls the JSON object out of a model reply and validates it against the mode's schema; null if unusable.
export function parseReport(text, schema) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) {
    console.warn("Report reply had no JSON object. Starts with:", text.slice(0, 200));
    return null;
  }
  let data;
  try {
    data = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    console.warn("Report JSON did not parse:", err.message);
    return null;
  }
  const result = schema.safeParse(data);
  if (!result.success) console.warn("Report failed validation:", result.error.issues.slice(0, 3));
  return result.success ? result.data : null;
}
