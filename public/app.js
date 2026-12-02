const $ = (sel) => document.querySelector(sel);
const views = { search: $("#searchView"), progress: $("#progressView"), report: $("#reportView") };
const SCORE_LABELS = {
  pricing_value: "Value for money",
  product_quality: "Product quality",
  brand_strength: "Brand strength",
  digital_presence: "Digital presence",
  customer_experience: "Customer experience",
  innovation: "Innovation",
};
const DOCTOR_SCORE_LABELS = {
  reputation: "Reputation",
  credentials: "Credentials",
  patient_reviews: "Patient reviews",
  online_presence: "Online presence",
  accessibility: "Accessibility",
  value_for_money: "Value for money",
};
const RECENT_KEY = "rivalscope.recent";

let liveMode = false;
let controller = null;

// ---------- utils ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const list = (items) => (items?.length ? `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : `<p class="muted">None found</p>`);
const cap = (s) => { const t = String(s ?? ""); return t.charAt(0).toUpperCase() + t.slice(1); };
const avg = (o) => { const v = Object.values(o || {}); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
const safeUrl = (u) => {
  if (!u) return null;
  const full = /^https?:\/\//i.test(u) ? u : `https://${u}`;
  try { const url = new URL(full); return url.protocol.startsWith("http") ? url.href : null; } catch { return null; }
};

function show(name) {
  Object.entries(views).forEach(([k, el]) => el.classList.toggle("hidden", k !== name));
  window.scrollTo({ top: 0 });
}

// ---------- theme ----------
function applyTheme(t) {
  if (t) document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}
try { applyTheme(localStorage.getItem("rivalscope.theme")); } catch {}
$("#themeBtn").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === "dark"
    : matchMedia("(prefers-color-scheme: dark)").matches;
  const next = dark ? "light" : "dark";
  applyTheme(next);
  try { localStorage.setItem("rivalscope.theme", next); } catch {}
  if (currentReport) renderReport(currentReport);
});

// ---------- mode switch (business / doctor) ----------
const SUBMIT_LABELS = { business: "Analyze competitors →", doctor: "Analyze competitors →", rank: "Check Google ranking →" };
function setMode(mode) {
  $("#modeInput").value = mode;
  $("#form").dataset.mode = mode;
  $("#submitBtn").textContent = SUBMIT_LABELS[mode];
  document.querySelectorAll(".seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
    b.setAttribute("aria-selected", b.dataset.mode === mode);
  });
  document.querySelectorAll(".mode-fields").forEach((f) => {
    const on = f.dataset.mode === mode;
    f.disabled = !on;
    f.classList.toggle("hidden", !on);
  });
}
document.querySelectorAll(".seg-btn").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));

// Google Ranking: International shows the country list, Local shows city + country.
document.querySelectorAll('input[name="scope"]').forEach((r) => r.addEventListener("change", () => {
  document.querySelectorAll(".scope-box").forEach((box) => box.classList.toggle("hidden", box.dataset.scope !== r.value || !r.checked));
}));

// ---------- API keys (bring your own key) ----------
// Keys live only in these inputs unless the visitor opts in to "Remember", which uses this browser's localStorage.
const KEYS_STORE = "rivalscope.keys";
const keyInputs = { claude: $("#claudeKey"), gemini: $("#geminiKey"), tavily: $("#tavilyKey"), serper: $("#serperKey") };

function userKeys() {
  return Object.fromEntries(Object.entries(keyInputs).map(([k, input]) => [k, input.value.trim()]));
}
let serverSerper = false; // the server has its own SERPER_API_KEY
// Tavily only searches, so an AI key (Claude or Gemini) is what makes a live analysis possible.
const hasUserKey = () => Boolean(userKeys().claude || userKeys().gemini);
const hasAnyKey = () => Object.values(userKeys()).some(Boolean);

function persistKeys() {
  try {
    if ($("#rememberKeys").checked) localStorage.setItem(KEYS_STORE, JSON.stringify(userKeys()));
    else localStorage.removeItem(KEYS_STORE);
  } catch {}
}
function refreshKeysState() {
  const k = userKeys();
  const added = [k.claude && "Claude", k.gemini && "Gemini"].filter(Boolean);
  const el = $("#keysState");
  el.textContent = added.length ? `✓ ${added.join(" → ")} key added` : (liveMode ? "optional — server keys are set" : "required for live analysis");
  if (k.tavily) el.textContent += " · Tavily search ✓";
  if (k.serper) el.textContent += " · Serper ranking ✓";
  el.classList.toggle("keys-ok", added.length > 0);
}
try {
  const saved = JSON.parse(localStorage.getItem(KEYS_STORE) || "null");
  if (saved) {
    Object.entries(keyInputs).forEach(([k, input]) => { input.value = saved[k] || ""; });
    $("#rememberKeys").checked = true;
  }
} catch {}
Object.values(keyInputs).forEach((input) => input.addEventListener("input", () => { persistKeys(); refreshKeysState(); }));
$("#rememberKeys").addEventListener("change", persistKeys);
$("#clearKeys").addEventListener("click", () => {
  Object.values(keyInputs).forEach((input) => { input.value = ""; });
  $("#rememberKeys").checked = false;
  persistKeys();
  refreshKeysState();
});

