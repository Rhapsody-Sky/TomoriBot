import { LOGIT_BIAS_IMPORT_BYTES } from "../serverModelService";
import { dashboardLocale } from "../locale";
import { PermissionFlagsBits, type Client } from "discord.js";
import type { Hono } from "hono";
import { personaSections } from "@/db/seed/catalog/personas";
import { log } from "@/utils/misc/logger";
import { localizer } from "@/utils/text/localizer";
import { addressingStyleSchema, PERSONA_NAMING_VALUE_MAX_LENGTH } from "@/types/personaNaming";
import type { DashboardStatsTimeframe, TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { PERSONA_ATTG_MAX_LENGTH } from "../personaService";
import { getSettingsCatalog, serializeSettingsValues } from "../settingsCatalog";
import { serializeLogitBias } from "../serverModelService";
import {
  BASE_PATH,
  type DashboardEnv,
  jsonError,
  serializeChannels,
  requireGuildContext,
  serializeProfile,
} from "../http";

const publicPresetDescriptions = new Set(personaSections.flatMap(({ rows }) => rows.map(({ desc }) => desc.trim())));

const DASHBOARD_STATS_TIMEFRAMES = new Set<DashboardStatsTimeframe>([
  "today",
  "week",
  "month",
  "quarter",
  "year",
  "all_time",
  "custom",
]);

export function registerOverviewRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  app.get(`${BASE_PATH}/api/guilds/:guildId/overview`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    context.header("Cache-Control", "private, no-store");
    const { discordGuild: cachedGuild, member } = result;
    const channels = cachedGuild && member ? serializeChannels(cachedGuild.channels.cache.values(), member) : [];
    const visibleChannelIds = new Set(channels.map((channel) => channel.id));
    const allowedChannelIds = await core.loadAllowedChannelIds(result.snapshot.serverId);
    const mainPersona = result.snapshot.rawPersonas[0];
    const canManageGuildPersonas = result.actor.canManage && !result.guild.isDirectMessage;

    return context.json({
      guild: result.guild,
      setupComplete: true,
      canManage: result.actor.canManage,
      canReplacePersona: result.actor.canManage && Boolean(member?.permissions.has(PermissionFlagsBits.Administrator)),
      profile: serializeProfile(result.actor),
      personas: result.actor.canManage
        ? result.snapshot.personas
        : result.snapshot.personas.map(
            ({
              personaId,
              lineageId,
              nickname,
              isAlter,
              avatarUrl,
              triggerWords,
              attributes,
              isPointer,
              personaPrompt,
            }) => ({
              personaId,
              lineageId,
              nickname,
              isAlter,
              avatarUrl,
              triggerWords,
              presetDescription:
                isPointer && personaPrompt && publicPresetDescriptions.has(personaPrompt) ? personaPrompt : undefined,
              attributes: attributes.filter((attribute) => attribute.isPublic).slice(0, 1),
            }),
          ),
      personaGuildSettings: canManageGuildPersonas
        ? {
            attgMaxLength: PERSONA_ATTG_MAX_LENGTH,
            values: Object.fromEntries(
              result.snapshot.rawPersonas.map((persona) => [
                persona.persona_id,
                {
                  hasCharacterReference: Boolean(persona.char_ref_url),
                  attg: {
                    nai_attg_author: persona.nai_attg_author ?? "",
                    nai_attg_title: persona.nai_attg_title ?? "",
                    nai_attg_tags: persona.nai_attg_tags ?? "",
                    nai_attg_genre: persona.nai_attg_genre ?? "",
                    nai_attg_stars: persona.nai_attg_stars ?? null,
                  },
                },
              ]),
            ),
          }
        : null,
      personaNamingHabits: result.actor.canManage
        ? {
            values: Object.fromEntries(
              result.snapshot.rawPersonas.map((persona) => [persona.persona_id, persona.naming_config]),
            ),
            styles: ["neutral", ...addressingStyleSchema.options.filter((style) => style !== "neutral")].map(
              (value) => ({ value, label: localizer(dashboardLocale(), `commands.config.panel.style_${value}`) }),
            ),
            maxLength: PERSONA_NAMING_VALUE_MAX_LENGTH,
          }
        : null,
      personaNaming: {
        values: await core.loadPersonaNaming(result.actor.user.user_id, result.snapshot),
        maxLength: PERSONA_NAMING_VALUE_MAX_LENGTH,
        copy: {
          tab: localizer(dashboardLocale(), "general.dashboard.naming_tab"),
          title: localizer(dashboardLocale(), "general.dashboard.naming_title"),
          description: localizer(dashboardLocale(), "general.dashboard.naming_description"),
          nickname: localizer(dashboardLocale(), "general.dashboard.naming_nickname"),
          prefix: localizer(dashboardLocale(), "general.dashboard.naming_prefix"),
          suffix: localizer(dashboardLocale(), "general.dashboard.naming_suffix"),
          inherit: localizer(dashboardLocale(), "general.dashboard.naming_inherit"),
          custom: localizer(dashboardLocale(), "general.dashboard.naming_custom"),
          none: localizer(dashboardLocale(), "general.dashboard.naming_none"),
          hint: localizer(dashboardLocale(), "general.dashboard.naming_hint"),
          value: localizer(dashboardLocale(), "general.dashboard.naming_value"),
          save: localizer(dashboardLocale(), "general.dashboard.save"),
          reset: localizer(dashboardLocale(), "general.dashboard.reset_defaults"),
          saved: localizer(dashboardLocale(), "general.dashboard.naming_saved"),
          resetTitle: localizer(dashboardLocale(), "general.dashboard.naming_reset"),
          resetDetail: localizer(dashboardLocale(), "general.dashboard.naming_reset_detail"),
        },
      },
      channels,
      allowedChannelIds: allowedChannelIds.filter((id) => visibleChannelIds.has(id)),
      channelWhitelistActive: allowedChannelIds.length > 0,
      memoryPolicy: {
        personalMemoryUseEnabled: result.snapshot.config.personal_memories_enabled !== false,
        serverMemoryTeachingEnabled: result.snapshot.config.server_memteaching_enabled !== false,
        selfTeachingEnabled: result.snapshot.config.self_teaching_enabled !== false,
      },
      modelSummary: {
        text: mainPersona?.llm ? { provider: mainPersona.llm.llm_provider, name: mainPersona.llm.llm_codename } : null,
        vision: mainPersona?.vision_llm
          ? { provider: mainPersona.vision_llm.llm_provider, name: mainPersona.vision_llm.llm_codename }
          : null,
        fallbacks:
          mainPersona?.fallback_chain?.map((entry) =>
            entry.kind === "llm"
              ? { type: "model", label: `${entry.model.llm_provider}/${entry.model.llm_codename}` }
              : { type: "endpoint", label: entry.endpoint.label },
          ) ?? [],
      },
      settings: result.actor.canManage
        ? {
            catalog: getSettingsCatalog(),
            logitBias: {
              entries: serializeLogitBias(result.snapshot.config.llm_logit_biases ?? []),
              maxImportBytes: LOGIT_BIAS_IMPORT_BYTES,
            },
            stmCategories: {
              values: await core.loadStmCategories(result.snapshot.serverId),
              copy: {
                title: localizer(dashboardLocale(), "general.dashboard.stm_categories_title"),
                description: localizer(dashboardLocale(), "general.dashboard.stm_categories_description"),
                label: localizer(dashboardLocale(), "general.dashboard.stm_category_label"),
                categoryDescription: localizer(dashboardLocale(), "general.dashboard.stm_category_description"),
                hint: localizer(dashboardLocale(), "general.dashboard.stm_categories_hint"),
                warning: localizer(dashboardLocale(), "general.dashboard.stm_categories_warning"),
                confirm: localizer(dashboardLocale(), "general.dashboard.stm_categories_confirm"),
                save: localizer(dashboardLocale(), "general.dashboard.save"),
                reset: localizer(dashboardLocale(), "general.dashboard.reset_defaults"),
                saved: localizer(dashboardLocale(), "general.dashboard.stm_categories_saved"),
                resetTitle: localizer(dashboardLocale(), "general.dashboard.stm_categories_reset"),
                resetDetail: localizer(dashboardLocale(), "general.dashboard.stm_categories_reset_detail"),
              },
            },
            values: serializeSettingsValues({
              ...result.snapshot.config,
              ...(await core.loadStmSettings(result.snapshot.serverId)),
            }),
          }
        : null,
    });
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/stats`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const requested = context.req.query("timeframe") ?? "all_time";
    if (!DASHBOARD_STATS_TIMEFRAMES.has(requested as DashboardStatsTimeframe)) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_timeframe",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_choose_a_valid_statistics_timeframe"),
        ),
      );
    }
    let range: { from: string; through: string } | undefined;
    if (requested === "custom") {
      const from = context.req.query("from") ?? "";
      const through = context.req.query("through") ?? "";
      const validDay = (day: string) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith("0000-")) return false;
        const parsed = new Date(`${day}T00:00:00.000Z`);
        return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
      };
      if (!validDay(from) || !validDay(through) || from > through || through > new Date().toISOString().slice(0, 10)) {
        return jsonError(
          context,
          new DashboardServiceError(
            "invalid_stats_range",
            400,
            localizer(dashboardLocale(), "general.dashboard.message_choose_a_valid_statistics_range"),
          ),
        );
      }
      range = { from, through };
    }
    try {
      return context.json({
        stats: await core.loadServerStats(result.snapshot, requested as DashboardStatsTimeframe, range),
      });
    } catch (error) {
      await log.error("Dashboard failed to load server statistics", error);
      return jsonError(
        context,
        localizer(dashboardLocale(), "general.dashboard.message_server_statistics_could_not_be_loaded"),
      );
    }
  });
}
