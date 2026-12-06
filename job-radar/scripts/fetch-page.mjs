#!/usr/bin/env node
import { stripHtml, decodeEntities } from "../lib.mjs";

/* ------------------------------------------------------------------ */
/* fetch-page.mjs — запасной загрузчик страниц                         */
/*                                                                     */
/* Нужен, когда встроенный web_fetch недоступен (нет баланса API).      */
/* Работает обычным fetch, без ключей и сторонних сервисов.             */
/*                                                                     */
/*   node scripts/fetch-page.mjs https://example.com/article           */
/*   node scripts/fetch-page.mjs <url> --max 12000 --json              */
/* ------------------------------------------------------------------ */

const args = process.argv.slice(2);
const url = args.find((a) => !a.startsWith("-"));
if (!url) {
  console.error("usage: node scripts/fetch-page.mjs <url> [--max N] [--json]");
  process.exit(2);
}

const maxIdx = args.indexOf("--max");
const maxChars = maxIdx >= 0 ? Number(args[maxIdx + 1]) || 20000 : 20000;
const asJson = args.includes("--json");

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0 Safari/537.36";

function extractTitle(html) {
  const m = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(stripHtml(m[1])).trim() : "";
}

function extractBody(html) {
  let s = String(html);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");
  s = s.replace(/<nav[\s\S]*?<\/nav>/gi, " ");
  s = s.replace(/<header[\s\S]*?<\/header>/gi, " ");
  s = s.replace(/<footer[\s\S]*?<\/footer>/gi, " ");
  s = s.replace(/<\/(p|div|li|h[1-6]|tr|section|article|br)>/gi, "\n");
  s = stripHtml(s);
  s = decodeEntities(s);
  return s
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 1)
    .join("\n");
}

const res = await fetch(url, {
  headers: {
    "User-Agent": UA,
    Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
    "Accept-Language": "ru,en;q=0.8",
  },
  redirect: "follow",
  signal: AbortSignal.timeout(30000),
});

const type = res.headers.get("content-type") || "";
const raw = await res.text();
const isHtml = /html/i.test(type) || /^\s*<(!doctype|html)/i.test(raw);
const title = isHtml ? extractTitle(raw) : "";
const text = isHtml ? extractBody(raw) : raw;
const clipped = text.slice(0, maxChars);

if (asJson) {
  console.log(
    JSON.stringify(
      { url, status: res.status, contentType: type, title, chars: text.length, text: clipped },
      null,
      2
    )
  );
} else {
  console.log(`# ${title || url}`);
  console.log(`# ${url} · HTTP ${res.status} · ${type} · ${text.length} chars`);
  console.log("");
  console.log(clipped);
}
