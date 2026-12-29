import { dashboardLocale } from "../locale";
import { ChannelType, DiscordAPIError, RESTJSONErrorCodes, type Client } from "discord.js";
import type { Context } from "hono";
import type { Hono } from "hono";
import { localizer } from "@/utils/text/localizer";
import { fetchDashboardGuildMember } from "../auth";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { listModerationSettings, updateModerationSettings } from "../moderationService";
import { listPersonalSpotlights, removePersonalSpotlight, savePersonalSpotlight } from "../spotlightService";
import {
  BASE_PATH,
  type DashboardEnv,
  jsonError,
  canViewDashboardChannel,
  serializeChannels,
  requireGuildContext,
} from "../http";

export function registerModerationRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const requireSpotlightContext = async (context: Context<DashboardEnv>) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const { discordGuild: guild, member } = result;
    const unavailable = () =>
      jsonError(
        context,
        new DashboardServiceError(
          "spotlight_guild_unavailable",
          403,
          localizer(dashboardLocale(), "general.dashboard.spotlight_guild_unavailable"),
        ),
      );
    return guild && member ? { ...result, guild, member } : unavailable();
  };

  const spotlightChannels = ({
    guild,
    member,
  }: Exclude<Awaited<ReturnType<typeof requireSpotlightContext>>, Response>) =>
    guild.channels.cache.filter(
      (channel) => channel.type === ChannelType.GuildText && canViewDashboardChannel(channel, member),
    );

  const requireModerationContext = async (context: Context<DashboardEnv>) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const guild = result.discordGuild;
    if (!guild) {
      return jsonError(
        context,
        new DashboardServiceError(
          "moderation_admin_required",
          403,
          localizer(dashboardLocale(), "general.dashboard.moderation_admin_required"),
        ),
      );
    }
    return { guild, serverId: result.snapshot.serverId };
  };

  app.get(`${BASE_PATH}/api/guilds/:guildId/personal-spotlights`, async (context) => {
    const result = await requireSpotlightContext(context);
    if (result instanceof Response) return result;
    const channels = serializeChannels(spotlightChannels(result).values(), result.member);
    const spotlights = await listPersonalSpotlights(result.actor, result.snapshot);
    return context.json({ channels, spotlights });
  });

  app.put(`${BASE_PATH}/api/guilds/:guildId/personal-spotlights`, async (context) => {
    const result = await requireSpotlightContext(context);
    if (result instanceof Response) return result;
    const spotlight = await savePersonalSpotlight(
      result.actor,
      result.snapshot,
      new Set(spotlightChannels(result).keys()),
      await context.req.json().catch(() => null),
    );
    return context.json({ spotlight });
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/personal-spotlights/:channelId`, async (context) => {
    const result = await requireSpotlightContext(context);
    if (result instanceof Response) return result;
    await removePersonalSpotlight(result.actor, result.snapshot, context.req.param("channelId"));
    return context.json({ deleted: true });
  });

  const moderationPath = `${BASE_PATH}/api/guilds/:guildId/moderation`;
  app.get(moderationPath, async (context) => {
    const access = await requireModerationContext(context);
    if (access instanceof Response) return access;
    return context.json(await listModerationSettings(access.guild, access.serverId));
  });

  app.get(`${moderationPath}/members`, async (context) => {
    const access = await requireModerationContext(context);
    if (access instanceof Response) return access;
    const query = context.req.query("q")?.trim() ?? "";
    if (query.length < 2 || query.length > 100) {
      throw new DashboardServiceError(
        "moderation_invalid",
        422,
        localizer(dashboardLocale(), "general.dashboard.moderation_invalid"),
      );
    }
    const exact = /^\d{17,20}$/.test(query);
    const members = exact
      ? [await fetchDashboardGuildMember(access.guild, query)]
      : [...(await access.guild.members.search({ query, limit: 15 })).values()];
    return context.json({
      members: members.flatMap((member) =>
        member && !member.user.bot ? [{ id: member.id, name: member.displayName, username: member.user.username }] : [],
      ),
    });
  });

  app.patch(moderationPath, async (context) => {
    const access = await requireModerationContext(context);
    if (access instanceof Response) return access;
    const { guild, serverId } = access;
    return context.json(
      await updateModerationSettings(guild.id, serverId, await context.req.json().catch(() => null), {
        hasRole: async (id) => {
          try {
            return (await guild.roles.fetch(id, { force: true }))?.guild.id === guild.id;
          } catch (error) {
            if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownRole) return false;
            throw error;
          }
        },
        findMember: async (id) => (await fetchDashboardGuildMember(guild, id))?.user ?? null,
      }),
    );
  });
}
