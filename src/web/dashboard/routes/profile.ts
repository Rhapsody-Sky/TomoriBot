import { dashboardLocale } from "../locale";
import { bodyLimit } from "hono/body-limit";
import type { Hono } from "hono";
import { log } from "@/utils/misc/logger";
import { convertToPNG } from "@/utils/image/imageProcessor";
import { getStmCount } from "@/utils/discord/interactions/personalConfigLoaders";
import { personalMemoriesOperations } from "@/utils/discord/interactions/personalMemoriesRoutes";
import { MEDIA_LIMITS } from "@/utils/security/rateLimiter";
import { localizer } from "@/utils/text/localizer";
import type { DashboardSessionStore } from "../auth";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { DashboardProviderService } from "../providerService";
import { DashboardSettingsService } from "../settingsService";
import { BASE_PATH, jsonError, requireMutationCsrf, requireActor, serializeProfile } from "../http";
import type { DashboardRuntimeConfig } from "../runtimeConfig";

export function registerProfileRoutes(
  app: Hono,
  core: TomoriDashboardCore,
  config: DashboardRuntimeConfig,
  sessions: DashboardSessionStore,
) {
  const providers = new DashboardProviderService(core);
  const settings = new DashboardSettingsService(core);
  app.on(["GET", "DELETE"], `${BASE_PATH}/api/profile/short-term-memory`, async (context) => {
    context.header("Cache-Control", "private, no-store");
    const result = await requireActor(context, core, sessions, config);
    if (result instanceof Response) return result;
    if (context.req.method === "GET") return context.json({ count: await getStmCount(result.actor.discordId) });
    const csrfError = requireMutationCsrf(context, result.session);
    if (csrfError) return csrfError;
    await personalMemoriesOperations.clearStm(result.actor.discordId);
    return context.body(null, 202);
  });

  app.get(`${BASE_PATH}/api/profile/character-reference`, async (context) => {
    const result = await requireActor(context, core, sessions, config);
    if (result instanceof Response) return result;
    const image = await core.loadUserCharacterReference(result.actor.user, result.actor.discordId);
    if (!image) return context.notFound();
    context.header("Cache-Control", "private, no-store");
    context.header("Content-Type", "image/png");
    return context.body(new Uint8Array(image));
  });

  app.on(
    ["PUT", "DELETE"],
    `${BASE_PATH}/api/profile/character-reference`,
    bodyLimit({ maxSize: MEDIA_LIMITS.MAX_MEDIA_SIZE_MB * 1024 * 1024 + 65536 }),
    async (context) => {
      const result = await requireActor(context, core, sessions, config);
      if (result instanceof Response) return result;
      const csrfError = requireMutationCsrf(context, result.session);
      if (csrfError) return csrfError;
      try {
        let buffer: Buffer | null = null;
        if (context.req.method === "PUT") {
          const { file } = await context.req.parseBody();
          if (
            !(file instanceof File) ||
            !file.type.startsWith("image/") ||
            file.size === 0 ||
            file.size > MEDIA_LIMITS.MAX_MEDIA_SIZE_MB * 1024 * 1024
          ) {
            throw new DashboardServiceError(
              "invalid_reference",
              422,
              localizer(dashboardLocale(), "general.dashboard.interface_character_reference_invalid"),
            );
          }
          buffer = await convertToPNG(Buffer.from(await file.arrayBuffer()));
        }
        if (!(await core.replaceUserCharacterReference(result.actor.user, result.actor.discordId, buffer))) {
          throw new Error("Character reference storage failed");
        }
        return context.json({ hasCharacterReference: buffer !== null });
      } catch (error) {
        if (!(error instanceof DashboardServiceError)) log.warn("Dashboard character reference update failed", error);
        return jsonError(
          context,
          error instanceof DashboardServiceError
            ? error
            : localizer(dashboardLocale(), "general.dashboard.interface_character_reference_failed"),
        );
      }
    },
  );

  app.patch(`${BASE_PATH}/api/profile`, async (context) => {
    const result = await requireActor(context, core, sessions, config);
    if (result instanceof Response) return result;
    const csrfError = requireMutationCsrf(context, result.session);
    if (csrfError) return csrfError;
    const body = await context.req.json().catch(() => null);
    try {
      const updated = await settings.updateProfile(result.actor.user.user_id, result.actor.discordId, body);
      return context.json({ profile: serializeProfile({ ...result.actor, user: updated }) });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_profile_update_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/profile/model-randomizer`, async (context) => {
    const result = await requireActor(context, core, sessions, config);
    if (result instanceof Response) return result;
    const csrfError = requireMutationCsrf(context, result.session);
    if (csrfError) return csrfError;
    const enabled = await settings.setPersonalRandomizer(
      result.actor.user.user_id,
      result.actor.discordId,
      await context.req.json().catch(() => null),
    );
    return context.json({ enabled });
  });

  app.patch(`${BASE_PATH}/api/profile/capability`, async (context) => {
    const result = await requireActor(context, core, sessions, config);
    if (result instanceof Response) return result;
    const csrfError = requireMutationCsrf(context, result.session);
    if (csrfError) return csrfError;
    return context.json(
      await providers.togglePersonalCapability(result.actor, await context.req.json().catch(() => null)),
    );
  });
}
