import { dashboardLocale } from "../locale";
import { PermissionFlagsBits, type Client } from "discord.js";
import { bodyLimit } from "hono/body-limit";
import type { Hono } from "hono";
import { localizer } from "@/utils/text/localizer";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { DashboardPersonaService, PERSONA_IMPORT_MAX_BYTES } from "../personaService";
import {
  BASE_PATH,
  type DashboardEnv,
  jsonError,
  parsePositiveInt,
  requireGuildContext,
  requirePersonaManager,
} from "../http";

export function registerPersonaImportRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const personas = new DashboardPersonaService(core, client);
  app.post(`${BASE_PATH}/api/guilds/:guildId/personas`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const guild = client.guilds.cache.get(result.guild.id);
    if (!guild)
      return jsonError(
        context,
        new DashboardServiceError(
          "guild_unavailable",
          503,
          localizer(dashboardLocale(), "general.dashboard.message_server_unavailable"),
        ),
      );
    try {
      const created = await personas.create(
        result.snapshot,
        guild,
        result.actor.discordId,
        await context.req.json().catch(() => null),
      );
      const snapshot = await core.loadGuildSnapshot(result.guild.id);
      return context.json(
        {
          persona: snapshot?.personas.find((persona) => persona.personaId === created.personaId) ?? null,
        },
        201,
      );
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_persona_creation_failed"),
      );
    }
  });

  const mainReplacementPath = `${BASE_PATH}/api/guilds/:guildId/personas/main/replacement`;
  app.get(mainReplacementPath, async (context) => {
    const result = await requirePersonaManager(context, client, core, true);
    if (result instanceof Response) return result;
    context.header("Cache-Control", "private, no-store");
    return context.json({ presets: await personas.listOfficialPresets(result.actor.user.language_pref) });
  });
  app.on(
    ["POST", "PUT"],
    mainReplacementPath,
    bodyLimit({ maxSize: PERSONA_IMPORT_MAX_BYTES + 65536 }),
    async (context) => {
      const result = await requirePersonaManager(context, client, core, true);
      if (result instanceof Response) return result;
      const { revision, ...selection } = await context.req.parseBody();
      const locale = result.actor.user.language_pref;
      context.header("Cache-Control", "private, no-store");
      if (context.req.method === "POST") {
        return context.json(await personas.previewMainReplacement(result.snapshot, locale, selection));
      }
      return context.json(
        await personas.replaceMainPersona(
          result.guild.id,
          Boolean(result.guild.isDirectMessage),
          result.actor.discordId,
          locale,
          selection,
          revision,
        ),
      );
    },
  );

  app.on(
    ["POST", "PUT"],
    `${BASE_PATH}/api/guilds/:guildId/personas/:personaId/replacement`,
    bodyLimit({ maxSize: PERSONA_IMPORT_MAX_BYTES + 65536 }),
    async (context) => {
      const result = await requirePersonaManager(context, client, core, false, PermissionFlagsBits.Administrator);
      if (result instanceof Response) return result;
      const personaId = parsePositiveInt(context.req.param("personaId"));
      if (!personaId)
        throw new DashboardServiceError(
          "invalid_persona",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_persona"),
        );
      const { revision, ...selection } = await context.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      const locale = result.actor.user.language_pref;
      context.header("Cache-Control", "private, no-store");
      if (context.req.method === "POST") {
        return context.json(await personas.previewCharacterReplacement(result.snapshot, personaId, locale, selection));
      }
      return context.json(
        await personas.replaceCharacter(
          result.guild.id,
          personaId,
          result.actor.discordId,
          locale,
          selection,
          revision,
        ),
      );
    },
  );

  const personaPresetsPath = `${BASE_PATH}/api/guilds/:guildId/personas/presets`;
  app.get(personaPresetsPath, async (context) => {
    const result = await requirePersonaManager(context, client, core, false);
    if (result instanceof Response) return result;
    context.header("Cache-Control", "private, no-store");
    return context.json({ presets: await personas.listOfficialPresets(result.actor.user.language_pref) });
  });
  app.post(personaPresetsPath, bodyLimit({ maxSize: 1024 }), async (context) => {
    const result = await requirePersonaManager(context, client, core, false);
    if (result instanceof Response) return result;
    const added = await personas.addOfficialPreset(
      result.snapshot,
      result.actor.discordId,
      result.actor.user.language_pref,
      await context.req.json().catch(() => null),
    );
    return context.json(added, 201);
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/personas/import`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const guild = client.guilds.cache.get(result.guild.id);
    if (!guild)
      return jsonError(
        context,
        new DashboardServiceError(
          "guild_unavailable",
          503,
          localizer(dashboardLocale(), "general.dashboard.message_server_unavailable"),
        ),
      );
    try {
      const body = await context.req.parseBody();
      const file = body.file;
      if (!(file instanceof File)) {
        return jsonError(
          context,
          new DashboardServiceError(
            "persona_file_required",
            422,
            localizer(dashboardLocale(), "general.dashboard.message_choose_a_persona_file"),
          ),
        );
      }
      const identityMode = body.identityMode === "preserve" ? "preserve" : "fork";
      const imported = await personas.import(result.snapshot, guild, result.actor.discordId, file, identityMode);
      const snapshot = await core.loadGuildSnapshot(result.guild.id);
      return context.json(
        {
          persona: snapshot?.personas.find((persona) => persona.personaId === imported.personaId) ?? null,
        },
        201,
      );
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_persona_import_failed"),
      );
    }
  });
}
