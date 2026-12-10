/**
 * Writes one year-end report JSON per server. Recomputes the derived monthly
 * tables first, then reads the year files; the only other output is the JSON.
 *
 *   bun run report <dataDir> <year> <outDir> [--guild <id>] [--no-names]
 *
 * Names are looked up with DISCORD_TOKEN; --no-names leaves them null.
 */
import fs from "node:fs";
import path from "node:path";
import { derive } from "../derive";
import { buildReport, LEADERBOARD_SIZE } from "../report/build";
import { lookupNames } from "../report/names";
import { loadSuppressed, openPrivacyDb } from "../store/privacy";
import { Store } from "../store/store";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const [, value] = args.splice(i, 2);
  return value;
};
const noNames = args.includes("--no-names");
if (noNames) args.splice(args.indexOf("--no-names"), 1);
const onlyGuild = flag("--guild");
const [dataDir, yearArg, outDir] = args;
const year = Number(yearArg);
if (!dataDir || !Number.isInteger(year) || !outDir) {
  console.error("usage: bun run report <dataDir> <year> <outDir> [--guild <id>] [--no-names]");
  process.exit(2);
}
const token = process.env.DISCORD_TOKEN;
if (!noNames && !token) {
  console.error("DISCORD_TOKEN is not set; pass --no-names to skip name lookups");
  process.exit(2);
}

const store = new Store(dataDir);
const members = store.getExisting(year, "members");
const guild = store.getExisting(year, "guild");
if (!guild) {
  console.error(`no guild file for ${year} in ${dataDir}`);
  process.exit(1);
}
if (members) {
  const r = derive(guild, members, Date.now());
  console.log(`derived ${r.months} guild-months and ${r.cohorts} cohorts`);
} else {
  console.warn("no members file: community, newcomer and leaderboard sections use existing derived data only");
}

const privacy = openPrivacyDb(dataDir);
const suppressed = new Set([...loadSuppressed(privacy, "leaderboard"), ...loadSuppressed(privacy, "forget")]);
privacy.close();

const guildIds = onlyGuild
  ? [onlyGuild]
  : (guild.query("SELECT DISTINCT guild_id FROM guild_hourly").all() as { guild_id: string }[]).map((r) => r.guild_id);

fs.mkdirSync(outDir, { recursive: true });
for (const guildId of guildIds) {
  const report = buildReport(guild, members, { guildId, year, suppressed, leaderboardDepth: noNames ? LEADERBOARD_SIZE : LEADERBOARD_SIZE + 10 });
  const ids = report.leaderboard.flatMap((m) => m.top.map((e) => e.user_id));
  const names = noNames ? new Map<string, string | null>() : await lookupNames(token!, guildId, ids);
  // The policy publishes only rank, message count and current display name. Deleted accounts drop out and the next member moves up.
  const leaderboard = report.leaderboard.map((m) => ({
    month: m.month,
    top: m.top
      .filter(({ user_id }) => noNames || names.get(user_id) != null)
      .slice(0, LEADERBOARD_SIZE)
      .map(({ user_id, messages }, i) => ({ rank: i + 1, messages, name: names.get(user_id) ?? null })),
  }));
  const out = { ...report, generated_at: new Date().toISOString(), leaderboard };
  const file = path.join(outDir, `report-${year}-${guildId}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.log(`wrote ${file} (${leaderboard.reduce((n, m) => n + m.top.length, 0)} leaderboard entries)`);
}
store.close();
