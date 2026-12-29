import { dashboardLocale } from "../locale";
import type { Client } from "discord.js";
import type { Hono } from "hono";
import { log } from "@/utils/misc/logger";
import { localizer } from "@/utils/text/localizer";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { DashboardProviderService } from "../providerService";
import { DashboardPersonaChatService } from "../personaChatService";
import { DashboardPersonaService } from "../personaService";
import { DashboardSettingsService, personaSettingsSectionSchema } from "../settingsService";
import {
  BASE_PATH,
  type DashboardEnv,
  jsonError,
  parsePositiveInt,
  parseNonNegativeInt,
  requireGuildContext,
} from "../http";

export function registerPersonaRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const providers = new DashboardProviderService(core);
  const personas = new DashboardPersonaService(core, client);
  const personaChat = new DashboardPersonaChatService(client);
  const settings = new DashboardSettingsService(core);
  app.get(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/text-model`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId)
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_persona",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_persona"),
        ),
      );
    try {
      return context.json(await providers.loadPersonaTextModel(result.snapshot, personaId));
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_persona_model_load_failed"),
      );
    }
  });

  app.put(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/text-model`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId)
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_persona",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_persona"),
        ),
      );
    try {
      await providers.setPersonaTextModel(result.snapshot, personaId, await context.req.json().catch(() => null));
      return context.json({ saved: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_persona_model_update_failed"),
      );
    }
  });

  app.put(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/attributes`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId)
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_persona",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_persona"),
        ),
      );
    try {
      await personas.replaceAttributes(result.snapshot, personaId, await context.req.json().catch(() => null));
      const snapshot = await core.loadGuildSnapshot(result.guild.id);
      return context.json({ persona: snapshot?.personas.find((persona) => persona.personaId === personaId) ?? null });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_attribute_update_failed"),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/dialogues`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId)
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_persona",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_persona"),
        ),
      );
    try {
      await personas.addDialogue(result.snapshot, personaId, await context.req.json().catch(() => null));
      const snapshot = await core.loadGuildSnapshot(result.guild.id);
      return context.json(
        { persona: snapshot?.personas.find((persona) => persona.personaId === personaId) ?? null },
        201,
      );
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_sample_dialogue_creation_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/dialogues/:index`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    const index = parseNonNegativeInt(context.req.param("index"));
    if (!personaId || index === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_dialogue",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_sample_dialogue"),
        ),
      );
    }
    try {
      await personas.updateDialogue(result.snapshot, personaId, index, await context.req.json().catch(() => null));
      const snapshot = await core.loadGuildSnapshot(result.guild.id);
      return context.json({ persona: snapshot?.personas.find((persona) => persona.personaId === personaId) ?? null });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_sample_dialogue_update_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/dialogues/:index`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    const index = parseNonNegativeInt(context.req.param("index"));
    if (!personaId || index === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_dialogue",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_sample_dialogue"),
        ),
      );
    }
    try {
      await personas.removeDialogue(result.snapshot, personaId, index);
      return context.json({ deleted: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_sample_dialogue_removal_failed"),
      );
    }
  });

  app.put(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/avatar`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    const guild = client.guilds.cache.get(result.guild.id);
    if (!personaId || !guild) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_persona",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_persona"),
        ),
      );
    }
    try {
      const body = await context.req.parseBody();
      const file = body.file;
      if (!(file instanceof File)) {
        return jsonError(
          context,
          new DashboardServiceError(
            "avatar_required",
            422,
            localizer(dashboardLocale(), "general.dashboard.message_choose_an_avatar_image"),
          ),
        );
      }
      await personas.setAvatar(result.snapshot, guild, personaId, file);
      return context.json({ updated: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_avatar_update_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/avatar`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    const guild = client.guilds.cache.get(result.guild.id);
    if (!personaId || !guild) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_persona",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_persona"),
        ),
      );
    }
    try {
      await personas.removeAvatar(result.snapshot, guild, personaId);
      return context.json({ deleted: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_avatar_removal_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId)
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_persona",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_persona"),
        ),
      );
    try {
      await personas.remove(result.snapshot, personaId);
      return context.json({ deleted: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_persona_removal_failed"),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/personas/test-chat`, async (context) => {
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
      return context.json(
        await personaChat.reply(result.actor, result.snapshot, guild, await context.req.json().catch(() => null)),
      );
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_persona_test_chat_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/:section`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    const parsedSection = personaSettingsSectionSchema.safeParse(context.req.param("section"));
    if (!personaId || !parsedSection.success) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_persona",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_persona_update"),
        ),
      );
    }
    try {
      const body = await context.req.json().catch(() => null);
      const section = parsedSection.data;
      const notice = await settings.updatePersona(result.snapshot, personaId, section, body, dashboardLocale());
      const editedPersona = result.snapshot.personas.find((persona) => persona.personaId === personaId);
      if (
        section === "identity" &&
        editedPersona &&
        !editedPersona.isAlter &&
        body &&
        typeof body === "object" &&
        "nickname" in body &&
        typeof body.nickname === "string"
      ) {
        const guild = client.guilds.cache.get(result.guild.id);
        try {
          const botMember = guild?.members.me ?? (await guild?.members.fetchMe());
          await botMember?.setNickname(body.nickname.trim());
        } catch (error) {
          log.warn(
            localizer(dashboardLocale(), "general.dashboard.message_dashboard_persona_rename_saved_but_the_discord"),
            error,
          );
        }
      }
      const snapshot = await core.loadGuildSnapshot(result.guild.id);
      return context.json({
        persona: snapshot?.personas.find((persona) => persona.personaId === personaId) ?? null,
        notice,
      });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_persona_update_failed"),
      );
    }
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/avatar`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const guildId = result.guild.id;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId) return context.notFound();
    const snapshot = result.snapshot;
    const persona = snapshot?.personas.find((entry) => entry.personaId === personaId);
    if (!persona) return context.notFound();
    const avatar = await core.loadPersonaAvatar(guildId, personaId);
    if (avatar) {
      context.header("Content-Type", "image/png");
      context.header("Cache-Control", "private, no-store");
      return context.body(new Uint8Array(avatar));
    }

    if (!persona.isAlter) {
      const guild = client.guilds.cache.get(guildId);
      const discordAvatarUrl =
        guild?.members.me?.displayAvatarURL({
          extension: "png",
          forceStatic: true,
          size: 256,
        }) ??
        client.user?.displayAvatarURL({
          extension: "png",
          forceStatic: true,
          size: 256,
        });
      if (discordAvatarUrl) {
        context.header("Cache-Control", "private, no-store");
        return context.redirect(discordAvatarUrl, 302);
      }
    }

    context.header("Cache-Control", "private, max-age=60");
    return context.notFound();
  });
}
