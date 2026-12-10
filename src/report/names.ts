import { DiscordAPIError, REST } from "discord.js";
import { Routes, type APIGuildMember, type APIUser } from "discord-api-types/v10";

/** Discord renames an account it has deleted to `deleted_user_<hex>`. */
export const isDeletedAccount = (u: Pick<APIUser, "username" | "global_name">) =>
  u.global_name == null && /^deleted_user_[0-9a-f]+$/.test(u.username);

/**
 * Current display names, looked up when the report is made and never stored:
 * server nickname, then global display name, then username. Null for deleted or unknown accounts.
 */
export async function lookupNames(
  token: string,
  guildId: string,
  userIds: string[]
): Promise<Map<string, string | null>> {
  const rest = new REST({ version: "10" }).setToken(token);
  const names = new Map<string, string | null>();
  for (const id of new Set(userIds)) {
    try {
      const m = (await rest.get(Routes.guildMember(guildId, id))) as APIGuildMember;
      names.set(id, m.nick ?? m.user.global_name ?? m.user.username);
    } catch (e) {
      if (!(e instanceof DiscordAPIError) || e.status !== 404) throw e;
      try {
        const u = (await rest.get(Routes.user(id))) as APIUser;
        names.set(id, isDeletedAccount(u) ? null : (u.global_name ?? u.username));
      } catch (e2) {
        if (!(e2 instanceof DiscordAPIError) || e2.status !== 404) throw e2;
        names.set(id, null);
      }
    }
  }
  return names;
}
