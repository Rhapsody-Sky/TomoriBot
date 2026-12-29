import { DashboardCluster, runDashboardWork } from "./cluster";
import { getShardTopology } from "@/utils/discord/shardOwnership";
import { hasShardLeaseOwnership, isPrimaryProcess, getOwnerWorkSignal } from "@/utils/cluster/shardLeases";
import { guildGateway } from "./gateway";
import { registerChannelRoutes } from "./routes/channels";
import { registerSetupRoutes, registerSetupOperation } from "./routes/setup";
import { Hono } from "hono";
import { BASE_PATH, type DashboardEnv, jsonError } from "./http";
import { registerOverviewRoutes } from "./routes/overview";
import { registerMemoryRoutes } from "./routes/memory";
import { registerLorebookRoutes } from "./routes/lorebook";
import { registerModerationRoutes } from "./routes/moderation";
import { registerProvidersRoutes } from "./routes/providers";
import { registerSkillRoutes } from "./routes/skills";
import { registerSettingsRoutes } from "./routes/settings";
import { registerPersonaConfigRoutes } from "./routes/personaConfig";
import { registerPersonaImportRoutes } from "./routes/personaImport";
import { registerSpritesRoutes } from "./routes/sprites";
import { registerPersonaStmRoutes } from "./routes/personaStm";
import { registerPersonaRoutes } from "./routes/persona";
import { registerProfileRoutes } from "./routes/profile";
import { registerAuthenticationRoutes } from "./routes/authentication";
import { registerSiteRoutes } from "./routes/site";
import { dashboardLocale, dashboardLanguage } from "./locale";
import type { Client } from "discord.js";
import type { Context } from "hono";

import { log } from "@/utils/misc/logger";
import { localizer } from "@/utils/text/localizer";
import { DashboardSessionStore } from "./auth";
import { TomoriDashboardCore } from "./core";
import { DashboardServiceError } from "./errors";
import { ENDPOINT_WORKFLOW_MAX_BYTES } from "./providerService";
import { PERSONA_IMPORT_MAX_BYTES, PERSONA_REFERENCE_MAX_BYTES } from "./personaService";
import { SPRITE_UPLOAD_MAX_BYTES } from "./spriteService";
import { MEDIA_LIMITS } from "@/utils/security/rateLimiter";
import { getDashboardRuntimeConfig } from "./runtimeConfig";

function handleError(error: Error, context: Context) {
  if (error instanceof DashboardServiceError) return jsonError(context, error);
  log.error("Unhandled dashboard request error", undefined, { metadata: { error: error.name } }, { persist: false });
  return jsonError(context, localizer(dashboardLocale(), "general.dashboard.message_dashboard_request_failed"));
}

function createGateway(client: Client, core: TomoriDashboardCore, cluster?: DashboardCluster) {
  const routes = new Hono<DashboardEnv>();
  routes.onError(handleError);
  registerChannelRoutes(routes, client, core);
  registerSetupOperation(routes, client, core);
  registerOverviewRoutes(routes, client, core);
  registerMemoryRoutes(routes, client, core);
  registerLorebookRoutes(routes, client, core);
  registerModerationRoutes(routes, client, core);
  registerProvidersRoutes(routes, client, core);
  registerSettingsRoutes(routes, client, core);
  registerSkillRoutes(routes, client, core);
  registerPersonaConfigRoutes(routes, client, core);
  registerPersonaImportRoutes(routes, client, core);
  registerSpritesRoutes(routes, client, core);
  registerPersonaRoutes(routes, client, core);
  registerPersonaStmRoutes(routes, client, core);
  return guildGateway(routes, client, core, cluster);
}

export function createDashboardApp(client: Client, cluster?: DashboardCluster) {
  const config = getDashboardRuntimeConfig(client);
  const sessions = new DashboardSessionStore();
  const core = new TomoriDashboardCore();
  const gateway = createGateway(client, core, cluster);
  const app = new Hono();
  sessions.startCleanup();
  app.use("*", dashboardLanguage);
  app.use("*", async (context, next) => {
    await next();
    context.header("X-Content-Type-Options", "nosniff");
    context.header("X-Frame-Options", "DENY");
    context.header("Referrer-Policy", "same-origin");
    context.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    context.header(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' https://cdn.discordapp.com data:; connect-src 'self'; style-src 'self'; script-src 'self'; base-uri 'self'; form-action 'self' https://discord.com; frame-ancestors 'none'",
    );
  });

  registerProfileRoutes(app, core, config, sessions);
  registerAuthenticationRoutes(app, client, core, config, sessions, cluster);
  registerSiteRoutes(app, config, sessions);
  registerSetupRoutes(app, sessions, config, gateway);
  gateway.register(app, sessions, config);
  app.onError(handleError);
  return { app, config, sessions };
}

export function startSettingsWebsite(client: Client, signal: AbortSignal): void {
  const config = getDashboardRuntimeConfig(client);
  if (!config.enabled || signal.aborted || !hasShardLeaseOwnership()) return;
  if (!config.sessionSecret) {
    log.warn("Settings dashboard disabled: WEB_SETTINGS_SESSION_SECRET or CRYPTO_SECRET is required");
    return;
  }
  const cluster = getShardTopology().ownsAllShards() ? undefined : new DashboardCluster(client, config);
  const maxRequestBodySize =
    Math.max(
      SPRITE_UPLOAD_MAX_BYTES,
      PERSONA_REFERENCE_MAX_BYTES,
      PERSONA_IMPORT_MAX_BYTES,
      ENDPOINT_WORKFLOW_MAX_BYTES,
      MEDIA_LIMITS.MAX_MEDIA_SIZE_MB * 1024 * 1024,
      2 * 1024 * 1024,
    ) + 65_536;
  if (cluster && !isPrimaryProcess()) {
    const gateway = createGateway(client, new TomoriDashboardCore(), cluster);
    const close = cluster.listen(gateway.execute, maxRequestBodySize);
    signal.addEventListener(
      "abort",
      () => void close().catch(() => log.warn("Dashboard worker did not stop cleanly")),
      { once: true },
    );
    return;
  }
  const { app, sessions } = createDashboardApp(client, cluster);
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize,
    idleTimeout: 180,
    fetch: (request) => {
      if (!isPrimaryProcess() || signal.aborted) return new Response(null, { status: 503 });
      const current = AbortSignal.any([request.signal, signal, getOwnerWorkSignal(), AbortSignal.timeout(180_000)]);
      return runDashboardWork(current, isPrimaryProcess, () => app.fetch(request));
    },
  });
  signal.addEventListener(
    "abort",
    () => {
      sessions.stop();
      void server.stop(true);
    },
    { once: true },
  );
  log.success(`Settings dashboard listening at ${config.publicUrl}${BASE_PATH}`);
}
