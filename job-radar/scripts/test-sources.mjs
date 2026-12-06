import { loadConfig, log } from "../lib.mjs";
import { collectTelegram } from "../sources/telegram.mjs";
import { collectLinkedIn } from "../sources/linkedin.mjs";
import { collectPraca } from "../sources/praca.mjs";
import { collectBelmeta } from "../sources/belmeta.mjs";

/* Quick check of external sources without writing to the store.
   Usage:
     node scripts/test-sources.mjs            # all
     node scripts/test-sources.mjs telegram praca.by
     node scripts/test-sources.mjs linkedin belmeta.com
*/

const cfg = loadConfig();
const args = process.argv.slice(2);
const want = (s) => !args.length || args.includes(s);

function show(source, list, ok) {
  log(`${source}: ${list.length} vacancies${ok === false ? " (source failed)" : ""}`);
  for (const v of list.slice(0, 10)) {
    console.log(
      `  - [${v.entry ? "entry" : "     "}] ${v.name} | ${v.company} | ${v.url}`
    );
  }
}

if (want("telegram")) {
  const { items, ok } = await collectTelegram(cfg, cfg.queries);
  show("telegram", items, ok);
}

if (want("linkedin")) {
  const { items, ok } = await collectLinkedIn(cfg, cfg.queries);
  show("linkedin", items, ok);
}

if (want("praca.by")) {
  const { items, ok } = await collectPraca(cfg, cfg.queries);
  show("praca.by", items, ok);
}

if (want("belmeta.com")) {
  const { items, ok } = await collectBelmeta(cfg, cfg.queries);
  show("belmeta.com", items, ok);
}
