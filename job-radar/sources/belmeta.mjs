import {
  BASE_HEADERS,
  sleep,
  log,
  isItTitle,
  dateKey,
  addDays,
  decodeEntities,
} from "../lib.mjs";
import { matchQuery, buildExternalRecord, cleanText } from "./common.mjs";

/* ------------------------------------------------------------------ */
/* belmeta.com — агрегатор вакансий Беларуси (поиск по запросу)        */
/*                                                                     */
/* Внимание: robots.txt belmeta.com запрещает обход /vacansii*.         */
/* Коллектор работает в щадящем режиме: несколько запросов за прогон,   */
/* пауза между страницами, только первая страница выдачи. Если сайт     */
/* начнёт отдавать 403/429 — источник сам остановится.                  */
/* ------------------------------------------------------------------ */

const BELMETA_BASE = "https://belmeta.com";

const BELMETA_HEADERS = {
  ...BASE_HEADERS,
  Accept: "text/html,application/xhtml+xml",
  "Accept-Language": "ru,en;q=0.8",
  Referer: "https://belmeta.com/",
};

function pick(html, re) {
  const m = String(html || "").match(re);
  return m ? cleanText(m[1]) : "";
}

/* "12 дней назад" / "сегодня" / "вчера" → YYYY-MM-DD */
export function belmetaDate(text, today = dateKey()) {
  const t = String(text || "").toLowerCase().trim();
  if (!t) return null;
  if (t.includes("сегодня") || t.includes("час") || t.includes("минут")) {
    return today;
  }
  if (t.includes("вчера")) return addDays(today, -1);
  const days = t.match(/(\d+)\s*дн/);
  if (days) return addDays(today, -Number(days[1]));
  return null;
}

export function parseBelmetaHtml(html) {
  const cards = [];
  const chunks =
    String(html || "").match(
      /<article[^>]*class="[^"]*\bjob\b[^"]*"[\s\S]*?<\/article>/g
    ) || [];

  for (const chunk of chunks) {
    const id = (chunk.match(/data-id="(\d+)"/) || [])[1];
    const anchor =
      chunk.match(/<a[^>]*class="job-title"[^>]*>([\s\S]*?)<\/a>/) ||
      chunk.match(/<a([^>]*class="job-title"[^>]*)>([\s\S]*?)<\/a>/);
    const title = anchor ? cleanText(anchor[anchor.length - 1]) : "";
    if (!id || !title) continue;

    const hrefMatch = chunk.match(/<a[^>]*href="([^"]+)"[^>]*class="job-title"/);
    const href = hrefMatch ? decodeEntities(hrefMatch[1]) : "";
    if (!href) continue;

    const regionRaw = pick(chunk, /job-data region"[^>]*>([\s\S]*?)<\/div>/);

    cards.push({
      id,
      title,
      company: pick(chunk, /job-data company">([\s\S]*?)<\/div>/),
      region: regionRaw.replace(/в других городах/i, "").trim(),
      salary: pick(chunk, /job-data salary">([\s\S]*?)<\/div>/),
      desc: pick(chunk, /class="desc">([\s\S]*?)<\/div>/),
      age: pick(chunk, /class="from">([\s\S]*?)<\/div>/),
      href,
    });
  }
  return cards;
}

export async function collectBelmeta(cfg, queries) {
  const bc = cfg.belmeta || {};
  if (bc.enabled === false) return { items: [], ok: true };

  const keywords =
    Array.isArray(bc.queries) && bc.queries.length
      ? bc.queries
      : ["qa", "тестировщик", "junior developer", "python", "javascript", "стажер"];
  const delay = bc.delayMs ?? 3000;
  const maxPerRun = bc.maxPerRun ?? 60;
  const maxQueries = bc.maxQueriesPerRun ?? 3;
  const periodDays = bc.periodDays ?? 7;
  const noExperiencePass = bc.noExperiencePass !== false;

  // Ротация запросов по дням, чтобы за неделю пройти все.
  let batch = keywords;
  if (keywords.length > maxQueries) {
    const dayIdx = Math.floor(Date.now() / 86400000);
    const startIdx = dayIdx % keywords.length;
    batch = Array.from(
      { length: maxQueries },
      (_, i) => keywords[(startIdx + i) % keywords.length]
    );
  }

  const today = dateKey();
  const out = [];
  const seen = new Set();
  let ok = false;

  const passes = [];
  for (const q of batch) passes.push({ q, forceEntry: false });
  if (noExperiencePass && batch.length) {
    passes.push({ q: batch[0], forceEntry: true });
  }

  for (const pass of passes) {
    const params = new URLSearchParams({ q: pass.q, df: String(periodDays) });
    if (pass.forceEntry) params.set("jt", "no_experience");
    const url = `${BELMETA_BASE}/vacansii?${params.toString()}`;

    let html;
    try {
      const res = await fetch(url, {
        headers: BELMETA_HEADERS,
        signal: AbortSignal.timeout(30000),
      });
      if ([403, 429, 503].includes(res.status)) {
        log(`belmeta: HTTP ${res.status} — stopping`);
        return { items: out, ok: false };
      }
      if (!res.ok) {
        log(`belmeta "${pass.q}": HTTP ${res.status}`);
        continue;
      }
      html = await res.text();
      ok = true;
    } catch (e) {
      log(`belmeta "${pass.q}": ERROR ${e.message}`);
      continue;
    }

    const cards = parseBelmetaHtml(html);
    let kept = 0;

    for (const c of cards) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      if (!isItTitle(c.title)) continue;

      const text = [c.title, c.desc, c.salary].filter(Boolean).join("\n");
      const rec = buildExternalRecord({
        source: "belmeta.com",
        id: `bm:${c.id}`,
        name: c.title,
        company: c.company,
        area: c.region,
        url: c.href.startsWith("http") ? c.href : `${BELMETA_BASE}${c.href}`,
        publishedAt: belmetaDate(c.age, today) || today,
        text,
        track: matchQuery(c.title, queries)?.track || "Другое",
        queryId: matchQuery(c.title, queries)?.id || null,
      });

      if (pass.forceEntry) {
        rec.entry = true;
        rec.entryReason = "filter:no_experience";
        rec.experience = "noExperience";
      }

      out.push(rec);
      kept++;
      if (out.length >= maxPerRun) {
        log(`belmeta: reached maxPerRun=${maxPerRun}`);
        return { items: out, ok };
      }
    }
    log(`belmeta "${pass.q}"${pass.forceEntry ? " (no_exp)" : ""}: cards=${cards.length} kept=${kept}`);
    await sleep(delay);
  }

  return { items: out, ok };
}
