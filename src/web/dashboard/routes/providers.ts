import { verifiableProviderIds } from "@/utils/db/repositories/ProviderOwnershipRepository";
import { authorizeGuildMember } from "../auth";
import { loadDashboardImageModels, saveDashboardImageModels } from "../imageModels";
import { registerProviderTransferRoutes } from "./providerTransfer";
import { dashboardLocale } from "../locale";
import type { Client } from "discord.js";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Hono } from "hono";
import { localizer } from "@/utils/text/localizer";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { DashboardProviderService, ENDPOINT_WORKFLOW_MAX_BYTES } from "../providerService";
import {
  LOGIT_BIAS_IMPORT_BYTES,
  removeServerLogitBias,
  saveServerLogitBias,
  setAdvancedServerModel,
} from "../serverModelService";
import { BASE_PATH, type DashboardEnv, jsonError, parsePositiveInt, requireGuildContext } from "../http";

export function registerProvidersRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const providers = new DashboardProviderService(core);
  registerProviderTransferRoutes(app, client, core);
  const requireProviderConnectionContext = (context: Context<DashboardEnv>, scope: "server" | "personal") =>
    requireGuildContext(context, client, core, scope === "server");

  app.get(`${BASE_PATH}/api/guilds/:guildId/providers/personal`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    try {
      const [workspace, imageModels] = await Promise.all([
        providers.loadPersonalWorkspace(result.actor, result.snapshot),
        loadDashboardImageModels({ kind: "personal", ownerId: result.actor.user.user_id }),
      ]);
      return context.json({ ...workspace, imageModels });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_providers_failed"),
      );
    }
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/providers/server`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    try {
      const [workspace, imageModels, verifiable] = await Promise.all([
        providers.loadServerWorkspace(result.snapshot),
        loadDashboardImageModels({ kind: "server", ownerId: result.snapshot.serverId }),
        result.guild.isDirectMessage ? [] : verifiableProviderIds(result.guild.id, result.actor.discordId),
      ]);
      return context.json({ ...workspace, imageModels, verifiable: [...verifiable] });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_providers_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/providers/:scope/image-models`, async (context) => {
    const kind = context.req.param("scope");
    if (kind !== "personal" && kind !== "server") return context.notFound();
    const result = await requireProviderConnectionContext(context, kind);
    if (result instanceof Response) return result;
    const { actor, snapshot } = result;
    const server = kind === "server";
    try {
      await saveDashboardImageModels(
        { kind, ownerId: server ? snapshot.serverId : actor.user.user_id },
        await context.req.json().catch(() => null),
        server ? snapshot.serverDiscordId : actor.discordId,
        async () => Boolean(await authorizeGuildMember(client, actor.discordId, context.env.guild, server)),
      );
      return context.json({ saved: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(
              dashboardLocale(),
              server
                ? "general.dashboard.message_server_model_update_failed"
                : "general.dashboard.message_personal_model_update_failed",
            ),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/providers/:scope/credentials`, async (context) => {
    const scope = context.req.param("scope");
    if (scope !== "personal" && scope !== "server") {
      return jsonError(
        context,
        new DashboardServiceError(
          "provider_scope_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_provider_scope_not_found"),
        ),
      );
    }
    const result = await requireProviderConnectionContext(context, scope);
    if (result instanceof Response) return result;
    try {
      await providers.saveCredential(scope, result.actor, result.snapshot, await context.req.json().catch(() => null));
      return context.json({ saved: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_provider_save_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/providers/server/parameters`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    try {
      await providers.setServerParameters(result.snapshot, await context.req.json().catch(() => null));
      return context.json({ saved: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_parameters_update_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/providers/personal/parameters`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    try {
      await providers.setPersonalParameters(result.actor, await context.req.json().catch(() => null));
      return context.json({ saved: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_parameters_update_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/providers/personal/model`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    try {
      await providers.setPersonalModel(result.actor, await context.req.json().catch(() => null));
      return context.json({ saved: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_model_update_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/providers/personal/:provider/capability`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const provider = context.req.param("provider");
    if (!provider) {
      return jsonError(
        context,
        new DashboardServiceError(
          "provider_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_provider_not_found"),
        ),
      );
    }
    try {
      await providers.setPersonalCapability(result.actor, provider, await context.req.json().catch(() => null));
      return context.json({ saved: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_provider_update_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/providers/personal/:provider`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const provider = context.req.param("provider");
    if (!provider) {
      return jsonError(
        context,
        new DashboardServiceError(
          "provider_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_provider_not_found"),
        ),
      );
    }
    try {
      await providers.removePersonalProvider(result.actor, provider);
      return context.json({ deleted: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_provider_delete_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/providers/server/credentials/:provider`, async (context) => {
    const result = await requireProviderConnectionContext(context, "server");
    if (result instanceof Response) return result;
    return context.json(await providers.removeServerProvider(result.snapshot, context.req.param("provider") ?? ""));
  });

  app.on(
    ["GET", "PATCH"],
    `${BASE_PATH}/api/guilds/:guildId/providers/server/credentials/:provider/rotation`,
    async (context) => {
      const result = await requireProviderConnectionContext(context, "server");
      if (result instanceof Response) return result;
      const provider = context.req.param("provider") ?? "";
      context.header("Cache-Control", "no-store");
      return context.json(
        context.req.method === "GET"
          ? await providers.loadRotationKeys(result.snapshot, provider)
          : await providers.updateRotationKeys(
              result.actor,
              result.snapshot,
              provider,
              await context.req.json().catch(() => null),
            ),
      );
    },
  );

  app.on(
    ["GET", "PATCH"],
    `${BASE_PATH}/api/guilds/:guildId/providers/:scope/connections/:connectionId`,
    async (context) => {
      const scope = context.req.param("scope");
      if (scope !== "personal" && scope !== "server") return context.notFound();
      const result = await requireProviderConnectionContext(context, scope);
      if (result instanceof Response) return result;
      const rawId = context.req.param("connectionId") ?? "";
      const connectionId = Number(rawId);
      if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(connectionId))
        throw new DashboardServiceError(
          "endpoint_edit_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.endpoint_edit_not_found"),
        );
      context.header("Cache-Control", "no-store");
      return context.json(
        context.req.method === "GET"
          ? await providers.loadConnectionEditor(scope, result.actor, result.snapshot, connectionId)
          : await providers.editConnection(
              scope,
              result.actor,
              result.snapshot,
              connectionId,
              await context.req.json().catch(() => null),
            ),
      );
    },
  );

  app.on(
    ["GET", "POST"],
    `${BASE_PATH}/api/guilds/:guildId/providers/:scope/connections/:connectionId/models`,
    bodyLimit({ maxSize: ENDPOINT_WORKFLOW_MAX_BYTES + 4096 }),
    async (context) => {
      const scope = context.req.param("scope");
      if (scope !== "personal" && scope !== "server") return context.notFound();
      const result = await requireProviderConnectionContext(context, scope);
      if (result instanceof Response) return result;
      const rawId = context.req.param("connectionId") ?? "";
      const connectionId = Number(rawId);
      if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(connectionId))
        throw new DashboardServiceError(
          "endpoint_edit_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.endpoint_edit_not_found"),
        );
      context.header("Cache-Control", "no-store");
      if (context.req.method === "GET")
        return context.json(
          await providers.loadEndpointModelCreateEditor(scope, result.actor, result.snapshot, connectionId),
        );
      return context.json(
        await providers.createEndpointModel(
          scope,
          result.actor,
          result.snapshot,
          connectionId,
          await context.req.json().catch(() => null),
        ),
        201,
      );
    },
  );

  app.on(
    ["GET", "PATCH"],
    `${BASE_PATH}/api/guilds/:guildId/providers/:scope/connections/:connectionId/models/:endpointId`,
    bodyLimit({ maxSize: ENDPOINT_WORKFLOW_MAX_BYTES + 4096 }),
    async (context) => {
      const scope = context.req.param("scope");
      if (scope !== "personal" && scope !== "server") return context.notFound();
      const result = await requireProviderConnectionContext(context, scope);
      if (result instanceof Response) return result;
      const ids = [context.req.param("connectionId"), context.req.param("endpointId")];
      const [connectionId, endpointId] = ids.map(Number);
      if (ids.some((id) => !/^[1-9]\d*$/.test(id ?? "")) || ![connectionId, endpointId].every(Number.isSafeInteger))
        throw new DashboardServiceError(
          "endpoint_model_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.endpoint_model_not_found"),
        );
      context.header("Cache-Control", "no-store");
      return context.json(
        context.req.method === "GET"
          ? await providers.loadEndpointModelEditor(scope, result.actor, result.snapshot, connectionId, endpointId)
          : await providers.editEndpointModel(
              scope,
              result.actor,
              result.snapshot,
              connectionId,
              endpointId,
              await context.req.json().catch(() => null),
            ),
      );
    },
  );

  app.post(`${BASE_PATH}/api/guilds/:guildId/providers/:scope/endpoints`, async (context) => {
    const scope = context.req.param("scope");
    if (scope !== "personal" && scope !== "server") {
      return jsonError(
        context,
        new DashboardServiceError(
          "provider_scope_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_provider_scope_not_found"),
        ),
      );
    }
    const result = await requireGuildContext(context, client, core, scope === "server");
    if (result instanceof Response) return result;
    try {
      const endpoint = await providers.registerEndpoint(
        scope,
        result.actor,
        result.snapshot,
        await context.req.json().catch(() => null),
      );
      return context.json({ endpoint }, 201);
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_endpoint_save_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/providers/:scope/endpoints/:endpointId`, async (context) => {
    const scope = context.req.param("scope");
    if (scope !== "personal" && scope !== "server") {
      return jsonError(
        context,
        new DashboardServiceError(
          "provider_scope_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_provider_scope_not_found"),
        ),
      );
    }
    const result = await requireGuildContext(context, client, core, scope === "server");
    if (result instanceof Response) return result;
    const endpointId = parsePositiveInt(context.req.param("endpointId"));
    if (!endpointId) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_endpoint",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_endpoint"),
        ),
      );
    }
    try {
      await providers.removeEndpoint(scope, result.actor, result.snapshot, endpointId);
      return context.json({ deleted: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_endpoint_delete_failed"),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/providers/:scope/openrouter`, async (context) => {
    const scope = context.req.param("scope");
    if (scope !== "personal" && scope !== "server") {
      return jsonError(
        context,
        new DashboardServiceError(
          "provider_scope_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_provider_scope_not_found"),
        ),
      );
    }
    const result = await requireGuildContext(context, client, core, scope === "server");
    if (result instanceof Response) return result;
    try {
      return context.json(
        await providers.registerOpenRouter(
          scope,
          result.actor,
          result.snapshot,
          await context.req.json().catch(() => null),
        ),
      );
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_openrouter_registration_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/providers/:scope/openrouter`, async (context) => {
    const scope = context.req.param("scope");
    if (scope !== "personal" && scope !== "server") {
      return jsonError(
        context,
        new DashboardServiceError(
          "provider_scope_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_provider_scope_not_found"),
        ),
      );
    }
    const result = await requireGuildContext(context, client, core, scope === "server");
    if (result instanceof Response) return result;
    try {
      await providers.removeOpenRouter(
        scope,
        result.actor,
        result.snapshot,
        await context.req.json().catch(() => null),
      );
      return context.json({ deleted: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_openrouter_removal_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/providers/server/fallbacks`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    try {
      const refs = await providers.setFallbacks(result.snapshot, await context.req.json().catch(() => null));
      return context.json({ refs });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_fallback_update_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/providers/personal/fallbacks`, async (context) => {
    const result = await requireGuildContext(context, client, core, false);
    if (result instanceof Response) return result;
    try {
      const refs = await providers.setPersonalFallbacks(result.actor, await context.req.json().catch(() => null));
      return context.json({ refs });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_fallback_update_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/providers/server/model-targets`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    await setAdvancedServerModel(result.snapshot, await context.req.json().catch(() => null));
    return context.json({ saved: true });
  });

  const logitBiasPath = `${BASE_PATH}/api/guilds/:guildId/settings/logit-bias`;
  app.post(logitBiasPath, bodyLimit({ maxSize: LOGIT_BIAS_IMPORT_BYTES + 1024 }), async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const entries = await saveServerLogitBias(result.snapshot, await context.req.json().catch(() => null));
    return context.json({ entries });
  });

  app.delete(`${logitBiasPath}/:id`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const entries = await removeServerLogitBias(result.snapshot, context.req.param("id"));
    return context.json({ entries });
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/providers/server/models`, async (context) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    try {
      const models = await providers.setServerModels(result.snapshot, await context.req.json().catch(() => null));
      return context.json({ models });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_model_update_failed"),
      );
    }
  });
}
