import fs from "node:fs";
import path from "node:path";
import {
  ROOT,
  loadConfig,
  ensureDirs,
  loadStore,
  saveStore,
  dateKey,
  addDays,
  log,
  sleep,
  searchVacancies,
  fetchVacancyDetails,
  normalizeVacancy,
  isEntry,
  isItTitle,
  detectSkills,
  detectEnglish,
  fmtSalary,
  fmtFormats,
  salaryMid,
  median,
  mdEscape,
  EXPERIENCE_LABEL,
  CaptchaError,
  TZ,
} from "../lib.mjs";
import { collectTelegram } from "../sources/telegram.mjs";
import { collectLinkedIn } from "../sources/linkedin.mjs";
import { collectPraca } from "../sources/praca.mjs";
import { collectBelmeta } from "../sources/belmeta.mjs";
import { generateExports } from "./export.mjs";
import {
  runEnv,
  readRunState,
  readRemoteRunState,
  mergeStates,
  completedSources,
  appendRun,
  writeRunState,
  publishLocal,
  pullLatest,
} from "./run-state.mjs";

const cfg = loadConfig();
ensureDirs();

/* ------------------------------------------------------------------ */
/* Run lock: не даём двум запускам (Планировщик + старое расписание)   */
/* собирать данные одновременно и конфликтовать при push.              */
/* ------------------------------------------------------------------ */

const LOCK_PATH = path.join(ROOT, "data", ".run.lock");
const LOCK_TTL_MIN = 120;

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireRunLock() {
  const tryAcquire = () => {
    const fd = fs.openSync(LOCK_PATH, "wx");
    fs.writeFileSync(
      fd,
      JSON.stringify({ pid: process.pid, at: new Date().toISOString() })
    );
    fs.closeSync(fd);
  };

  try {
    tryAcquire();
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }

  // Замок уже есть: снимаем, если он старый или процесс-владелец умер.
  let stale = false;
  try {
    const stat = fs.statSync(LOCK_PATH);
    const ageMin = (Date.now() - stat.mtimeMs) / 60000;
    let owner = null;
    try {
      owner = JSON.parse(
        fs.readFileSync(LOCK_PATH, "utf8").replace(/^\uFEFF/, "")
      );
    } catch {}
    stale = ageMin > LOCK_TTL_MIN || !pidAlive(owner?.pid);
    if (stale) {
      log(`run lock: снимаю устаревший (pid ${owner?.pid ?? "?"}, ${Math.round(ageMin)} мин)`);
      fs.unlinkSync(LOCK_PATH);
      tryAcquire();
      return true;
    }
    log(
      `run lock: уже идёт другой запуск (pid ${owner?.pid ?? "?"}, ${Math.round(ageMin)} мин) — выхожу`
    );
    return false;
  } catch (e) {
    log(`run lock: ERROR ${e.message}`);
    return false;
  }
}

if (!acquireRunLock()) process.exit(0);
process.on("exit", () => {
  try {
    fs.unlinkSync(LOCK_PATH);
  } catch {}
});

const today = dateKey();
const startedAt = new Date();
const env = runEnv();

if (env === "local" && process.env.JOB_RADAR_PULL !== "0") {
  const pulled = pullLatest();
  log(pulled ? "pulled origin/main before run" : "pull before run skipped or failed");
}

const store = loadStore();

const argSources = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const activeSources = argSources.length ? argSources : cfg.sources || ["rabota.by"];
const force = process.argv.includes("--force");
const shouldPublish = process.argv.includes("--publish");

log(
  `run start ${startedAt.toISOString()} today=${today} env=${env} sources=${activeSources.join(",")}`
);

/* Skip when today's slice is already done by the other environment. */
let runState = readRunState(today);
const remoteState = readRemoteRunState(today);
if (remoteState) runState = mergeStates(runState, remoteState);

