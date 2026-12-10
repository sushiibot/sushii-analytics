import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Aggregator } from "../aggregate/aggregator";
import { derive } from "../derive";
import { flush } from "../store/flush";
import { Store } from "../store/store";
import { buildReport, toRanges } from "./build";

const G = "100";
const OTHER = "200";
// 2026-03-10 12:00 KST
const T0 = Date.UTC(2026, 2, 10, 3);
const HOUR = 3_600_000;
// A snowflake minted at T0.
const NEW_EMOJI = String((BigInt(T0) - 1420070400000n) << 22n);

let dir: string;
let store: Store;
let seq = 0;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "report-test-"));
  store = new Store(dir);
});
afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function msg(over: Record<string, unknown> = {}) {
  return {
    id: String(++seq),
    guild_id: G,
    channel_id: "general",
    type: 0,
    author: { id: "u1" },
    content: "hi",
    attachments: [],
    ...over,
  };
}

function seed(fn: (agg: Aggregator) => void) {
  const agg = new Aggregator();
  agg.apply(
    "GUILD_CREATE",
    {
      id: G,
      member_count: 50,
      roles: [{ id: G, permissions: String(1 << 10) }],
      channels: [
        { id: "general", type: 0, name: "general" },
        { id: "fanart", type: 0, name: "fanart" },
        { id: "intros", type: 0, name: "intros" },
        { id: "cmds", type: 0, name: "🤖・bot-commands" },
        { id: "mods", type: 0, name: "mods", permission_overwrites: [{ id: G, type: 0, deny: String(1 << 10) }] },
      ],
      threads: [{ id: "thread1", type: 11, parent_id: "fanart", name: "secret thread title" }],
      emojis: [{ id: "e1", name: "own_emoji" }, { id: NEW_EMOJI, name: "new_emoji" }],
    },
    T0
  );
  fn(agg);
  expect(flush(agg.take(), store).errors).toEqual([]);
}

function report(suppressed = new Set<string>(), leaderboardDepth?: number) {
  const guild = store.get(2026, "guild");
  const members = store.get(2026, "members");
  derive(guild, members, T0 + 400 * 24 * HOUR, 1);
  return buildReport(guild, members, { guildId: G, year: 2026, suppressed, leaderboardDepth });
}

test("toRanges bridges short quiet stretches only", () => {
  expect(toRanges(["2026-01-01", "2026-01-02", "2026-01-05", "2026-01-10"])).toEqual([
    { from: "2026-01-01", to: "2026-01-05" },
    { from: "2026-01-10", to: "2026-01-10" },
  ]);
});

test("channels roll threads into parents and hide private channels", () => {
  seed((agg) => {
    for (let i = 0; i < 3; i++) agg.apply("MESSAGE_CREATE", msg(), T0);
    for (let i = 0; i < 2; i++) agg.apply("MESSAGE_CREATE", msg({ channel_id: "thread1" }), T0);
    agg.apply("MESSAGE_CREATE", msg({ channel_id: "fanart", author: { id: "b", bot: true } }), T0);
    for (let i = 0; i < 9; i++) agg.apply("MESSAGE_CREATE", msg({ channel_id: "mods" }), T0);
  });
  const r = report();
  expect(r.channels.top).toEqual([
    { id: "general", name: "general", voice: false, human_messages: 3 },
    { id: "fanart", name: "fanart", voice: false, human_messages: 2 },
  ]);
  expect(JSON.stringify(r)).not.toContain("secret thread title");
  expect(JSON.stringify(r.channels)).not.toContain("mods");
  expect(r.activity.messages).toBe(15);
  expect(r.activity.bot_messages).toBe(1);
  expect(r.activity.daily).toEqual([{ day: "2026-03-10", messages: 14, chat: 14 }]);
  expect(r.activity.avg_daily_messages).toBe(14);
});

