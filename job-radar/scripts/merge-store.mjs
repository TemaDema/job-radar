import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ROOT } from "../lib.mjs";

/* ------------------------------------------------------------------ */
/* Merge two JSON stores produced by parallel local/cloud runs         */
/* ------------------------------------------------------------------ */

const REPO_ROOT = path.dirname(ROOT);
const rel = (p) => path.relative(REPO_ROOT, p).split(path.sep).join("/");

function showStage(stage, repoPath) {
  const out = execFileSync(
    "git",
    ["show", `:${stage}:${repoPath}`],
    { cwd: REPO_ROOT, maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] }
  );
  return JSON.parse(out.toString("utf8"));
}

export function mergeVacancyStores(a, b) {
  const out = {
    version: Math.max(a.version || 1, b.version || 1),
    updatedAt: new Date().toISOString(),
    vacancies: {},
  };
  const ids = new Set([
    ...Object.keys(a.vacancies || {}),
    ...Object.keys(b.vacancies || {}),
  ]);
  for (const id of ids) {
    const x = a.vacancies?.[id];
    const y = b.vacancies?.[id];
    if (!x) {
      out.vacancies[id] = y;
      continue;
    }
    if (!y) {
      out.vacancies[id] = x;
      continue;
    }

    const base = String(y.lastSeen || "") > String(x.lastSeen || "") ? y : x;
    const other = base === y ? x : y;
    const m = { ...base };
    for (const [k, v] of Object.entries(other)) {
      if ((m[k] == null || m[k] === "") && v != null) m[k] = v;
    }
    m.tracks = [...new Set([...(x.tracks || []), ...(y.tracks || [])])];
    m.queries = [...new Set([...(x.queries || []), ...(y.queries || [])])];
    m.skills = [...new Set([...(x.skills || []), ...(y.skills || [])])].sort();
    m.keySkills = [...new Set([...(x.keySkills || []), ...(y.keySkills || [])])].sort();
    m.firstSeen =
      [x.firstSeen, y.firstSeen].filter(Boolean).sort()[0] || base.firstSeen;
    m.lastSeen =
      [x.lastSeen, y.lastSeen].filter(Boolean).sort().pop() || base.lastSeen;
    m.entry = Boolean(x.entry || y.entry);
    m.entryReason = base.entryReason || other.entryReason || null;
    out.vacancies[id] = m;
  }
  return out;
}

export function mergeStatus(a, b) {
  const base =
    String(b.lastSuccessAt || "") > String(a.lastSuccessAt || "") ? b : a;
  const map = new Map();
  for (const h of [...(a.history || []), ...(b.history || [])]) {
    if (!h?.at) continue;
    map.set(`${h.at}|${h.today || ""}`, h);
  }
  const history = [...map.values()]
    .sort((x, y) => String(x.at).localeCompare(String(y.at)))
    .slice(-60);
  return { ...base, history };
}

export function mergeConflicts() {
  const vacRepo = rel(path.join(ROOT, "data", "vacancies.json"));
  const statusRepo = rel(path.join(ROOT, "data", "status.json"));
  const oursVac = showStage(2, vacRepo);
  const theirsVac = showStage(3, vacRepo);
  const oursStatus = showStage(2, statusRepo);
  const theirsStatus = showStage(3, statusRepo);

  const vac = mergeVacancyStores(oursVac, theirsVac);
  const status = mergeStatus(oursStatus, theirsStatus);

  fs.writeFileSync(
    path.join(ROOT, "data", "vacancies.json"),
    JSON.stringify(vac, null, 1),
    "utf8"
  );
  fs.writeFileSync(
    path.join(ROOT, "data", "status.json"),
    JSON.stringify(status, null, 2),
    "utf8"
  );

  return {
    vacancies: Object.keys(vac.vacancies).length,
    history: status.history.length,
    status,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const out = mergeConflicts();
  console.log(
    `merged: vacancies=${out.vacancies} history=${out.history} status=${out.status.today}/${out.status.env}`
  );
}
