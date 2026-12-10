import type { Database } from "bun:sqlite";

/** Audit-log action types shown as moderation; everything else is admin upkeep. */
export const MODERATION_ACTIONS: Record<number, string> = {
  20: "kick",
  22: "ban",
  23: "unban",
  72: "message_delete",
  73: "message_bulk_delete",
  143: "automod_block",
  144: "automod_flag",
  145: "automod_timeout",
  146: "automod_quarantine",
};

const THREAD_TYPES = [10, 11, 12];
const VOICE_TYPES = [2, 13];
const DISCORD_EPOCH = 1420070400000n;
const createdYear = (id: string) =>
  /^\d+$/.test(id) && new Date(Number((BigInt(id) >> 22n) + DISCORD_EPOCH)).getUTCFullYear();
export const LEADERBOARD_SIZE = 5;
/** Days without a signal shorter than this are treated as quiet, not as a collection gap. */
const MAX_QUIET_DAYS = 2;

export interface DayRange {
  from: string;
  to: string;
}

export interface LeaderboardEntry {
  rank: number;
  user_id: string;
  messages: number;
  active_days: number;
}

export interface BuildOptions {
  guildId: string;
  year: number;
  /** Users left out of rankings (leaderboard opt-outs and deletions). */
  suppressed: Set<string>;
  /** Candidates kept per month, so entries dropped after name lookup can be backfilled. */
  leaderboardDepth?: number;
}

const KST_DAY = (col: string) => `date(${col} * 3600 + 32400, 'unixepoch')`;

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
}

/** Merges sorted days into ranges, bridging short quiet stretches. */
export function toRanges(days: string[], maxGap = MAX_QUIET_DAYS): DayRange[] {
  const out: DayRange[] = [];
  for (const day of days) {
    const last = out[out.length - 1];
    if (last && daysBetween(last.to, day) <= maxGap + 1) last.to = day;
    else out.push({ from: day, to: day });
  }
  return out;
}

function ratio(n: number, d: number): number | null {
  return d > 0 ? n / d : null;
}

function quarterOf(day: string): string {
  return `Q${Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1}`;
}