test("bot-command channels rank apart; a bot-heavy chat channel stays in the top list", () => {
  seed((agg) => {
    for (let i = 0; i < 4; i++) agg.apply("MESSAGE_CREATE", msg({ channel_id: "cmds" }), T0);
    for (let i = 0; i < 6; i++) agg.apply("MESSAGE_CREATE", msg({ channel_id: "cmds", author: { id: "b", bot: true } }), T0);
    agg.apply("MESSAGE_CREATE", msg({ channel_id: "intros" }), T0);
    agg.apply("MESSAGE_CREATE", msg({ channel_id: "intros", author: { id: "b", bot: true } }), T0);
  });
  const r = report();
  expect(r.channels.top).toEqual([{ id: "intros", name: "intros", voice: false, human_messages: 1 }]);
  expect(r.channels.bot).toEqual([{ id: "cmds", name: "🤖・bot-commands", human_messages: 4, bot_messages: 6 }]);
  expect(r.activity.daily).toEqual([{ day: "2026-03-10", messages: 5, chat: 1 }]);
});

test("reactions keep Unicode and own emoji, drop other servers' emoji", () => {
  seed((agg) => {
    const react = (emoji: object) =>
      agg.apply("MESSAGE_REACTION_ADD", { guild_id: G, emoji, member: { user: { id: "u1" } } }, T0);
    react({ id: null, name: "😭" });
    react({ id: null, name: "😭" });
    react({ id: "e1", name: "own_emoji" });
    react({ id: "x9", name: "foreign" });
    react({ id: "e1", name: "own_emoji" });
    react({ id: NEW_EMOJI, name: "new_emoji" });
  });
  const r = report();
  expect(r.reactions.total).toBe(6);
  expect(r.reactions.unique_emoji).toBe(3);
  expect(r.reactions.top_unicode[0]).toMatchObject({ name: "😭", reactions: 2 });
  expect(r.reactions.top_custom.map((e) => e.name)).toEqual(["own_emoji", "new_emoji"]);
  expect(r.reactions.top_by_quarter.Q1?.length).toBe(3);
  expect(r.reactions.new_custom.map((e) => e.name)).toEqual(["new_emoji"]);
});

test("leaderboard is top 5 per month without suppressed users", () => {
  seed((agg) => {
    for (let u = 1; u <= 7; u++) {
      for (let i = 0; i < u; i++) agg.apply("MESSAGE_CREATE", msg({ author: { id: `u${u}` } }), T0 + i * 24 * HOUR);
    }
    agg.apply("MESSAGE_CREATE", msg({ author: { id: "bot", bot: true } }), T0);
  });
  const r = report(new Set(["u7"]));
  expect(r.leaderboard).toHaveLength(1);
  expect(r.leaderboard[0].top.map((e) => e.user_id)).toEqual(["u6", "u5", "u4", "u3", "u2"]);
  expect(r.leaderboard[0].top[0]).toEqual({ rank: 1, user_id: "u6", messages: 6, active_days: 6 });
  expect(report(new Set(["u7"]), 6).leaderboard[0].top.map((e) => e.user_id)).toEqual(["u6", "u5", "u4", "u3", "u2", "u1"]);
});

test("moderation keeps only moderation action types", () => {
  seed((agg) => {
    for (const action_type of [22, 22, 20, 25, 25, 25, 143, 72]) {
      agg.apply("GUILD_AUDIT_LOG_ENTRY_CREATE", { guild_id: G, action_type }, T0);
    }
  });
  const t = report().moderation.totals;
  expect(t).toMatchObject({ ban: 2, kick: 1, automod_block: 1, message_delete: 1 });
  expect(Object.values(t).reduce((a, b) => a + b, 0)).toBe(5);
});

test("content rates use only messages seen with content, and data stays per server", () => {
  seed((agg) => {
    agg.apply("MESSAGE_CREATE", msg({ content: "look https://x.y" }), T0);
    agg.apply("MESSAGE_CREATE", msg({ content: "hello", attachments: [{}] }), T0);
    agg.apply("MESSAGE_CREATE", msg({ guild_id: OTHER, content: "elsewhere" }), T0);
  });
  // A day collected without the content intent.
  const noContent = new Aggregator({ messageContent: false });
  noContent.apply("MESSAGE_CREATE", msg(), T0 + 40 * 24 * HOUR);
  expect(flush(noContent.take(), store).errors).toEqual([]);

  const r = report();
  expect(r.activity.messages).toBe(3);
  expect(r.content.link_share).toBe(0.5);
  expect(r.content.media_share).toBe(0.5);
  expect(r.content.coverage).toEqual([{ from: "2026-03-10", to: "2026-03-10" }]);
  expect(r.period).toEqual({ from: "2026-03-10", to: "2026-04-19" });
});