const doneSources = completedSources(
  runState,
  cfg.coordinationWindowMinutes || 240
);
const missingSources = activeSources.filter((s) => !doneSources.has(s));
const runSources = force ? activeSources : missingSources;

if (!runSources.length) {
  log(`skip: today's slice already done [${[...doneSources].join(", ")}]`);
  if (env === "local") {
    const pulled = pullLatest();
    log(pulled ? "pulled latest data from origin/main" : "pull skipped or failed");
  }
  process.exit(0);
}
if (runSources.length !== activeSources.length) {
  log(
    `resume: done [${[...doneSources].join(", ")}] · running [${runSources.join(", ")}]`
  );
}

const sourcesOk = [];
const sourcesFailed = [];

/* ------------------------------------------------------------------ */
/* Catch-up: restore daily slices for days when the PC was off        */
/* ------------------------------------------------------------------ */

function publishedDate(v) {
  if (!v.publishedAt) return null;
  const d = new Date(v.publishedAt);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("sv-SE", { timeZone: TZ });
}

function backfillDailyReports(cfg, store, todayKey) {
  const reportDir = path.join(ROOT, "reports", "daily");
  const dataDir = path.join(ROOT, "data", "daily");
  let filled = 0;

  for (let i = cfg.searchPeriodDays; i >= 1; i--) {
    const d = addDays(todayKey, -i);
    const mdPath = path.join(reportDir, `${d}.md`);
    if (fs.existsSync(mdPath)) continue; // a real daily report already exists

    const items = Object.values(store.vacancies).filter((v) => publishedDate(v) === d);
    if (!items.length) continue;
    const entry = items.filter((v) => v.entry);

    const bySource = new Map();
    for (const v of items) {
      const s = v.source || "rabota.by";
      bySource.set(s, (bySource.get(s) || 0) + 1);
    }

    const skillMap = new Map();
    for (const v of entry) for (const s of v.skills || []) skillMap.set(s, (skillMap.get(s) || 0) + 1);
    const topSkills = [...skillMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);

    const lines = [];
    lines.push(`# Job Radar — ${d} (восстановленный срез)`);
    lines.push("");
    lines.push(
      "_Ежедневный сбор за этот день не выполнялся (ПК был выключен или система ещё не работала). Срез восстановлен по дате публикации из следующего запуска._"
    );
    lines.push("");
    lines.push(
      `**Вакансий за день: ${items.length}** · entry-level: ${entry.length} · источники: ${[...bySource.entries()]
        .map(([s, n]) => `${s} ${n}`)
        .join(" · ")}`
    );
    lines.push("");

    if (entry.length) {
      lines.push("## Entry-level вакансии");
      lines.push("");
      const sorted = [...entry]
        .sort((a, b) => String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")))
        .slice(0, 60);
      for (const v of sorted) {
        const bits = [
          v.company,
          v.area || null,
          fmtSalary(v),
          fmtFormats(v.workFormats) || null,
          EXPERIENCE_LABEL[v.experience] || null,
        ].filter(Boolean);
        lines.push(`- **[${v.name}](${v.url})** — ${bits.join(" · ")}`);
        const skills = (v.skills?.length ? v.skills : v.keySkills || []).slice(0, 8).join(", ");
        if (skills) lines.push(`  - технологии: ${skills}`);
      }
      lines.push("");
    }

    if (topSkills.length) {
      lines.push("## Технологии");
      lines.push("");
      lines.push(topSkills.map(([s, n]) => `${s} (${n})`).join(" · "));
      lines.push("");
    }

    fs.writeFileSync(mdPath, lines.join("\n"), "utf8");
    fs.writeFileSync(
      path.join(dataDir, `${d}.json`),
      JSON.stringify(
        {
          date: d,
          restored: true,
          generatedAt: new Date().toISOString(),
          newTotal: items.length,
          newEntry: entry.length,
          bySource: Object.fromEntries(bySource),
          topSkills: Object.fromEntries(topSkills),
          note: "restored from publication date after a missed run",
        },
        null,
        2
      ),
      "utf8"
    );
    filled++;
  }

  return filled;
}

function readStatus() {
  const p = path.join(ROOT, "data", "status.json");
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

function writeStatus(status) {
  fs.writeFileSync(
    path.join(ROOT, "data", "status.json"),
    JSON.stringify(status, null, 2),
    "utf8"
  );
}

/* ------------------------------------------------------------------ */
/* 1. Search                                                           */
/* ------------------------------------------------------------------ */

const found = new Map();
let searchErrors = 0;
let captchaHit = false;

if (runSources.includes("rabota.by")) {
for (const q of cfg.queries) {
  try {
    const items = await searchVacancies(cfg, q);
    let kept = 0;
    for (const raw of items) {
      if (!isItTitle(raw.name)) continue;
      const id = String(raw.vacancyId);
      let e = found.get(id);
      if (!e) {
        e = { raw, tracks: new Set(), queries: new Set() };
        found.set(id, e);
      }
      e.tracks.add(q.track);
      e.queries.add(q.id);
      kept++;
    }
    log(`search ${q.id}: fetched=${items.length} kept=${kept}`);
  } catch (e) {
    if (e instanceof CaptchaError) {
      captchaHit = true;
      log(`search ${q.id}: CAPTCHA — aborting searches`);
      break;
    }
    searchErrors++;
    log(`search ${q.id}: ERROR ${e.message}`);
  }
  await sleep(cfg.requestDelayMs);
}
}
log(`search done: unique=${found.size} errors=${searchErrors}`);

if (runSources.includes("rabota.by")) {
  if (captchaHit || (searchErrors > 0 && searchErrors === cfg.queries.length)) {
    sourcesFailed.push("rabota.by");
  } else {
    sourcesOk.push("rabota.by");
  }
}

/* ------------------------------------------------------------------ */
/* 2. Merge into store                                                 */
/* ------------------------------------------------------------------ */

let newCount = 0;

for (const [id, e] of found) {
  const existing = store.vacancies[id];
  const n = normalizeVacancy(e.raw, {
    id: [...e.queries][0],
    track: [...e.tracks][0],
  });
  n.tracks = [...e.tracks];
  n.queries = [...e.queries];

  if (existing) {
    existing.lastSeen = today;
    existing.name = n.name || existing.name;
    existing.company = n.company || existing.company;
    existing.area = n.area || existing.area;
    existing.salaryFrom = n.salaryFrom ?? existing.salaryFrom;
    existing.salaryTo = n.salaryTo ?? existing.salaryTo;
    existing.currency = n.currency ?? existing.currency;
    existing.gross = n.gross ?? existing.gross;
    existing.experience = n.experience ?? existing.experience;
    existing.employment = n.employment ?? existing.employment;
    existing.workFormats = n.workFormats?.length ? n.workFormats : existing.workFormats;
    existing.publishedAt = n.publishedAt ?? existing.publishedAt;
    existing.tracks = [...new Set([...(existing.tracks || []), ...n.tracks])];
    existing.queries = [...new Set([...(existing.queries || []), ...n.queries])];
  } else {
    n.firstSeen = today;
    n.lastSeen = today;
    const verdict = isEntry(n, "");
    n.entry = verdict.entry;
    n.entryReason = verdict.reason;
    store.vacancies[id] = n;
    newCount++;
  }
}

log(`merge done: new=${newCount} total=${Object.keys(store.vacancies).length}`);

/* ------------------------------------------------------------------ */
/* 2b. External sources: Telegram + LinkedIn                           */
/* ------------------------------------------------------------------ */

const external = [];
if (runSources.includes("telegram")) {
  try {
    const { items, ok } = await collectTelegram(cfg, cfg.queries);
    external.push(...items);
    (ok ? sourcesOk : sourcesFailed).push("telegram");
    log(`telegram: collected=${items.length} ok=${ok}`);
  } catch (e) {
    sourcesFailed.push("telegram");
    log(`telegram: ERROR ${e.message}`);
  }
}
if (runSources.includes("linkedin")) {
  try {
    const { items, ok } = await collectLinkedIn(cfg, cfg.queries);
    external.push(...items);
    (ok ? sourcesOk : sourcesFailed).push("linkedin");
    log(`linkedin: collected=${items.length} ok=${ok}`);
  } catch (e) {
    sourcesFailed.push("linkedin");
    log(`linkedin: ERROR ${e.message}`);
  }
}
if (runSources.includes("praca.by")) {
  try {
    const { items, ok } = await collectPraca(cfg, cfg.queries);
    external.push(...items);
    (ok ? sourcesOk : sourcesFailed).push("praca.by");
    log(`praca.by: collected=${items.length} ok=${ok}`);
  } catch (e) {
    sourcesFailed.push("praca.by");
    log(`praca.by: ERROR ${e.message}`);
  }
}
if (runSources.includes("belmeta.com")) {
  try {
    const { items, ok } = await collectBelmeta(cfg, cfg.queries);
    external.push(...items);
    (ok ? sourcesOk : sourcesFailed).push("belmeta.com");
    log(`belmeta.com: collected=${items.length} ok=${ok}`);
  } catch (e) {
    sourcesFailed.push("belmeta.com");
    log(`belmeta.com: ERROR ${e.message}`);
  }
}

let externalNew = 0;
for (const v of external) {
  const existing = store.vacancies[v.id];
  if (existing) {
    existing.lastSeen = today;
    existing.name = v.name || existing.name;
    existing.company = v.company || existing.company;
    existing.area = v.area || existing.area;
    existing.salaryFrom = v.salaryFrom ?? existing.salaryFrom;
    existing.salaryTo = v.salaryTo ?? existing.salaryTo;
    existing.currency = v.currency ?? existing.currency;
    existing.workFormats = v.workFormats?.length ? v.workFormats : existing.workFormats;
    existing.publishedAt = v.publishedAt ?? existing.publishedAt;
    existing.entry = existing.entry || v.entry;
    existing.entryReason = existing.entryReason || v.entryReason;
    existing.skills = [...new Set([...(existing.skills || []), ...(v.skills || [])])].sort();
    existing.tracks = [...new Set([...(existing.tracks || []), ...v.tracks])];
    existing.queries = [...new Set([...(existing.queries || []), ...v.queries])];
  } else {
    v.firstSeen = today;
    v.lastSeen = today;
    store.vacancies[v.id] = v;
    externalNew++;
  }
}
log(
  `external merge done: new=${externalNew} total=${Object.keys(store.vacancies).length}`
);

/* ------------------------------------------------------------------ */
/* 3. Descriptions for fresh vacancies (fills skills + entry flags)    */
/* ------------------------------------------------------------------ */

const weekAgo = addDays(today, -6);
const needDetails = Object.values(store.vacancies)
  .filter(
    (v) =>
      v.entry &&
      (!v.source || v.source === "rabota.by") &&
      !v.detailsFetchedAt &&
      !v.detailsAttemptedAt &&
      v.firstSeen &&
      v.firstSeen >= weekAgo
  )
  .sort((a, b) => {
    const aToday = a.firstSeen === today ? 1 : 0;
    const bToday = b.firstSeen === today ? 1 : 0;
    if (aToday !== bToday) return bToday - aToday;
    return String(b.publishedAt || "").localeCompare(String(a.publishedAt || ""));
  });

let detailsFetched = 0;
for (const v of needDetails) {
  if (detailsFetched >= cfg.maxDescriptionsPerRun) break;
  try {
    const d = await fetchVacancyDetails(v.id);
    if (!d) {
      v.detailsAttemptedAt = new Date().toISOString();
    } else {
      const verdict = isEntry(v, d.text);
      if (verdict.entry) {
        v.entry = true;
        v.entryReason = v.entryReason || verdict.reason;
      }
      v.skills = [
        ...new Set([...detectSkills(d.text), ...detectSkills(v.name)]),
      ].sort();
      v.keySkills = [...new Set(d.keySkills || [])].sort();
      v.english = detectEnglish(d.text);
      v.descSnippet = d.text.replace(/\s+/g, " ").slice(0, 400);
      if (!v.experience) v.experience = d.experience;
      if (!v.workFormats?.length && d.workFormats?.length) v.workFormats = d.workFormats;
      v.detailsFetchedAt = new Date().toISOString();
      detailsFetched++;
    }
  } catch (e) {
    if (e instanceof CaptchaError) {
      captchaHit = true;
      log("details: CAPTCHA — stopping description fetch");
      break;
    }
    log(`details ${v.id}: ERROR ${e.message}`);
  }
  await sleep(cfg.descriptionDelayMs);
}

log(
  `details done: fetched=${detailsFetched} candidates=${needDetails.length}` +
    (captchaHit ? " (captcha)" : "")
);

saveStore(store);

/* ------------------------------------------------------------------ */
/* 4. Daily report                                                     */
/* ------------------------------------------------------------------ */

const todays = Object.values(store.vacancies).filter((v) => v.firstSeen === today);
const todaysEntry = todays.filter((v) => v.entry);

const SOURCE_LABEL = {
  "rabota.by": "rabota.by",
  telegram: "Telegram",
  linkedin: "LinkedIn",
  "praca.by": "praca.by",
  "belmeta.com": "belmeta.com",
};

const sourceCounts = new Map();
for (const v of todays) {
  const s = v.source || "rabota.by";
  sourceCounts.set(s, (sourceCounts.get(s) || 0) + 1);
}
const sourceSummary = [...sourceCounts.entries()]
  .sort((a, b) => b[1] - a[1])
  .map(([s, n]) => `${SOURCE_LABEL[s] || s} ${n}`)
  .join(" · ");

const trackOrder = [
  ...new Set([
    ...cfg.queries.map((q) => q.track),
    ...todays.map((v) => v.tracks?.[0]).filter(Boolean),
  ]),
];

const byTrack = new Map();
for (const v of todaysEntry) {
  const track = v.tracks?.[0] || "Другое";
  if (!byTrack.has(track)) byTrack.set(track, []);
  byTrack.get(track).push(v);
}

function trackStats(list) {
  const sal = list
    .filter((v) => (v.currency === "BYR" || v.currency === "BYN") && salaryMid(v))
    .map(salaryMid);
  return {
    count: list.length,
    strict: list.filter((v) => v.experience === "noExperience").length,
    salaryMedian: median(sal),
    withSalary: sal.length,
  };
}

const skillCounts = new Map();
for (const v of todaysEntry) {
  for (const s of v.skills || []) skillCounts.set(s, (skillCounts.get(s) || 0) + 1);
}
const topSkills = [...skillCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);

const remoteCount = todaysEntry.filter((v) => v.workFormats?.includes("REMOTE")).length;
const withSalary = todaysEntry.filter((v) => v.salaryFrom || v.salaryTo).length;

/* --- markdown ----------------------------------------------------- */

const lines = [];
lines.push(`# Job Radar — ${today}`);
lines.push("");
const reportedSources = [
  ...new Set([...(cfg.sources || []), ...activeSources, ...sourceCounts.keys()]),
];
lines.push(
  `Источники: ${reportedSources.map((s) => SOURCE_LABEL[s] || s).join(" · ")} · окно поиска: последние ${cfg.searchPeriodDays} дн. · запуск: ${startedAt.toISOString()}`
);
lines.push("");
lines.push(
  `**Новых вакансий: ${todays.length}** · entry-level (без опыта / junior): **${todaysEntry.length}**` +
    (searchErrors ? ` · ошибок поиска: ${searchErrors}` : "")
);
if (sourceSummary) {
  lines.push("");
  lines.push(`По источникам: ${sourceSummary}`);
}
lines.push("");

if (byTrack.size) {
  lines.push("## По направлениям");
  lines.push("");
  lines.push("| Направление | Новых | Без опыта | Медианная вилка, BYN |");
  lines.push("|---|---:|---:|---:|");
  for (const track of trackOrder) {
    const list = byTrack.get(track);
    if (!list?.length) continue;
    const s = trackStats(list);
    lines.push(
      `| ${mdEscape(track)} | ${s.count} | ${s.strict} | ${
        s.salaryMedian ? s.salaryMedian.toLocaleString("ru-RU") : "—"
      } |`
    );
  }
  lines.push("");
}

lines.push("## Новые entry-level вакансии");
lines.push("");

let shown = 0;
const MAX_SHOWN = 100;
for (const track of trackOrder) {
  const list = byTrack.get(track);
  if (!list?.length) continue;
  list.sort((a, b) => String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")));
  lines.push(`### ${track} (${list.length})`);
  lines.push("");
  for (const v of list) {
    if (shown >= MAX_SHOWN) break;
    const bits = [
      v.company,
      v.area || null,
      fmtSalary(v),
      fmtFormats(v.workFormats) || null,
      EXPERIENCE_LABEL[v.experience] || null,
    ].filter(Boolean);
    const skills = (v.skills?.length ? v.skills : v.keySkills || []).slice(0, 8).join(", ");
    lines.push(`- **[${v.name}](${v.url})** — ${bits.join(" · ")}`);
    if (skills) lines.push(`  - технологии: ${skills}`);
    shown++;
  }
  lines.push("");
  if (shown >= MAX_SHOWN) break;
}
if (todaysEntry.length > MAX_SHOWN) {
  lines.push(`_Показаны первые ${MAX_SHOWN} из ${todaysEntry.length}. Полный список — в data/vacancies.json._`);
  lines.push("");
}

const externalToday = todays.filter((v) => v.source && v.source !== "rabota.by");
const externalNotEntry = externalToday.filter((v) => !v.entry);
if (externalNotEntry.length) {
  lines.push("## Внешние источники — прочие вакансии");
  lines.push("");
  lines.push(
    `_${externalNotEntry.length} шт. без явного entry-маркера — просмотрите вручную, часть может подойти._`
  );
  lines.push("");
  const MAX_EXT = 40;
  for (const v of externalNotEntry.slice(0, MAX_EXT)) {
    const badge =
      { telegram: "TG", linkedin: "LI", "praca.by": "PR", "belmeta.com": "BM" }[
        v.source
      ] || "EXT";
    const bits = [
      v.company,
      v.area || null,
      fmtSalary(v),
      fmtFormats(v.workFormats) || null,
    ].filter(Boolean);
    lines.push(`- **[${v.name}](${v.url})** \`${badge}\` — ${bits.join(" · ")}`);
  }
  if (externalNotEntry.length > MAX_EXT) {
    lines.push("");
    lines.push(`_Показаны первые ${MAX_EXT} из ${externalNotEntry.length}._`);
  }
  lines.push("");
}

if (topSkills.length) {
  lines.push("## Что чаще всего требуют (среди новых entry-level)");
  lines.push("");
  lines.push(topSkills.map(([s, c]) => `${s} (${c})`).join(" · "));
  lines.push("");
}

lines.push("## Наблюдения");
lines.push("");
if (!todaysEntry.length) {
  lines.push("- Сегодня новых entry-level вакансий не найдено.");
} else {
  const topTrack = [...byTrack.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  lines.push(
    `- Больше всего новых entry-level вакансий: **${topTrack[0]}** (${topTrack[1].length}).`
  );
  lines.push(
    `- Удалёнка доступна в ${remoteCount} из ${todaysEntry.length} (${Math.round(
      (remoteCount / todaysEntry.length) * 100
    )}%).`
  );
  lines.push(
    `- Вилка указана в ${withSalary} из ${todaysEntry.length} (${Math.round(
      (withSalary / todaysEntry.length) * 100
    )}%).`
  );
  if (topSkills.length) {
    lines.push(`- Самые частые технологии: ${topSkills.slice(0, 5).map(([s]) => s).join(", ")}.`);
  }
}
lines.push("");

const reportDir = path.join(ROOT, "reports", "daily");
fs.mkdirSync(reportDir, { recursive: true });
const reportPath = path.join(reportDir, `${today}.md`);
fs.writeFileSync(reportPath, lines.join("\n"), "utf8");

/* --- daily json --------------------------------------------------- */

const dailyJson = {
  date: today,
  generatedAt: new Date().toISOString(),
  sources: activeSources,
  newTotal: todays.length,
  newEntry: todaysEntry.length,
  searchErrors,
  remoteEntry: remoteCount,
  withSalary,
  bySource: Object.fromEntries(sourceCounts),
  byTrack: Object.fromEntries(
    [...byTrack.entries()].map(([t, list]) => [t, trackStats(list)])
  ),
  topSkills: Object.fromEntries(topSkills),
  topCompanies: (() => {
    const c = new Map();
    for (const v of todaysEntry) c.set(v.company, (c.get(v.company) || 0) + 1);
    return Object.fromEntries([...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10));
  })(),
};

fs.writeFileSync(
  path.join(ROOT, "data", "daily", `${today}.json`),
  JSON.stringify(dailyJson, null, 2),
  "utf8"
);

log(
  `report written: reports/daily/${today}.md (new=${todays.length} entry=${todaysEntry.length})`
);

const backfilled = backfillDailyReports(cfg, store, today);
if (backfilled) log(`backfill: restored ${backfilled} daily slice(s) for missed days`);

runState = appendRun(runState, {
  env,
  at: new Date().toISOString(),
  sourcesOk,
  sourcesFailed,
  newTotal: todays.length,
  newEntry: todaysEntry.length,
  captcha: captchaHit,
});
writeRunState(runState);
log(
  `run journal: ok=[${sourcesOk.join(", ")}] failed=[${sourcesFailed.join(", ")}]`
);

try {
  const out = generateExports();
  log(
    `exports written: ${out.dashboard} · ${out.recommendationMd} · ${out.vacanciesCsv} · ${out.statsCsv}` +
      (out.recommendation ? ` · выбор: ${out.recommendation.track}` : "")
  );
} catch (e) {
  log(`exports: ERROR ${e.message}`);
}

try {
  const prev = readStatus();
  const prevSuccess = prev.lastSuccessAt ? new Date(prev.lastSuccessAt) : null;
  const missedFullDays = prevSuccess
    ? Math.max(0, Math.floor((startedAt.getTime() - prevSuccess.getTime()) / 86400000) - 1)
    : 0;
  const history = [
    ...(prev.history || []),
    {
      at: new Date().toISOString(),
      today,
      newTotal: todays.length,
      newEntry: todaysEntry.length,
      sources: activeSources,
    },
  ].slice(-60);

  writeStatus({
    lastRunAt: startedAt.toISOString(),
    lastSuccessAt: new Date().toISOString(),
    today,
    env,
    sources: runSources,
    sourcesOk,
    sourcesFailed,
    newTotal: todays.length,
    newEntry: todaysEntry.length,
    searchErrors,
    captcha: captchaHit,
    backfilled,
    missedFullDays,
    history,
  });
  log(`status updated (missed full days before run: ${missedFullDays})`);
} catch (e) {
  log(`status: ERROR ${e.message}`);
}

if (shouldPublish) {
  const pub = publishLocal(today, `job-radar(local): ${today}`);
  log(
    pub.published
      ? "published: origin/main updated with today's slice"
      : `publish skipped: ${pub.reason}`
  );
}
