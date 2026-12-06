import {
  BASE_HEADERS,
  sleep,
  log,
  isItTitle,
  isEntry,
  dateKey,
  addDays,
} from "../lib.mjs";
import {
  matchQuery,
  buildExternalRecord,
  cleanText,
  parseSalary,
} from "./common.mjs";

/* ------------------------------------------------------------------ */
/* praca.by — каталог вакансий по профессиям (обычный HTML)            */
/* ------------------------------------------------------------------ */

const PRACA_BASE = "https://praca.by";

const PRACA_HEADERS = {
  ...BASE_HEADERS,
  Accept: "text/html,application/xhtml+xml",
  "Accept-Language": "ru,en;q=0.8",
  Referer: "https://praca.by/",
};

function pick(html, re) {
  const m = String(html || "").match(re);
  return m ? cleanText(m[1]) : "";
}

/* "Опыт работы от 2 лет" / "Без опыта" → код опыта из lib.mjs */
export function mapPracaExperience(text) {
  const t = String(text || "").toLowerCase();
  if (!t) return null;
  if (/без опыта|нет опыта|не требуется|не имеет значения/.test(t)) {
    return "noExperience";
  }
  if (/более 6|свыше 6|6\+/.test(t)) return "moreThan6";
  if (/от 3|3\s*[-–]\s*6/.test(t)) return "between3And6";
  if (/от 1|1\s*[-–]\s*3/.test(t)) return "between1And3";
  return null;
}

/* "сегодня" / "вчера" / "3 дня назад" / "12.11.2026" → YYYY-MM-DD */
export function pracaDate(text, today = dateKey()) {
  const t = String(text || "").toLowerCase().trim();
  if (!t) return null;
  if (t.includes("сегодня") || t.includes("час")) return today;
  if (t.includes("вчера")) return addDays(today, -1);
  const days = t.match(/(\d+)\s*дн/);
  if (days) return addDays(today, -Number(days[1]));
  const dmy = t.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (dmy) {
    const [, d, m, y] = dmy;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }
  return null;
}

export function parsePracaHtml(html) {
  const cards = [];
  const chunks = String(html || "")
    .split(/<li[^>]*class="[^"]*vac-small[^"]*"/)
    .slice(1);

  for (const chunk of chunks) {
    const id = (chunk.match(/href="\/vacancy\/(\d+)\//) || [])[1];
    const title = pick(chunk, /<h2>([\s\S]*?)<\/h2>/);
    if (!id || !title) continue;

    const salaryText = pick(chunk, /vac-small__salary">([\s\S]*?)<\/div>/);
    const locationHint = pick(
      chunk,
      /vacancy-list__is-location">([\s\S]*?)<\/div>/
    );

    cards.push({
      id,
      title,
      company: pick(chunk, /vac-small__organization"[^>]*>([\s\S]*?)<\/a>/),
      city: pick(chunk, /vac-small__city">([\s\S]*?)<\/div>/),
      experienceText: pick(
        chunk,
        /vac-small__experience">([\s\S]*?)<\/div>/
      ),
      age: pick(chunk, /vac-small__upped-time[^>]*>([\s\S]*?)<\/div>/),
      desc: pick(chunk, /vacancy__search-description">([\s\S]*?)<\/div>/),
      salaryText,
      locationHint,
    });
  }
  return cards;
}

export async function collectPraca(cfg, queries) {
  const pc = cfg.praca || {};
  if (pc.enabled === false) return { items: [], ok: true };

  const professions = Array.isArray(pc.professions) ? pc.professions : [];
  if (!professions.length) return { items: [], ok: true };

  const delay = pc.delayMs ?? 1500;
  const maxPerRun = pc.maxPerRun ?? 150;
  const today = dateKey();

  const out = [];
  const seen = new Set();
  let ok = false;

  for (const prof of professions) {
    const slug = typeof prof === "string" ? prof : prof.slug;
    if (!slug) continue;
    const fallbackTrack =
      (typeof prof === "object" && prof.track) || "Разработка (общее)";
    const url = `${PRACA_BASE}/catalogue/vacancies/${slug}/`;

    let html;
    try {
      const res = await fetch(url, {
        headers: PRACA_HEADERS,
        signal: AbortSignal.timeout(30000),
      });
      if (res.status === 429 || res.status === 403) {
        log(`praca.by: HTTP ${res.status} — stopping`);
        return { items: out, ok: false };
      }
      if (!res.ok) {
        log(`praca.by "${slug}": HTTP ${res.status}`);
        continue;
      }
      html = await res.text();
      ok = true;
    } catch (e) {
      log(`praca.by "${slug}": ERROR ${e.message}`);
      continue;
    }

    const cards = parsePracaHtml(html);
    let kept = 0;

    for (const c of cards) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      if (!isItTitle(c.title)) continue;

      const sal = parseSalary(c.salaryText);
      const experience = mapPracaExperience(c.experienceText);
      const text = [c.title, c.desc, c.salaryText, c.experienceText]
        .filter(Boolean)
        .join("\n");

      const rec = buildExternalRecord({
        source: "praca.by",
        id: `praca:${c.id}`,
        name: c.title,
        company: c.company,
        area: c.city,
        url: `${PRACA_BASE}/vacancy/${c.id}/`,
        publishedAt: pracaDate(c.age, today) || today,
        text,
        track: matchQuery(`${c.title} ${c.desc}`, queries)?.track || fallbackTrack,
        queryId: matchQuery(c.title, queries)?.id || null,
      });

      rec.experience = experience;
      if (experience === "noExperience") {
        rec.entry = true;
        rec.entryReason = "noExperience";
      } else if (experience) {
        const verdict = isEntry(rec, "");
        rec.entry = verdict.entry;
        rec.entryReason = verdict.reason;
      }

      rec.salaryFrom = sal.from ?? null;
      rec.salaryTo = sal.to ?? null;
      rec.currency = sal.currency ?? null;
      rec.gross = /до вычета/.test(c.salaryText) ? true : null;
      if (c.locationHint && /дом|удал/i.test(c.locationHint)) {
        rec.workFormats = [...new Set([...(rec.workFormats || []), "REMOTE"])];
      }

      out.push(rec);
      kept++;
      if (out.length >= maxPerRun) {
        log(`praca.by: reached maxPerRun=${maxPerRun}`);
        return { items: out, ok };
      }
    }
    log(`praca.by "${slug}": cards=${cards.length} kept=${kept}`);
    await sleep(delay);
  }

  return { items: out, ok };
}
