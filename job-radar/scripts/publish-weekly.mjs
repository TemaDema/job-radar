import { isoWeekKey } from "../lib.mjs";
import { publishLocal } from "./run-state.mjs";

const week = process.argv[2] || isoWeekKey();
const result = publishLocal(week, `job-radar(weekly): ${week}`);
console.log(JSON.stringify({ week, ...result }, null, 2));
