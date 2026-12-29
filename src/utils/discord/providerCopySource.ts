import type { Client, Guild } from "discord.js";

export const PROVIDER_SOURCE_ID = /^[1-9]\d{16,19}$/;

export async function fetchManagedProviderSource(
  client: Client,
  id: string,
  user: string,
  matchesQuery?: (guild: Guild) => boolean,
): Promise<Guild | null> {
  if (!PROVIDER_SOURCE_ID.test(id)) return null;
  try {
    const guild = await client.guilds.fetch({ guild: id, force: true, cache: false, withCounts: false });
    if (matchesQuery && !matchesQuery(guild)) return null;
    if (guild.ownerId === user) return guild;
    const member = await guild.members.fetch({ user, force: true, cache: false });
    if (member.guild.ownerId !== guild.ownerId) return null;
    return member.permissions.has("ManageGuild") ? guild : null;
  } catch {
    return null;
  }
}