// ---------- status ----------
fetch("/api/status").then((r) => r.json()).then((s) => {
  // liveMode = the server has its own keys (local/private use). Otherwise visitors bring their own.
  liveMode = s.live;
  serverSerper = Boolean(s.serper);
  const pill = $("#modePill");
  const chain = (s.providers || []).map((p) => p.label).join(" → ");
  pill.textContent = s.live ? `Live AI · ${chain}${s.tavily ? " · Tavily search" : ""}` : "Bring your own API key";
  pill.title = s.live
    ? (s.providers || []).map((p) => `${p.label}: ${p.model}`).join("\n")
    : (s.supported || []).map((p) => `${p.label}: ${p.model}`).join("\n");
  pill.className = `pill ${s.live ? "live" : "demo"}`;
  $("#modeHint").textContent = s.live
    ? "Uses live web search. A full analysis takes about 3–5 minutes. You can also run it on your own key below."
    : "Add your Claude and/or Gemini API key above to run a live analysis (about 3–5 minutes). Or view the sample report — no key needed.";
  if (!s.live && !hasUserKey()) $("#keysBox").open = true;
  refreshKeysState();
}).catch(() => { $("#modePill").textContent = "Offline"; });

// ---------- recent (browser-only convenience) ----------
function loadRecent() { try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; } }
function saveRecent(report) {
  try {
    const key = `${report.input.business}|${report.input.location}`.toLowerCase();
    const items = [{ key, report }, ...loadRecent().filter((i) => i.key !== key)].slice(0, 5);
    localStorage.setItem(RECENT_KEY, JSON.stringify(items));
  } catch {}
  renderRecent();
}
function renderRecent() {
  const items = loadRecent();
  $("#recentWrap").classList.toggle("hidden", !items.length);
  $("#recentList").innerHTML = items.map((i, idx) =>
    `<button class="chip" data-idx="${idx}">${esc(i.report.input.business)} · ${esc(i.report.input.location)}</button>`).join("");
  $("#recentList").querySelectorAll(".chip").forEach((b) =>
    b.addEventListener("click", () => renderReport(items[+b.dataset.idx].report)));
}
renderRecent();

// ---------- analysis flow ----------
function logLine(html) {
  const div = document.createElement("div");
  div.innerHTML = html;
  $("#log").appendChild(div);
  $("#log").scrollTop = $("#log").scrollHeight;
}
function setStep(stage) {
  const order = ["research", "analysis", "done"];
  const idx = order.indexOf(stage);
  order.forEach((s, i) => {
    const el = $(`#step-${s}`);
    el.classList.toggle("done", i < idx || stage === "done");
    el.classList.toggle("active", i === idx && stage !== "done");
  });
}

$("#form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const data = Object.fromEntries(form);
  if (data.mode === "rank") return startRankCheck(data, form.getAll("countries"));
  if (!liveMode && !hasUserKey()) {
    $("#keysBox").open = true;
    keyInputs.claude.focus();
    alert("Add your Claude or Gemini API key in the \"Your API keys\" section to run a live analysis. You can also view the sample report without a key.");
    return;
  }
  // Keys go in the request body only (never in the URL), and only when the visitor entered them.
  if (hasAnyKey()) data.apiKeys = userKeys();
  await runAnalysis(data);
});

async function runAnalysis(data) {
  show("progress");
  $("#log").innerHTML = "";
  $("#progressTitle").textContent = `Analyzing ${data.business || data.doctor}…`;
  setStep("research");
  controller = new AbortController();

  try {
    const res = await fetch("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Request failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let report = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (ev.type === "stage") { setStep(ev.stage); logLine(`<b>${esc(ev.message)}</b>`); }
        else if (ev.type === "search") logLine(`🔎 ${esc(ev.query)}`);
        else if (ev.type === "progress") logLine(esc(ev.message));
        else if (ev.type === "error") throw new Error(ev.message);
        else if (ev.type === "result") report = ev.report;
        else if (ev.type === "heartbeat") $("#progressSub").textContent = `Still working… ${Math.floor(ev.elapsed / 60)}m ${ev.elapsed % 60}s elapsed`;
      }
    }
    if (!report) throw new Error("The analysis ended without a report. Please try again.");
    setStep("done");
    saveRecent(report);
    renderReport(report);
  } catch (err) {
    if (err.name === "AbortError") return show("search");
    showError(err.message);
  } finally {
    controller = null;
  }
}

$("#cancelBtn").addEventListener("click", () => controller?.abort());
$("#sampleBtn").addEventListener("click", showSample);
$("#homeLink").addEventListener("click", (e) => { e.preventDefault(); show("search"); });

async function showSample() {
  const report = await fetch("/api/sample").then((r) => r.json());
  renderReport(report);
}

