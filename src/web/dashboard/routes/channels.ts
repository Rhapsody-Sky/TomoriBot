import type { Client } from "discord.js";
import type { Hono } from "hono";
import { log } from "@/utils/misc/logger";
import { localizer } from "@/utils/text/localizer";
import {
  type DashboardEnv,
  BASE_PATH,
  dashboardChannelIds,
  jsonError,
  requireGuildContext,
  serializeChannels,
} from "../http";
import type { TomoriDashboardCore } from "../core";
import { DashboardChannelService } from "../channelService";
import { DashboardServiceError } from "../errors";
import { dashboardLocale } from "../locale";

export function registerChannelRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const channelSettings = new DashboardChannelService(core);
  app.get(`${BASE_PATH}/api/guilds/:guildId/channel-settings`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const ids = [...new Set(context.req.queries("channelId") ?? [])];
    const { discordGuild, member } = result;
    const refresh = context.req.query("refresh") === "1";
    try {
      const channels =
        refresh && discordGuild
          ? (await discordGuild.channels.fetch()).filter((channel) => channel !== null)
          : discordGuild?.channels.cache;
      const available = dashboardChannelIds(channels?.values() ?? []);
      if (ids.length > 500 || ids.some((id) => !available.has(id)))
        return jsonError(
          context,
          new DashboardServiceError(
            "invalid_channel_settings",
            422,
            localizer(dashboardLocale(), "general.dashboard.message_invalid_channel_settings"),
          ),
        );
      return context.json({
        ...(await channelSettings.load(result.snapshot, ids)),
        availableChannelIds: [...available],
        visibleChannels: refresh && channels && member ? serializeChannels(channels.values(), member) : undefined,
      });
    } catch (error) {
      await log.error("Dashboard channel settings load failed", error, undefined, { persist: false });
      return jsonError(
        context,
        localizer(dashboardLocale(), "general.dashboard.message_channel_settings_could_not_be_loaded"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/channel-settings`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const available = dashboardChannelIds(client.guilds.cache.get(result.guild.id)?.channels.cache.values() ?? []);
    try {
      return context.json(
        await channelSettings.patch(result.snapshot, await context.req.json().catch(() => null), available),
      );
    } catch (error) {
      if (!(error instanceof DashboardServiceError))
        await log.error("Dashboard channel settings save failed", error, undefined, { persist: false });
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_channel_settings_could_not_be_saved"),
      );
    }
  });
}
