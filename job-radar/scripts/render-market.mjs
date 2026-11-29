import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, isoWeekKey } from "../lib.mjs";

/* ------------------------------------------------------------------ */
/* Render three separate market pages from weekly Markdown analyses   */
/* ------------------------------------------------------------------ */

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);

function inline(s) {
  let t = esc(s);
  t = t.replace(/`([^`]+)`/g, "<code>$1</code>");
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  t = t.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    '<a href="$2" target="_blank" rel="noreferrer">$1</a>'
  );
  return t;
}

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function mdToHtml(md) {
  const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let list = null;

  const closeList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      closeList();
      continue;
    }

    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      closeList();
      const level = h[1].length;
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
      continue;
    }

    if (/^\s*---+\s*$/.test(line)) {
      closeList();
      out.push("<hr>");
      continue;
    }

    if (line.startsWith(">")) {
      closeList();
      out.push(`<blockquote>${inline(line.replace(/^>\s?/, ""))}</blockquote>`);
      continue;
    }

    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    if (ul) {
      if (list !== "ul") {
        closeList();
        out.push("<ul>");
        list = "ul";
      }
      out.push(`<li>${inline(ul[1])}</li>`);
      continue;
    }

    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ol) {
      if (list !== "ol") {
        closeList();
        out.push("<ol>");
        list = "ol";
      }
      out.push(`<li>${inline(ol[1])}</li>`);
      continue;
    }

    if (
      line.includes("|") &&
      lines[i + 1] &&
      /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) &&
      lines[i + 1].includes("-")
    ) {
      closeList();
      const header = splitRow(line);
      i++;
      const rows = [];
      while (i + 1 < lines.length && lines[i + 1].includes("|") && lines[i + 1].trim()) {
        rows.push(splitRow(lines[++i]));
      }
      out.push(
        '<div class="table-wrap"><table><thead><tr>' +
          header.map((c) => `<th>${inline(c)}</th>`).join("") +
          "</tr></thead><tbody>" +
          rows
            .map(
              (r) =>
                "<tr>" + r.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>"
            )
            .join("") +
          "</tbody></table></div>"
      );
      continue;
    }

    closeList();
    out.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  return out.join("\n");
}

const NAV = (active) => {
  const items = [
    ["dashboard.html", "Главная", "dashboard"],
    ["market.html", "Рынок IT", "market"],
    ["qa.html", "QA", "qa"],
    ["dev.html", "Разработка", "dev"],
  ];
  return `<nav class="topnav">${items
    .map(
      ([href, label, key]) =>
        `<a href="${href}"${key === active ? ' class="active"' : ""}>${label}</a>`
    )
    .join("")}</nav>`;
};

const STYLE = `
  :root { --bg:#f5f7fb; --card:#fff; --ink:#1c2430; --muted:#68727f; --line:#e4e8ef; --accent:#3f6fe0; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.6 "Segoe UI", system-ui, -apple-system, sans-serif; }
  .wrap { max-width:900px; margin:0 auto; padding:22px 18px 60px; }
  .topnav { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:22px; }
  .topnav a { background:#e9eef9; color:#33415c; text-decoration:none; padding:8px 13px; border-radius:999px; font-size:14px; }
  .topnav a.active { background:var(--accent); color:#fff; }
  .kicker { color:var(--muted); font-size:13px; text-transform:uppercase; letter-spacing:.05em; }
  h1 { font-size:30px; line-height:1.2; margin:6px 0 8px; }
  .meta { color:var(--muted); font-size:13px; margin-bottom:22px; }
  article { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:24px; }
  article h1 { font-size:25px; }
  article h2 { font-size:21px; margin:28px 0 10px; }
  article h3 { font-size:17px; margin:22px 0 8px; }
  article p { margin:10px 0; }
  article ul, article ol { margin:10px 0; padding-left:22px; }
  article li { margin:6px 0; }
  a { color:var(--accent); }
  blockquote { margin:14px 0; padding:10px 14px; border-left:3px solid #b9c9ee; background:#f6f8fd; color:#41506b; }
  code { background:#eef2f8; padding:1px 5px; border-radius:5px; font-size:.92em; }
  hr { border:0; border-top:1px solid var(--line); margin:22px 0; }
  .table-wrap { overflow-x:auto; margin:14px 0; }
  table { width:100%; border-collapse:collapse; font-size:14px; }
  th, td { padding:8px; border-bottom:1px solid var(--line); text-align:left; }
  th { color:var(--muted); font-weight:600; }
  footer { color:var(--muted); font-size:12.5px; margin-top:18px; }
  @media (max-width:640px) {
    .wrap { padding:16px 12px 40px; }
    h1 { font-size:24px; }
    article { padding:18px 14px; }
    article h2 { font-size:19px; }
  }
`;

function latestWeekFile(suffix) {
  const dir = path.join(ROOT, "reports", "weekly");
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(suffix))
    .sort();
  return files.length ? files[files.length - 1] : null;
}

function readAnalysis(week, suffix) {
  const dir = path.join(ROOT, "reports", "weekly");
  const exact = path.join(dir, `${week}${suffix}`);
  if (fs.existsSync(exact)) return { md: fs.readFileSync(exact, "utf8"), week };
  const latest = latestWeekFile(suffix);
  if (latest) {
    return {
      md: fs.readFileSync(path.join(dir, latest), "utf8"),
      week: latest.replace(suffix, ""),
      stale: true,
    };
  }
  return { md: "", week, stale: false };
}

const PAGES = [
  {
    slug: "market",
    title: "Мир IT и ИИ",
    suffix: "-market.md",
    lead: "Общая ситуация на рынке, влияние автоматизации и актуальность входа в IT.",
  },
  {
    slug: "qa",
    title: "QA и тестирование",
    suffix: "-qa.md",
    lead: "Отдельный разбор направления QA: что меняет ИИ, где спрос устойчив, с чего начать.",
  },
  {
    slug: "dev",
    title: "Разработка",
    suffix: "-dev.md",
    lead: "Отдельный разбор разработки: рынок, ИИ-инструменты, порог входа и устойчивые специализации.",
  },
];

export function renderMarketPages(weekArg) {
  const week = weekArg || isoWeekKey();
  const dir = path.join(ROOT, "reports");
  fs.mkdirSync(dir, { recursive: true });
  const written = [];

  for (const page of PAGES) {
    const found = readAnalysis(week, page.suffix);
    const body = found.md
      ? mdToHtml(found.md)
      : mdToHtml(
          [
            `## Отчёт за неделю ${week} ещё не сформирован`,
            "",
            "Недельный анализ появится после запуска отчёта в понедельник. Пока смотрите [главный дашборд](dashboard.html).",
          ].join("\n")
        );

    const html = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(page.title)} — Job Radar</title>
<style>${STYLE}</style>
</head>
<body>
<div class="wrap">
  ${NAV(page.slug)}
  <div class="kicker">Job Radar · неделя ${esc(found.week || week)}</div>
  <h1>${esc(page.title)}</h1>
  <div class="meta">${esc(page.lead)} · обновлено ${esc(
      new Date().toLocaleString("ru-RU")
    )}${found.stale ? " · показан последний доступный отчёт" : ""}</div>
  <article>
    ${body}
  </article>
  <footer>Анализ информационный, не гарантия трудоустройства. Источники указаны в тексте отчёта.</footer>
</div>
</body>
</html>`;

    const out = path.join(dir, `${page.slug}.html`);
    fs.writeFileSync(out, html, "utf8");
    written.push(`reports/${page.slug}.html`);
  }

  return { week, written };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = renderMarketPages(process.argv[2]);
  console.log(`rendered: ${out.written.join(" · ")} (week ${out.week})`);
}