function showError(message) {
  views.report.innerHTML = `
    <div class="card error-box">
      <h2>Analysis failed</h2>
      <p>${esc(message)}</p>
      <button class="btn primary" id="retryBtn">Back to search</button>
    </div>`;
  show("report");
  $("#retryBtn").addEventListener("click", () => show("search"));
}

// ---------- Google ranking check ----------
function startRankCheck(data, countries) {
  if (!serverSerper && !userKeys().serper) {
    $("#keysBox").open = true;
    keyInputs.serper.focus();
    alert("Google Ranking needs a Serper API key. Add it in the \"Your API keys\" section (or as SERPER_API_KEY in the server's .env file).");
    return;
  }
  const keywords = data.keywords.split("\n").map((k) => k.trim()).filter(Boolean);
  if (keywords.length > 5) return alert("Please enter up to 5 keywords.");
  if (data.scope === "international" && !countries.length) return alert("Pick at least one country to search from.");
  if (data.scope === "international" && countries.length > 6) return alert("Pick up to 6 countries.");
  if (data.scope === "local" && !data.city?.trim()) { $('input[name="city"]').focus(); return alert("Enter the city for a local check."); }

  const body = { website: data.website, business: data.business, keywords: keywords.join("\n"), scope: data.scope, countries, city: data.city, country: data.country };
  if (userKeys().serper) body.apiKeys = { serper: userKeys().serper };
  return runRank(body);
}

async function runRank(body) {
  show("progress");
  $("#log").innerHTML = "";
  $("#progressTitle").textContent = `Checking Google ranking for ${body.website}…`;
  $("#progressSub").textContent = "Usually under a minute.";
  document.querySelector(".steps").classList.add("hidden");
  controller = new AbortController();
  try {
    const res = await fetch("/api/rank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Request failed (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let rank = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (ev.type === "progress") logLine(esc(ev.message));
        else if (ev.type === "error") throw new Error(ev.message);
        else if (ev.type === "result") rank = ev.rank;
      }
    }
    if (!rank) throw new Error("The ranking check ended without a result. Please try again.");
    renderRank(rank);
  } catch (err) {
    if (err.name === "AbortError") return show("search");
    showError(err.message);
  } finally {
    controller = null;
    document.querySelector(".steps").classList.remove("hidden");
    $("#progressSub").textContent = "This usually takes 1–3 minutes.";
  }
}

// Colour by how visible the position is: top 3, page 1, pages 2-3, further / not found.
function positionBadge(pos, page) {
  if (pos == null) return `<span class="badge high">Not in top 100</span>`;
  const cls = pos <= 3 ? "low" : pos <= 10 ? "accent" : pos <= 30 ? "medium" : "high";
  return `<span class="badge ${cls}">#${pos}</span>${page ? ` <span class="muted">page ${page}</span>` : ""}`;
}

