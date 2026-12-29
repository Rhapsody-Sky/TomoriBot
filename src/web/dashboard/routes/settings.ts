import { dashboardLocale } from "../locale";
import { ChannelType, type Client } from "discord.js";
import type { Context } from "hono";
import type { Hono } from "hono";
import { localizer } from "@/utils/text/localizer";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { isSettingsSectionId, serializeSettingsValues } from "../settingsCatalog";
import { DashboardSettingsService } from "../settingsService";
import {
  loadRandomTriggers,
  loadSystemPromptChoices,
  loadToolTriggers,
  MAX_TOOL_TRIGGERS_PER_TARGET,
  removeRandomTrigger,
  saveRandomTrigger,
  updateToolTriggers,
} from "../serverBehaviorService";
import {
  loadNaturalNudgeCopy,
  loadNaturalNudgeSettings,
  loadNaturalNudgeStudio,
  loadPersonaNudges,
  parseNudgeCategory,
  updateNaturalNudgeSettings,
  updateNaturalNudgeStudio,
  updatePersonaNudges,
} from "../naturalNudgeService";
import {
  BASE_PATH,
  type DashboardEnv,
  jsonError,
  parsePositiveInt,
  serializeChannels,
  requireGuildContext,
  requirePersonaManager,
  requireManagedPersona,
} from "../http";

const personaPath = `${BASE_PATH}/api/guilds/:guildId/personas/:personaId`;

export function registerSettingsRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const settings = new DashboardSettingsService(core);
  const requireServerBehaviorContext = async (context: Context<DashboardEnv>, channelBound = false) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    if (result.guild.isDirectMessage && !channelBound) return { ...result, channels: [] };
    const { discordGuild: guild, member } = result;
    if (!guild || !member)
      throw new DashboardServiceError(
        "admin_required",
        403,
        localizer(dashboardLocale(), "general.dashboard.behavior_admin_required"),
      );
    const channels = channelBound
      ? serializeChannels(
          [...guild.channels.cache.values()].filter((channel) => channel.type === ChannelType.GuildText),
          member,
        )
      : [];
    return { ...result, channels };
  };

  app.get(`${BASE_PATH}/api/guilds/:guildId/settings/response-drafting`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    return context.json(await core.loadDraftingSelections(result.snapshot));
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/settings/response-drafting`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    await settings.setDraftingSelection(result.snapshot, await context.req.json().catch(() => null));
    return context.json({ saved: true });
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/settings/system-prompt-presets`, async (context) => {
    const result = await requireServerBehaviorContext(context);
    if (result instanceof Response) return result;
    return context.json(await loadSystemPromptChoices(result.snapshot));
  });

  app.on(["GET", "PATCH"], `${BASE_PATH}/api/guilds/:guildId/settings/tool-triggers`, async (context) => {
    const result = await requireServerBehaviorContext(context);
    if (result instanceof Response) return result;
    const targets =
      context.req.method === "GET"
        ? loadToolTriggers(result.snapshot)
        : await updateToolTriggers(result.snapshot, await context.req.json().catch(() => null));
    return context.json({ targets, maxPerTarget: MAX_TOOL_TRIGGERS_PER_TARGET });
  });

  const naturalNudgesPath = `${BASE_PATH}/api/guilds/:guildId/natural-nudges`;
  app.on(["GET", "PATCH"], `${personaPath}/nudges`, async (context) => {
    const result = await requireManagedPersona(context, client, core);
    if (result instanceof Response) return result;
    const { snapshot, personaId } = result;
    if (context.req.method === "PATCH")
      return context.json(await updatePersonaNudges(snapshot, personaId, await context.req.json().catch(() => null)));
    return context.json(await loadPersonaNudges(snapshot, personaId));
  });

  app.on(["GET", "PATCH"], naturalNudgesPath, async (context) => {
    const result = await requireServerBehaviorContext(context, true);
    if (result instanceof Response) return result;
    context.header("Cache-Control", "private, no-store");
    const ids = new Set(result.channels.map(({ id }) => id));
    if (context.req.method === "PATCH") {
      await updateNaturalNudgeSettings(result.snapshot, ids, await context.req.json().catch(() => null));
      return context.json(await loadNaturalNudgeSettings(result.snapshot, ids));
    }
    const guild = client.guilds.cache.get(result.guild.id);
    const channelChoices = result.channels.map((channel) => {
      const source = guild?.channels.cache.get(channel.id);
      return { ...channel, topic: source?.type === ChannelType.GuildText ? source.topic : null };
    });
    return context.json({
      ...(await loadNaturalNudgeSettings(result.snapshot, ids)),
      copy: loadNaturalNudgeCopy(),
      channelChoices,
    });
  });

  app.on(["GET", "PATCH"], `${naturalNudgesPath}/studio`, async (context) => {
    const result = await requirePersonaManager(context, client, core, false);
    if (result instanceof Response) return result;
    context.header("Cache-Control", "private, no-store");
    if (context.req.method === "PATCH")
      return context.json(await updateNaturalNudgeStudio(result.snapshot, await context.req.json().catch(() => null)));
    return context.json(
      await loadNaturalNudgeStudio(result.snapshot, parseNudgeCategory(context.req.query("category"))),
    );
  });

  const randomTriggerPath = `${BASE_PATH}/api/guilds/:guildId/settings/random-triggers`;
  app.on(["GET", "POST"], randomTriggerPath, async (context) => {
    const result = await requireServerBehaviorContext(context, true);
    if (result instanceof Response) return result;
    const ids = new Set(result.channels.map(({ id }) => id));
    if (context.req.method === "GET")
      return context.json({ channels: result.channels, triggers: await loadRandomTriggers(result.snapshot, ids) });
    const allowed = await core.loadAllowedChannelIds(result.snapshot.serverId);
    const candidates = allowed.length ? new Set(allowed.filter((id) => ids.has(id))) : ids;
    await saveRandomTrigger(result.snapshot, candidates, await context.req.json().catch(() => null));
    return context.json({ saved: true }, 201);
  });

  app.on(["PATCH", "DELETE"], `${randomTriggerPath}/:triggerId`, async (context) => {
    const result = await requireServerBehaviorContext(context, true);
    if (result instanceof Response) return result;
    const triggerId = parsePositiveInt(context.req.param("triggerId"));
    if (triggerId === null)
      throw new DashboardServiceError(
        "random_schedule_missing",
        404,
        localizer(dashboardLocale(), "general.dashboard.random_schedule_missing"),
      );
    const ids = new Set(result.channels.map(({ id }) => id));
    if (context.req.method === "DELETE") await removeRandomTrigger(result.snapshot, ids, triggerId);
    else await saveRandomTrigger(result.snapshot, ids, await context.req.json().catch(() => null), triggerId);
    return context.json({ saved: true });
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/settings/:sectionId`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const sectionId = context.req.param("sectionId");
    if (!isSettingsSectionId(sectionId)) {
      return jsonError(
        context,
        new DashboardServiceError(
          "settings_section_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_settings_section_not_found"),
        ),
      );
    }
    const cachedGuild = client.guilds.cache.get(result.guild.id);
    const validChannelIds = new Set(cachedGuild?.channels.cache.keys() ?? []);
    try {
      const updated = await settings.updateSettings(
        result.snapshot,
        sectionId,
        await context.req.json().catch(() => null),
        validChannelIds,
      );
      return context.json({
        sectionId,
        values: serializeSettingsValues(updated as unknown as Record<string, unknown>)[sectionId],
      });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_settings_update_failed"),
      );
    }
  });
}
