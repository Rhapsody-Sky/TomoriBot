import { dashboardLocale } from "../locale";
import type { Client } from "discord.js";
import { bodyLimit } from "hono/body-limit";
import type { Hono } from "hono";
import { log } from "@/utils/misc/logger";
import { localizer } from "@/utils/text/localizer";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { DashboardPersonaService, PERSONA_REFERENCE_MAX_BYTES } from "../personaService";
import { DashboardSettingsService } from "../settingsService";
import {
  BASE_PATH,
  type DashboardEnv,
  jsonError,
  parsePositiveInt,
  requireGuildContext,
  requirePersonaManager,
  requireManagedPersona,
} from "../http";

export function registerPersonaConfigRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const personas = new DashboardPersonaService(core, client);
  const settings = new DashboardSettingsService(core);
  app.put(`${BASE_PATH}/api/guilds/:guildId/stm/categories`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    try {
      const categories = await settings.updateStmCategories(
        result.snapshot,
        await context.req.json().catch(() => null),
      );
      return context.json({ categories });
    } catch (error) {
      if (!(error instanceof DashboardServiceError)) log.error("Dashboard STM category update failed", error);
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.stm_categories_failed"),
      );
    }
  });

  app.put(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/naming`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const personaId = Number(context.req.param("personaId"));
    try {
      const preference = await settings.updatePersonaNaming(
        result.snapshot,
        result.actor.user,
        personaId,
        await context.req.json().catch(() => null),
      );
      return context.json({ preference });
    } catch (error) {
      if (!(error instanceof DashboardServiceError)) log.error("Dashboard persona naming update failed", error);
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.naming_failed"),
      );
    }
  });

  app.put(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/naming-habits`, async (context) => {
    const result = await requirePersonaManager(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId)
      throw new DashboardServiceError(
        "persona_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.naming_persona_missing"),
      );
    const values = await personas.updateNamingHabits(
      result.snapshot,
      personaId,
      await context.req.json().catch(() => null),
    );
    return context.json({ values });
  });

  const personaPath = `${BASE_PATH}/api/guilds/:guildId/personas/:personaId`;

  app.get(`${personaPath}/export`, async (context) => {
    const result = await requireManagedPersona(context, client, core, true);
    if (result instanceof Response) return result;
    const format = context.req.query("format");
    if (format !== "png" && format !== "json") {
      throw new DashboardServiceError(
        "persona_export_invalid_format",
        422,
        localizer(dashboardLocale(), "general.dashboard.persona_export_invalid_format"),
      );
    }
    const file = await personas.exportCard(result.snapshot, result.personaId, format);
    context.header("Cache-Control", "private, no-store");
    context.header("Content-Type", file.contentType);
    context.header("Content-Disposition", `attachment; filename="${file.filename}"`);
    return context.body(new Uint8Array(file.buffer));
  });

  app.get(`${personaPath}/character-reference`, async (context) => {
    const result = await requireManagedPersona(context, client, core);
    if (result instanceof Response) return result;
    const image = await personas.loadCharacterReference(result.snapshot, result.personaId);
    if (!image) return context.notFound();
    context.header("Content-Type", "image/png");
    return context.body(new Uint8Array(image));
  });

  app.on(
    ["PUT", "DELETE"],
    `${personaPath}/character-reference`,
    bodyLimit({ maxSize: PERSONA_REFERENCE_MAX_BYTES + 65536 }),
    async (context) => {
      const result = await requireManagedPersona(context, client, core);
      if (result instanceof Response) return result;
      const file = context.req.method === "PUT" ? (await context.req.parseBody().catch(() => null))?.file : null;
      if (file !== null && !(file instanceof File))
        throw new DashboardServiceError(
          "persona_reference_invalid",
          422,
          localizer(dashboardLocale(), "general.dashboard.persona_reference_invalid"),
        );
      return context.json(await personas.updateCharacterReference(result.snapshot, result.personaId, file));
    },
  );

  app.put(`${personaPath}/attg`, async (context) => {
    const result = await requireManagedPersona(context, client, core);
    if (result instanceof Response) return result;
    return context.json(
      await personas.updateAttg(result.snapshot, result.personaId, await context.req.json().catch(() => null)),
    );
  });

  app.get(`${personaPath}/voice`, async (context) => {
    const result = await requireManagedPersona(context, client, core, true);
    if (result instanceof Response) return result;
    return context.json(await personas.loadVoiceSettings(result.snapshot, result.personaId, result.userId));
  });

  app.patch(`${personaPath}/voice`, async (context) => {
    const result = await requireManagedPersona(context, client, core, true);
    if (result instanceof Response) return result;
    await personas.updateVoiceSettings(
      result.snapshot,
      result.personaId,
      await context.req.json().catch(() => null),
      result.userId,
      async () => {
        const latest = await requireManagedPersona(context, client, core, true);
        if (
          latest instanceof Response ||
          latest.snapshot.serverId !== result.snapshot.serverId ||
          latest.userId !== result.userId
        ) {
          throw new DashboardServiceError(
            "admin_required",
            403,
            localizer(dashboardLocale(), "general.dashboard.interface_settings_manage_required"),
          );
        }
        return latest.snapshot;
      },
    );
    return context.json({ saved: true });
  });

  app.get(`${personaPath}/preset`, async (context) => {
    const result = await requireManagedPersona(context, client, core);
    if (result instanceof Response) return result;
    return context.json(await personas.loadPresetIdentity(result.snapshot, result.personaId));
  });

  app.post(`${personaPath}/preset/resync`, async (context) => {
    const result = await requireManagedPersona(context, client, core);
    if (result instanceof Response) return result;
    return context.json(
      await personas.resyncPresetIdentity(
        result.snapshot,
        result.personaId,
        await context.req.json().catch(() => null),
      ),
    );
  });

  const personaConditioningPath = `${BASE_PATH}/api/guilds/:guildId/personas/:personaId/conditioning`;
  app.get(personaConditioningPath, async (context) => {
    const result = await requirePersonaManager(context, client, core, false);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId)
      throw new DashboardServiceError(
        "persona_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.naming_persona_missing"),
      );
    context.header("Cache-Control", "no-store");
    return context.json({ entries: await personas.listConditioning(result.snapshot, personaId) });
  });

  app.delete(`${personaConditioningPath}/:id`, async (context) => {
    const result = await requirePersonaManager(context, client, core, false);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId)
      throw new DashboardServiceError(
        "persona_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.naming_persona_missing"),
      );
    const id = context.req.param("id");
    if (!/^[A-Za-z0-9_-]{8}$/.test(id)) {
      throw new DashboardServiceError(
        "persona_conditioning_changed",
        409,
        localizer(dashboardLocale(), "general.dashboard.persona_conditioning_changed"),
      );
    }
    await personas.removeConditioning(result.snapshot, personaId, id);
    return context.json({ deleted: true });
  });
}