function renderRank(r) {
  const local = r.scope === "local";
  const rows = r.rows;
  const found = rows.filter((x) => x.organic?.position != null);
  const best = found.length ? Math.min(...found.map((x) => x.organic.position)) : null;
  const page1 = found.filter((x) => x.organic.position <= 10).length;
  const mapsFound = rows.filter((x) => x.maps?.position != null).length;
  const keywords = [...new Set(rows.map((x) => x.keyword))];

  const table = (kw) => `
    <section class="section">
      <h2>“${esc(kw)}”</h2>
      <div class="card table-wrap">
        <table>
          <thead><tr>
            <th>Searched from</th><th>Google position</th>${local ? "<th>Google Maps</th>" : ""}<th>Top 3 on Google</th>
          </tr></thead>
          <tbody>${rows.filter((x) => x.keyword === kw).map((x) => {
            const pageUrl = safeUrl(x.organic?.url);
            return `<tr>
              <td><b>${esc(x.location)}</b>${x.note ? `<div class="muted rank-note">${esc(x.note)}</div>` : ""}</td>
              <td>${x.error ? `<span class="badge high">Error</span> <span class="muted">${esc(x.error)}</span>`
                : `${positionBadge(x.organic.position, x.organic.page)}${x.organic.position == null ? ` <span class="muted">not on pages 1–${esc(Math.max(1, Math.ceil((x.organic.checked || 0) / 10)))} (top ${esc(x.organic.checked)} checked)</span>` : ""}
                   ${pageUrl ? `<div class="rank-note"><a href="${esc(pageUrl)}" target="_blank" rel="noopener">${esc(x.organic.url)}</a></div>` : ""}`}</td>
              ${local ? `<td>${x.maps?.error ? `<span class="muted">${esc(x.maps.error)}</span>`
                : x.maps ? `${x.maps.position != null ? `<span class="badge ${x.maps.position <= 3 ? "low" : "medium"}">#${x.maps.position}</span>` : `<span class="badge high">Not in Maps results</span>`}
                  ${x.maps.top?.length ? `<div class="rank-note muted">Top: ${x.maps.top.map((p) => `${esc(p.title)}${p.rating != null ? ` ★${esc(p.rating)}` : ""}`).join(" · ")}</div>` : ""}` : ""}</td>` : ""}
              <td class="rank-note">${(x.organic?.top || []).map((t, i) => `${i + 1}. ${t.domain === r.domain ? `<b>${esc(t.domain)} (you)</b>` : esc(t.domain)}`).join("<br>") || "—"}</td>
            </tr>`;
          }).join("")}</tbody>
        </table>
      </div>
    </section>`;

  views.report.innerHTML = `
    <div class="report-head">
      <div>
        <div class="eyebrow">Google ranking · ${local ? "Local / city" : "International"}</div>
        <h1>${esc(r.domain)}</h1>
        <div class="sub">${keywords.length} keyword(s) · ${esc([...new Set(rows.map((x) => x.location))].join(", "))}<span class="dot">·</span>Checked ${esc(new Date(r.generated_at).toLocaleString())}</div>
      </div>
      <div class="actions">
        <button class="btn sm ghost" id="newBtn">← New check</button>
        <button class="btn sm primary" id="printBtn">Save as PDF</button>
      </div>
    </div>
    <div class="rank-summary">
      <div class="card pad"><b>${best != null ? `#${best}` : "—"}</b><span>Best Google position</span></div>
      <div class="card pad"><b>${page1}/${rows.length}</b><span>Searches where you're on page 1</span></div>
      <div class="card pad"><b>${found.length}/${rows.length}</b><span>Found in top ${esc(r.depth)}</span></div>
      ${local ? `<div class="card pad"><b>${mapsFound}/${rows.length}</b><span>Found on Google Maps</span></div>` : ""}
    </div>
    ${keywords.map(table).join("")}
    <p class="hint">Positions are live Google results for that country or city at the time of the check. Personalised results (signed-in users, exact street location) can differ by a few places.</p>`;
  show("report");
  $("#newBtn").addEventListener("click", () => show("search"));
  $("#printBtn").addEventListener("click", () => window.print());
}

// ---------- report rendering ----------
let currentReport = null;

function stars(r) { return r == null ? `<span class="muted">No rating</span>` : `<span class="stars">★ ${Number(r).toFixed(1)}</span>`; }

function bizCard(b, { target = false } = {}) {
  const url = safeUrl(b.website);
  return `
    <article class="card biz ${target ? "target" : ""}">
      <div class="biz-top">
        <div>
          <h3>${esc(b.name)}</h3>
          <div class="meta">${esc(b.location)}${url ? ` · <a href="${esc(url)}" target="_blank" rel="noopener">website ↗</a>` : ""}</div>
        </div>
        <div class="badges">
          ${target ? `<span class="badge accent">Your business</span>` : `<span class="badge ${b.threat_level}">${esc(cap(b.threat_level))} threat</span>`}
        </div>
      </div>
      <div class="badges">
        ${!target ? `<span class="badge">${esc(cap(b.type))}</span>` : ""}
        <span class="badge">${esc(cap(b.price_tier))}</span>
        <span class="badge">${stars(b.rating)}${b.review_count ? ` · ${esc(b.review_count)}` : ""}</span>
      </div>
      <p style="margin:0;font-size:14px">${esc(b.description)}</p>
      <div class="usp"><b>USP:</b> ${esc(b.usp)}</div>
      <div class="meta"><b>Audience:</b> ${esc(b.target_audience)}</div>
      <div class="twocol">
        <div class="mini pos"><h4>Strengths</h4>${list(b.strengths)}</div>
        <div class="mini neg"><h4>Weaknesses</h4>${list(b.weaknesses)}</div>
      </div>
      <div class="chips">${(b.marketing_channels || []).map((c) => `<span class="chip static">${esc(c)}</span>`).join("")}</div>
      ${!target && b.threat_reason ? `<div class="threat-note">${esc(b.threat_reason)}</div>` : ""}
    </article>`;
}

// Shared by both report types: title, action buttons, AI/fallback banners.
function reportHead(r, eyebrow, sub) {
  const date = new Date(r.generated_at).toLocaleString();
  return `
    <div class="report-head">
      <div>
        <div class="eyebrow">${eyebrow}</div>
        <h1>${esc(r.input.business)}</h1>
        <div class="sub">${sub}<span class="dot">·</span>Generated ${esc(date)}${r.ai ? `<span class="dot">·</span>AI: ${esc(r.ai.research === r.ai.report ? r.ai.research : `research ${r.ai.research}, report ${r.ai.report}`)}` : ""}</div>
      </div>
      <div class="actions">
        <button class="btn sm ghost" id="newBtn">← New analysis</button>
        <button class="btn sm ghost" id="jsonBtn">Download JSON</button>
        <button class="btn sm primary" id="printBtn">Save as PDF</button>
      </div>
    </div>
    ${r.demo ? `<div class="demo-banner">Sample report with fictional businesses — add your API key to analyze real companies.</div>` : ""}
    ${r.ai?.fallback_used ? `<div class="demo-banner">ℹ The main AI provider failed, so the backup took over (${esc(r.ai.research === r.ai.report ? r.ai.research : `research: ${r.ai.research}, report: ${r.ai.report}`)}).</div>` : ""}
    ${r.live_search === false ? `<div class="demo-banner">⚠ Built from the AI's own knowledge — web search isn't enabled for this API key, so details weren't verified live. Double-check names, ratings and prices.</div>` : ""}`;
}

function sourcesSection(r) {
  return r.sources?.length ? `
    <section class="section sources" id="s-sources">
      <h2>Sources <small>${r.sources.length} pages researched</small></h2>
      <div class="card pad"><ol>${r.sources.map((s) => {
        const u = safeUrl(s.url);
        return `<li>${u ? `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(s.title || s.url)}</a>` : esc(s.title)}</li>`;
      }).join("")}</ol></div>
    </section>` : "";
}

function wireReportButtons(r) {
  show("report");
  $("#newBtn").addEventListener("click", () => show("search"));
  $("#printBtn").addEventListener("click", () => window.print());
  $("#jsonBtn").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(r, null, 2)], { type: "application/json" });
    const a = Object.assign(document.createElement("a"), {
      href: URL.createObjectURL(blob),
      download: `competitive-analysis-${r.input.business.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.json`,
    });
    a.click();
    URL.revokeObjectURL(a.href);
  });
}

function renderReport(r) {
  currentReport = r;
  if (r.mode === "doctor") return renderDoctorReport(r);

  const THREAT = ["high", "medium", "low"];
  const byThreat = [...r.competitors].sort((a, b) => THREAT.indexOf(a.threat_level) - THREAT.indexOf(b.threat_level));
  const all = [{ ...r.target, _target: true }, ...byThreat];
  const highThreats = r.competitors.filter((c) => c.threat_level === "high").length;
  const rated = r.competitors.filter((c) => c.rating != null);
  const avgRating = rated.length ? rated.reduce((a, c) => a + c.rating, 0) / rated.length : null;
  const ranked = [...all].sort((a, b) => avg(b.scores) - avg(a.scores));
  const rank = ranked.findIndex((b) => b._target) + 1;

  const recs = [...r.recommendations].sort((a, b) =>
    ["high", "medium", "low"].indexOf(a.priority) - ["high", "medium", "low"].indexOf(b.priority));

  views.report.innerHTML = `
    ${reportHead(r, "Competitive analysis", `${esc(r.input.location)}<span class="dot">·</span>${esc(cap(r.industry))}`)}

    <nav class="secnav">
      <a href="#s-overview">Overview</a><a href="#s-competitors">Competitors</a><a href="#s-compare">Compare</a>
      <a href="#s-swot">SWOT</a><a href="#s-market">Market & Gaps</a><a href="#s-plan">Action Plan</a>
      ${r.sources?.length ? `<a href="#s-sources">Sources</a>` : ""}
    </nav>

    <section class="section" id="s-overview">
      <div class="kpis">
        <div class="card kpi"><div class="l">Competitors found</div><div class="v">${r.competitors.length}</div></div>
        <div class="card kpi"><div class="l">High-threat rivals</div><div class="v" style="color:${highThreats ? "var(--high)" : "inherit"}">${highThreats}</div></div>
        <div class="card kpi"><div class="l">Market position</div><div class="v">${esc(r.overall_position)}</div></div>
        <div class="card kpi"><div class="l">Overall rank</div><div class="v">#${rank} <span class="muted" style="font-size:13px;font-weight:400">out of ${all.length}</span></div></div>
        <div class="card kpi"><div class="l">Your rating</div><div class="v">${r.target.rating != null ? `★ ${r.target.rating.toFixed(1)}` : "–"} <span class="muted" style="font-size:13px;font-weight:400">avg ${avgRating != null ? avgRating.toFixed(1) : "–"}</span></div></div>
      </div>
      <div class="card pad summary"><div class="l">Executive summary</div>${esc(r.executive_summary)}</div>
      ${glance(ranked, takeaways(r.target, r.competitors, SCORE_LABELS, rank, all.length, recs[0]))}
    </section>

    <section class="section" id="s-competitors">
      <h2>Competitor profiles <small>your business first, then rivals by threat</small></h2>
      <div class="grid-cards">
        ${bizCard(r.target, { target: true })}
        ${byThreat.map((c) => bizCard(c)).join("")}
      </div>
    </section>

    <section class="section" id="s-compare">
      <h2>Head-to-head comparison <small>Your score out of 10 in each area, next to the best competitor in that area</small></h2>
      <div class="card pad cmp">${compareRows(r.target, r.competitors)}</div>
      <div class="card table-wrap">
        <table>
          <thead><tr><th>Business</th>${Object.values(SCORE_LABELS).map((l) => `<th>${l}</th>`).join("")}<th>Overall</th><th>Rating</th><th>Price</th></tr></thead>
          <tbody>
            ${ranked.map((b) => `
              <tr class="${b._target ? "is-target" : ""}">
                <td>${esc(b.name)}${b._target ? " (you)" : ""}</td>
                ${Object.keys(SCORE_LABELS).map((k) => scoreCell(b.scores[k])).join("")}
                ${scoreCell(avg(b.scores), 1)}
                <td>${b.rating != null ? b.rating.toFixed(1) : "–"}</td>
                <td style="text-transform:capitalize">${esc(b.price_tier)}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>
    </section>

    <section class="section" id="s-swot">
      <h2>SWOT analysis <small>for ${esc(r.target.name)}</small></h2>
      <div class="swot">
        <div class="card s"><h3>Strengths</h3>${list(r.swot.strengths)}</div>
        <div class="card w"><h3>Weaknesses</h3>${list(r.swot.weaknesses)}</div>
        <div class="card o"><h3>Opportunities</h3>${list(r.swot.opportunities)}</div>
        <div class="card t"><h3>Threats</h3>${list(r.swot.threats)}</div>
      </div>
    </section>

    <section class="section" id="s-market">
      <h2>Market & gaps</h2>
      <div class="card pad">${esc(r.market.overview)}</div>
      <div class="market-grid">
        <div class="card"><h3>📈 Trends</h3>${list(r.market.trends)}</div>
        <div class="card"><h3>👥 Customer segments</h3>${list(r.market.customer_segments)}</div>
        <div class="card" style="border:2px solid var(--accent-2)"><h3>🎯 Gaps to exploit</h3><div class="gap-list">${list(r.market.market_gaps)}</div></div>
      </div>
    </section>

    <section class="section" id="s-plan">
      <h2>Marketing action plan</h2>
      <div class="plan">
        ${recs.map((rec, i) => `
          <div class="card rec">
            <div class="num">${i + 1}</div>
            <div>
              <h3>${esc(rec.title)}</h3>
              <p>${esc(rec.detail)}</p>
              <div class="badges">
                <span class="badge ${rec.priority}">${esc(cap(rec.priority))} priority</span>
                <span class="badge">⏱ ${esc(rec.timeframe)}</span>
                <span class="badge accent">${esc(rec.channel)}</span>
                ${rec.counters ? `<span class="badge">vs ${esc(rec.counters)}</span>` : ""}
              </div>
            </div>
          </div>`).join("")}
      </div>
      ${r.keyword_opportunities?.length ? `
        <div class="card pad" style="margin-top:16px">
          <h3 style="margin:0 0 10px;font-size:15px">🔑 Keyword opportunities</h3>
          <div class="chips">${r.keyword_opportunities.map((k) => `<span class="chip static">${esc(k)}</span>`).join("")}</div>
        </div>` : ""}
    </section>

    ${sourcesSection(r)}
  `;
  wireReportButtons(r);
}

// ---------- at-a-glance visuals (shared by both report types) ----------
// Overall score per entity, best first; the target is the only accent-colored bar.
function overallChart(items) {
  return items.map((b) => {
    const v = avg(b.scores);
    return `
      <div class="o-row ${b._target ? "is-target" : ""}" title="${esc(b.name)}: overall ${v.toFixed(1)} / 10">
        <span class="o-name">${esc(b.name)}${b._target ? " (yours)" : ""}</span>
        <div class="bar"><i class="${b._target ? "you" : "rival"}" style="width:${v * 10}%"></i></div>
        <b>${v.toFixed(1)}</b>
      </div>`;
  }).join("");
}

// Plain-language summary computed from the scores: where the target leads, where it lags, what to do first.
function takeaways(target, competitors, labels, rank, total, firstRec) {
  const rows = Object.entries(labels).map(([k, label]) => {
    const best = competitors.reduce((a, c) => ((c.scores[k] || 0) > (a?.scores[k] || 0) ? c : a), null);
    return { label, diff: (target.scores[k] || 0) - (best?.scores[k] || 0), rival: best?.name };
  });
  const lead = rows.reduce((a, b) => (b.diff > a.diff ? b : a));
  const gap = rows.reduce((a, b) => (b.diff < a.diff ? b : a));
  const items = [
    `🏆 <b>Overall:</b> ranked <b>#${rank}</b> of ${total}.`,
    `💪 <b>Strongest area:</b> ${esc(lead.label)}, ${lead.diff > 0 ? `ahead of every rival by ${lead.diff}` : lead.diff === 0 ? "level with the best rival" : `but still ${-lead.diff} behind ${esc(lead.rival)}`}.`,
    gap.diff < 0
      ? `⚠️ <b>Biggest gap:</b> ${esc(gap.label)}, ${-gap.diff} points behind ${esc(gap.rival)}.`
      : `✅ <b>No gaps:</b> level with or ahead of every rival in every area.`,
    firstRec && `🚀 <b>Start with:</b> ${esc(firstRec.title)}.`,
  ].filter(Boolean);
  return `<ul class="takeaways">${items.map((i) => `<li>${i}</li>`).join("")}</ul>`;
}

function glance(chartItems, takeawaysHtml, scope = "") {
  return `
    <div class="glance">
      <div class="card pad"><div class="l">Overall score${scope} <span class="muted">(average of all areas, out of 10)</span></div>${overallChart(chartItems)}</div>
      <div class="card pad"><div class="l">Key takeaways</div>${takeawaysHtml}</div>
    </div>`;
}

// ---------- doctor report ----------
function doctorCard(d, { target = false } = {}) {
  const url = safeUrl(d.profile_url);
  const facts = [
    d.qualifications && esc(d.qualifications),
    d.experience_years != null && `${esc(d.experience_years)} yrs experience`,
    d.consultation_fee && `Fee: ${esc(d.consultation_fee)}`,
  ].filter(Boolean).join(" · ");
  return `
    <article class="card biz ${target ? "target" : ""}">
      <div class="biz-top">
        <div>
          <h3>${esc(d.name)}</h3>
          <div class="meta">${esc(d.specialty)} · ${esc(d.clinic)}, ${esc(d.location)}${url ? ` · <a href="${esc(url)}" target="_blank" rel="noopener">profile ↗</a>` : ""}</div>
        </div>
        <div class="badges">
          ${target ? `<span class="badge accent">Your doctor</span>` : `<span class="badge ${d.threat_level}">${esc(cap(d.threat_level))} threat</span>`}
        </div>
      </div>
      <div class="badges"><span class="badge">${stars(d.rating)}${d.review_count ? ` · ${esc(d.review_count)}` : ""}</span></div>
      ${facts ? `<div class="meta">${facts}</div>` : ""}
      <div class="twocol">
        <div class="mini pos"><h4>Patients praise</h4>${list(d.patient_praise)}</div>
        <div class="mini neg"><h4>Patients complain</h4>${list(d.patient_complaints)}</div>
      </div>
      <div class="twocol">
        <div class="mini pos"><h4>Strengths</h4>${list(d.strengths)}</div>
        <div class="mini neg"><h4>Weaknesses</h4>${list(d.weaknesses)}</div>
      </div>
      <div class="chips">${(d.platforms || []).map((p) => `<span class="chip static">${esc(p)}</span>`).join("")}</div>
      ${!target && d.threat_reason ? `<div class="threat-note">${esc(d.threat_reason)}</div>` : ""}
    </article>`;
}

function renderDoctorReport(r) {
  const THREAT = ["high", "medium", "low"];
  const byThreat = [...r.competitors].sort((a, b) => THREAT.indexOf(a.threat_level) - THREAT.indexOf(b.threat_level));
  const all = [{ ...r.target, _target: true }, ...byThreat];
  const byScore = [...all].sort((a, b) => avg(b.scores) - avg(a.scores));
  // The AI's ranking explains the order; fall back to score order if it's missing.
  const ranking = r.ranking?.length ? r.ranking : byScore.map((d) => ({ ...d, is_target: d._target, reason: "" }));
  const isTarget = (x) => x.is_target || x.name.trim().toLowerCase() === r.target.name.trim().toLowerCase();
  const rankPos = ranking.findIndex(isTarget) + 1 || byScore.findIndex((d) => d._target) + 1;
  const rankTotal = r.ranking?.length || all.length;
  const rated = r.competitors.filter((c) => c.rating != null);
  const avgRating = rated.length ? rated.reduce((a, c) => a + c.rating, 0) / rated.length : null;
  const recs = [...r.recommendations].sort((a, b) => THREAT.indexOf(a.priority) - THREAT.indexOf(b.priority));

  views.report.innerHTML = `
    ${reportHead(r, "Doctor comparison", `${esc(r.specialty)}<span class="dot">·</span>${esc(r.area || r.input.location)}`)}

    <nav class="secnav">
      <a href="#s-overview">Overview</a><a href="#s-ranking">Who's ahead</a><a href="#s-competitors">Doctors</a>
      <a href="#s-compare">Compare</a><a href="#s-plan">Action Plan</a>
      ${r.sources?.length ? `<a href="#s-sources">Sources</a>` : ""}
    </nav>

    <section class="section" id="s-overview">
      <div class="kpis">
        <div class="card kpi"><div class="l">Doctors ranked</div><div class="v">${rankTotal}</div></div>
        <div class="card kpi"><div class="l">High-threat rivals</div><div class="v" style="color:${r.competitors.some((c) => c.threat_level === "high") ? "var(--high)" : "inherit"}">${r.competitors.filter((c) => c.threat_level === "high").length}</div></div>
        <div class="card kpi"><div class="l">Position</div><div class="v">${esc(r.overall_position)}</div></div>
        <div class="card kpi"><div class="l">Rank in area</div><div class="v">#${rankPos} <span class="muted" style="font-size:13px;font-weight:400">out of ${rankTotal}</span></div></div>
        <div class="card kpi"><div class="l">Rating</div><div class="v">${r.target.rating != null ? `★ ${r.target.rating.toFixed(1)}` : "–"} <span class="muted" style="font-size:13px;font-weight:400">rivals avg ${avgRating != null ? avgRating.toFixed(1) : "–"}</span></div></div>
      </div>
      <div class="card pad summary"><div class="l">Summary</div>${esc(r.executive_summary)}</div>
      ${glance(byScore, takeaways(r.target, r.competitors, DOCTOR_SCORE_LABELS, rankPos, rankTotal, recs[0]), " vs closest rivals")}
    </section>

    <section class="section" id="s-ranking">
      <h2>Who's ahead <small>${rankTotal} doctors in ${esc(r.area || r.input.location)}, strongest to weakest · your doctor is #${rankPos}</small></h2>
      <div class="card table-wrap">
        <table class="rank-table">
          <thead><tr><th>#</th><th>Doctor</th><th>Clinic / hospital</th><th>Rating</th><th>Reviews</th><th>Experience</th><th>Fee</th><th>Why this position</th></tr></thead>
          <tbody>
            ${ranking.map((x, i) => `
              <tr class="${isTarget(x) ? "is-target" : ""}">
                <td><b>${i + 1}</b></td>
                <td>${esc(x.name)}${isTarget(x) ? ` <span class="badge accent">Your doctor</span>` : ""}</td>
                <td>${esc(x.clinic || "–")}</td>
                <td>${x.rating != null ? `<span class="r-cell"><span class="r-bar"><i style="width:${(Number(x.rating) / 5) * 100}%"></i></span>★ ${Number(x.rating).toFixed(1)}</span>` : "–"}</td>
                <td>${esc(x.review_count || "–")}</td>
                <td>${x.experience_years != null ? `${esc(x.experience_years)} yrs` : "–"}</td>
                <td>${esc(x.consultation_fee || "–")}</td>
                <td class="why">${esc(x.reason || "")}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>
    </section>

    <section class="section" id="s-competitors">
      <h2>Doctor profiles <small>your doctor first, then the closest rivals above and below</small></h2>
      <div class="grid-cards">
        ${doctorCard(r.target, { target: true })}
        ${byThreat.map((c) => doctorCard(c)).join("")}
      </div>
    </section>

    <section class="section" id="s-compare">
      <h2>Head-to-head comparison <small>Your doctor's score out of 10 in each area, next to the best rival in that area</small></h2>
      <div class="card pad cmp">${compareRows(r.target, r.competitors, DOCTOR_SCORE_LABELS)}</div>
      <div class="card table-wrap">
        <table>
          <thead><tr><th>Doctor</th>${Object.values(DOCTOR_SCORE_LABELS).map((l) => `<th>${l}</th>`).join("")}<th>Overall</th><th>Rating</th><th>Fee</th></tr></thead>
          <tbody>
            ${byScore.map((d) => `
              <tr class="${d._target ? "is-target" : ""}">
                <td>${esc(d.name)}${d._target ? " (yours)" : ""}</td>
                ${Object.keys(DOCTOR_SCORE_LABELS).map((k) => scoreCell(d.scores[k])).join("")}
                ${scoreCell(avg(d.scores), 1)}
                <td>${d.rating != null ? d.rating.toFixed(1) : "–"}</td>
                <td>${esc(d.consultation_fee || "–")}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>
    </section>

    <section class="section" id="s-plan">
      <h2>How to get ahead</h2>
      <div class="plan">
        ${recs.map((rec, i) => `
          <div class="card rec">
            <div class="num">${i + 1}</div>
            <div>
              <h3>${esc(rec.title)}</h3>
              <p>${esc(rec.detail)}</p>
              <div class="badges">
                <span class="badge ${rec.priority}">${esc(cap(rec.priority))} priority</span>
                <span class="badge">⏱ ${esc(rec.timeframe)}</span>
                <span class="badge accent">${esc(rec.channel)}</span>
                ${rec.counters ? `<span class="badge">vs ${esc(rec.counters)}</span>` : ""}
              </div>
            </div>
          </div>`).join("")}
      </div>
    </section>

    ${sourcesSection(r)}
  `;
  wireReportButtons(r);
}

function compareRows(target, competitors, labels = SCORE_LABELS) {
  return Object.entries(labels).map(([k, label]) => {
    const you = Number(target.scores[k]) || 0;
    const best = competitors.reduce((a, c) => ((c.scores[k] || 0) > (a?.scores[k] || 0) ? c : a), null);
    const them = Number(best?.scores[k]) || 0;
    const diff = you - them;
    const verdict = diff > 0 ? `<span class="badge low">You lead</span>`
      : diff < 0 ? `<span class="badge high">Behind by ${-diff}</span>`
      : `<span class="badge">Tied</span>`;
    const bar = (name, v, cls) => `
      <div class="bar-line">
        <span class="bar-label">${name}</span>
        <div class="bar"><i class="${cls}" style="width:${v * 10}%"></i></div>
        <b>${v}</b>
      </div>`;
    return `
      <div class="cmp-row">
        <div class="cmp-head"><span>${label}</span>${verdict}</div>
        ${bar("You", you, "you")}
        ${best ? bar(esc(best.name), them, "rival") : ""}
      </div>`;
  }).join("");
}

function scoreCell(v, digits = 0) {
  const n = Number(v) || 0;
  const pct = Math.max(0, Math.min(1, (n - 1) / 9));
  // red → amber → green background by score
  const hue = Math.round(pct * 130);
  return `<td class="score" style="background:hsla(${hue},60%,50%,0.13)">${n.toFixed(digits)}</td>`;
}