export function buildReport(guild: Database, members: Database | null, opts: BuildOptions) {
  const { guildId: g, year } = opts;
  const all = <T>(sql: string, ...params: any[]) => guild.query(sql).all(...params) as T[];
  const one = <T>(sql: string, ...params: any[]) => guild.query(sql).get(...params) as T;

  const daily = all<{
    day: string;
    messages: number;
    bot_messages: number;
    content: number;
    joins: number;
    leaves: number;
  }>(
    `SELECT ${KST_DAY("hour")} AS day, SUM(messages) messages, SUM(bot_messages) bot_messages,
       SUM(msgs_with_content) content, SUM(joins) joins, SUM(leaves) leaves
     FROM guild_hourly WHERE guild_id = ? GROUP BY day ORDER BY day`,
    g
  ).filter((d) => d.day.startsWith(String(year)));

  const collectedDays = all<{ day: string }>(
    `SELECT DISTINCT ${KST_DAY("hour")} AS day FROM ingest_coverage_hourly WHERE events > 0 ORDER BY day`
  ).map((r) => r.day);

  const activeDays = daily.filter((d) => d.messages > 0);
  const period = activeDays.length
    ? { from: activeDays[0].day, to: activeDays[activeDays.length - 1].day }
    : null;
  const contentRanges = toRanges(daily.filter((d) => d.content > 0).map((d) => d.day));
  const memberRanges = toRanges(daily.filter((d) => d.joins + d.leaves > 0).map((d) => d.day));
  const collectedRanges = toRanges(collectedDays, 0);

  const totals = one<Record<string, number>>(
    `SELECT SUM(messages) messages, SUM(bot_messages) bot_messages, SUM(msgs_with_content) msgs_with_content,
       SUM(msgs_nonempty) msgs_nonempty, SUM(total_length) total_length, SUM(replies) replies,
       SUM(forwards) forwards, SUM(msgs_with_links) msgs_with_links,
       SUM(msgs_with_attachments) msgs_with_attachments, SUM(attachments) attachments,
       SUM(reactions_add) reactions, SUM(reactions_add_burst) super_reactions, SUM(joins) joins,
       SUM(leaves) leaves, SUM(polls_created) polls_created, SUM(poll_votes_add) poll_votes
     FROM guild_hourly WHERE guild_id = ?`,
    g
  );
  const n = (k: string) => totals?.[k] ?? 0;

  // Averages, peaks and the daily and hourly series count members' messages; bots only show in the totals.
  const hourly = all<{ hour: number; messages: number }>(
    `SELECT (hour + 9) % 24 AS hour, SUM(messages - bot_messages) messages FROM guild_hourly WHERE guild_id = ? GROUP BY 1 ORDER BY 1`,
    g
  );
  const weekdayDays = new Map<number, number>();
  const weekdayMsgs = new Map<number, number>();
  for (const d of activeDays) {
    const wd = new Date(`${d.day}T00:00:00Z`).getUTCDay();
    weekdayDays.set(wd, (weekdayDays.get(wd) ?? 0) + 1);
    weekdayMsgs.set(wd, (weekdayMsgs.get(wd) ?? 0) + d.messages - d.bot_messages);
  }
  const busiestHour = one<{ hour: number; messages: number } | null>(
    `SELECT hour, messages - bot_messages AS messages FROM guild_hourly WHERE guild_id = ? ORDER BY 2 DESC LIMIT 1`,
    g
  );
  const monthly = all<Record<string, any>>(
    `SELECT substr(${KST_DAY("hour")}, 1, 7) AS month, SUM(messages) messages, SUM(bot_messages) bot_messages,
       SUM(reactions_add) reactions, SUM(joins) joins, SUM(leaves) leaves
     FROM guild_hourly WHERE guild_id = ? GROUP BY month ORDER BY month`,
    g
  );

  const channelRows = all<{ id: string; name: string | null; type: number | null; messages: number; human: number }>(
    `SELECT COALESCE(CASE WHEN c.type IN (${THREAD_TYPES}) THEN c.parent_id END, h.channel_id) AS id,
       p.name AS name, p.type AS type, SUM(h.messages) messages, SUM(h.messages - h.bot_messages) human
     FROM channel_hourly h
     LEFT JOIN channels c ON c.guild_id = h.guild_id AND c.channel_id = h.channel_id
     LEFT JOIN channels p ON p.guild_id = h.guild_id
       AND p.channel_id = COALESCE(CASE WHEN c.type IN (${THREAD_TYPES}) THEN c.parent_id END, h.channel_id)
     WHERE h.guild_id = ? GROUP BY 1 ORDER BY human DESC`,
    g
  );
  // Private channels have an empty stored name and are never listed by name.
  const publicChannels = channelRows.filter((c) => c.name && c.human > 0);
  // Messages in bot-command channels are mostly commands, so they rank apart.
  const isBotChannel = (c: { name: string | null }) => /\bbots?\b/i.test(c.name ?? "");
  const botChannels = publicChannels.filter(isBotChannel);
  const chatChannels = publicChannels.filter((c) => !isBotChannel(c));
  const botChannelIds = new Set(botChannels.map((c) => c.id));
  const botChannelByDay = new Map<string, number>();
  for (const r of all<{ day: string; id: string; human: number }>(
    `SELECT ${KST_DAY("h.hour")} AS day,
       COALESCE(CASE WHEN c.type IN (${THREAD_TYPES}) THEN c.parent_id END, h.channel_id) AS id,
       SUM(h.messages - h.bot_messages) human
     FROM channel_hourly h
     LEFT JOIN channels c ON c.guild_id = h.guild_id AND c.channel_id = h.channel_id
     WHERE h.guild_id = ? GROUP BY 1, 2`,
    g
  )) {
    if (botChannelIds.has(r.id)) botChannelByDay.set(r.day, (botChannelByDay.get(r.day) ?? 0) + r.human);
  }
  const knownChannels = one<{ n: number }>(
    `SELECT COUNT(*) n FROM channels WHERE guild_id = ? AND deleted_day IS NULL AND type NOT IN (${THREAD_TYPES}, 4)`,
    g
  ).n;

  const emojiRows = all<{
    key: string;
    emoji_id: string | null;
    name: string | null;
    animated: number | null;
    quarter_day: string;
    reactions: number;
  }>(
    `SELECT e.emoji_key key, e.emoji_id, COALESCE(ge.name, e.emoji_name) name, ge.animated,
       e.day quarter_day, e.reactions
     FROM emoji_daily e
     LEFT JOIN guild_emoji ge ON ge.guild_id = e.guild_id AND ge.emoji_id = e.emoji_id
     WHERE e.guild_id = ? AND (e.emoji_id IS NULL OR ge.emoji_id IS NOT NULL)`,
    g
  );
  const emojiTotals = (rows: typeof emojiRows) => {
    const m = new Map<string, { emoji_id: string | null; name: string | null; animated: boolean; reactions: number }>();
    for (const r of rows) {
      const cur = m.get(r.key) ?? { emoji_id: r.emoji_id, name: r.name, animated: r.animated === 1, reactions: 0 };
      cur.reactions += r.reactions;
      m.set(r.key, cur);
    }
    return [...m.values()].sort((a, b) => b.reactions - a.reactions);
  };
  const emojiAll = emojiTotals(emojiRows);
  const byQuarter: Record<string, ReturnType<typeof emojiTotals>> = {};
  for (const q of ["Q1", "Q2", "Q3", "Q4"]) {
    const rows = emojiRows.filter((r) => quarterOf(r.quarter_day) === q);
    if (rows.length) byQuarter[q] = emojiTotals(rows).slice(0, 5);
  }

  const snapshots = all<{ day: string; member_count: number | null; premium_count: number | null }>(
    `SELECT day, member_count, premium_count FROM guild_daily WHERE guild_id = ? ORDER BY day`,
    g
  );
  const memberSnaps = snapshots.filter((s) => s.member_count !== null);
  const lastPerMonth = (key: "member_count" | "premium_count") => {
    const m = new Map<string, number>();
    for (const s of snapshots) if (s[key] !== null) m.set(s.day.slice(0, 7), s[key]!);
    return [...m].map(([month, value]) => ({ month, value }));
  };
  const firstSnap = memberSnaps[0];
  const lastSnap = memberSnaps[memberSnaps.length - 1];
  const serverDaily = one<Record<string, number>>(
    `SELECT SUM(threads_created) threads_created, SUM(sched_events_created) events_created,
       SUM(sched_event_interest_adds) event_interest, SUM(boost_msgs) boost_messages
     FROM guild_daily WHERE guild_id = ?`,
    g
  );

  const community = all<Record<string, any>>(
    `SELECT month, mau, human_messages, top1pct_share, top10pct_share, active_days_hist, dau
     FROM guild_monthly WHERE guild_id = ? ORDER BY month`,
    g
  ).map((r) => {
    const dau: number[] = JSON.parse(r.dau);
    const days = dau.filter((x) => x > 0);
    return {
      month: r.month,
      mau: r.mau,
      human_messages: r.human_messages,
      top1pct_share: r.top1pct_share,
      top10pct_share: r.top10pct_share,
      active_days_hist: JSON.parse(r.active_days_hist),
      avg_dau: days.length ? days.reduce((a, b) => a + b, 0) / days.length : null,
      peak_dau: days.length ? Math.max(...days) : null,
    };
  });
  const cohorts = all<Record<string, number | string>>(
    `SELECT * FROM cohort_monthly WHERE guild_id = ? AND partial = 0 ORDER BY join_month`,
    g
  ).map(({ derived_at, guild_id, ...rest }) => rest);
  const cohortSum = (k: string) => cohorts.reduce((a, c) => a + Number(c[k]), 0);
  const joined = cohortSum("joined");

  const modRows = all<{ month: string; action_type: number; n: number }>(
    `SELECT substr(day, 1, 7) month, action_type, SUM(n) n FROM mod_daily
     WHERE guild_id = ? AND action_type IN (${Object.keys(MODERATION_ACTIONS)}) GROUP BY 1, 2 ORDER BY 1`,
    g
  );
  const modTotals: Record<string, number> = Object.fromEntries(
    Object.values(MODERATION_ACTIONS).map((k) => [k, 0])
  );
  for (const r of modRows) modTotals[MODERATION_ACTIONS[r.action_type]] += r.n;

  const leaderboard: { month: string; top: LeaderboardEntry[] }[] = [];
  if (members) {
    const rows = members
      .query(
        `SELECT month, user_id, messages, active_day_mask FROM member_monthly
         WHERE guild_id = ? ORDER BY month, messages DESC, user_id`
      )
      .all(g) as { month: string; user_id: string; messages: number; active_day_mask: number }[];
    for (const r of rows) {
      if (opts.suppressed.has(r.user_id)) continue;
      let entry = leaderboard[leaderboard.length - 1];
      if (entry?.month !== r.month) leaderboard.push((entry = { month: r.month, top: [] }));
      if (entry.top.length >= (opts.leaderboardDepth ?? LEADERBOARD_SIZE)) continue;
      let days = 0;
      for (let x = r.active_day_mask >>> 0; x; x &= x - 1) days++;
      entry.top.push({ rank: entry.top.length + 1, user_id: r.user_id, messages: r.messages, active_days: days });
    }
  }

  const human = n("messages") - n("bot_messages");
  // `chat` leaves out members' messages in bot-command channels; the busiest days rank by it.
  const humanDays = activeDays.map((d) => {
    const messages = d.messages - d.bot_messages;
    return { day: d.day, messages, chat: messages - (botChannelByDay.get(d.day) ?? 0) };
  });
  const topDays = [...humanDays].sort((a, b) => b.chat - a.chat).slice(0, 10);
  return {
    guild_id: g,
    year,
    timezone: "Asia/Seoul",
    period,
    coverage: {
      collected: collectedRanges,
      content: contentRanges,
      members: memberRanges,
    },
    activity: {
      messages: n("messages"),
      human_messages: human,
      bot_messages: n("bot_messages"),
      active_days: activeDays.length,
      avg_daily_messages: ratio(human, activeDays.length),
      avg_weekly_messages: ratio(human * 7, activeDays.length),
      busiest_day: topDays[0] ?? null,
      top_days: topDays,
      daily: humanDays,
      busiest_hour: busiestHour
        ? {
            kst: new Date(busiestHour.hour * 3_600_000 + 9 * 3_600_000).toISOString().slice(0, 13).replace("T", " ") + ":00",
            messages: busiestHour.messages,
          }
        : null,
      hour_of_day_avg: Array.from({ length: 24 }, (_, h) => {
        const m = hourly.find((r) => r.hour === h)?.messages ?? 0;
        return activeDays.length ? m / activeDays.length : 0;
      }),
      // 0 = Sunday, KST.
      weekday_avg: Array.from({ length: 7 }, (_, wd) => ratio(weekdayMsgs.get(wd) ?? 0, weekdayDays.get(wd) ?? 0)),
      monthly,
    },
    channels: {
      top: chatChannels.slice(0, 5).map(({ id, name, type, human }) => ({
        id,
        name,
        voice: VOICE_TYPES.includes(type ?? -1),
        human_messages: human,
      })),
      bot: botChannels.slice(0, 3).map(({ id, name, human, messages }) => ({
        id,
        name,
        human_messages: human,
        bot_messages: messages - human,
      })),
      active: channelRows.filter((c) => c.messages > 0).length,
      total: knownChannels,
    },
    conversation: {
      reply_share: ratio(n("replies") - n("forwards"), n("messages")),
      forwards: n("forwards"),
      poll_votes: n("poll_votes"),
    },
    // Rates over messages seen while the content intent was on; bots included.
    content: {
      coverage: contentRanges,
      avg_length: ratio(n("total_length"), n("msgs_nonempty")),
      link_share: ratio(n("msgs_with_links"), n("msgs_with_content")),
      media_share: ratio(n("msgs_with_attachments"), n("msgs_with_content")),
      attachments: n("attachments"),
      polls_created: n("polls_created"),
    },
    reactions: {
      total: n("reactions"),
      super_reactions: n("super_reactions"),
      unique_emoji: emojiAll.length,
      top_unicode: emojiAll.filter((e) => e.emoji_id === null).slice(0, 5),
      top_custom: emojiAll.filter((e) => e.emoji_id !== null).slice(0, 5),
      top_by_quarter: byQuarter,
      new_custom: emojiAll.filter((e) => e.emoji_id !== null && createdYear(e.emoji_id) === year).slice(0, 3),
    },
    growth: {
      coverage: memberRanges,
      joins: n("joins"),
      leaves: n("leaves"),
      net: n("joins") - n("leaves"),
      busiest_join_month: [...monthly].sort((a, b) => b.joins - a.joins)[0]?.month ?? null,
      members_first: firstSnap ? { day: firstSnap.day, count: firstSnap.member_count } : null,
      members_last: lastSnap ? { day: lastSnap.day, count: lastSnap.member_count } : null,
      members_by_month: lastPerMonth("member_count"),
      boosts_by_month: lastPerMonth("premium_count"),
    },
    server: {
      threads_created: serverDaily?.threads_created ?? 0,
      events_created: serverDaily?.events_created ?? 0,
      event_interest: serverDaily?.event_interest ?? 0,
      boost_messages: serverDaily?.boost_messages ?? 0,
    },
    community,
    newcomers: {
      cohorts,
      joined,
      first_msg_within_1d: ratio(cohortSum("first_msg_lt1h") + cohortSum("first_msg_lt1d"), joined),
      never_posted_30d: ratio(cohortSum("first_msg_never"), joined),
      active_days_7_14: ratio(cohortSum("active_d7_14"), joined),
      left_within_1d: ratio(cohortSum("left_d1"), joined),
      left_within_30d: ratio(cohortSum("left_d30"), joined),
    },
    moderation: {
      totals: modTotals,
      by_month: modRows.map((r) => ({ month: r.month, action: MODERATION_ACTIONS[r.action_type], n: r.n })),
    },
    leaderboard,
  };
}

export type Report = ReturnType<typeof buildReport>;
