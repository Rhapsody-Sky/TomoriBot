import { dashboardLocale } from "../locale";
import type { Client } from "discord.js";
import type { Hono } from "hono";
import { log } from "@/utils/misc/logger";
import { localizer } from "@/utils/text/localizer";
import {
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_TTL_SECONDS,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  type DashboardSessionStore,
  clearDashboardCookie,
  discordAvatarUrl,
  exchangeOAuthCode,
  getSession,
  getSharedGuilds,
  loadOAuthUser,
  randomToken,
  readSignedCookie,
  setSignedCookie,
} from "../auth";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { renderDashboardError } from "../ui";
import { DASHBOARD_SETUP_PATH, parseSetupTarget, setupQuery } from "../setupLinks";
import { BASE_PATH, displayName, jsonError } from "../http";
import type { DashboardRuntimeConfig } from "../runtimeConfig";
import type { DashboardCluster } from "../cluster";

function renderOAuthError(key: "unconfigured" | "invalid_state" | "failed"): string {
  return renderDashboardError(
    localizer(dashboardLocale(), "general.dashboard.site_oauth_title"),
    localizer(dashboardLocale(), `general.dashboard.site_oauth_${key}`),
  );
}

const DISCORD_API_BASE = "https://discord.com/api/v10";

export function registerAuthenticationRoutes(
  app: Hono,
  client: Client,
  core: TomoriDashboardCore,
  config: DashboardRuntimeConfig,
  sessions: DashboardSessionStore,
  cluster: DashboardCluster | undefined,
) {
  app.get(`${BASE_PATH}/login`, (context) => {
    if (!config.clientId || !config.clientSecret) {
      return context.html(renderOAuthError("unconfigured"), 503);
    }
    const state = randomToken();
    const target = parseSetupTarget(new URLSearchParams(context.req.query("setup")));
    setSignedCookie(
      context,
      config,
      OAUTH_STATE_COOKIE,
      target ? `${state}|${setupQuery(target)}` : state,
      OAUTH_STATE_TTL_SECONDS,
    );
    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: "code",
      scope: "identify guilds",
      state,
    });
    return context.redirect(`${DISCORD_API_BASE}/oauth2/authorize?${params.toString()}`);
  });

  app.get(`${BASE_PATH}/oauth/callback`, async (context) => {
    const code = context.req.query("code");
    const state = context.req.query("state");
    const [expectedState, setupReturn] = readSignedCookie(context, config, OAUTH_STATE_COOKIE)?.split("|", 2) ?? [];
    clearDashboardCookie(context, config, OAUTH_STATE_COOKIE);
    if (!code || !state || !expectedState || state !== expectedState) {
      return context.html(renderOAuthError("invalid_state"), 400);
    }

    try {
      const token = await exchangeOAuthCode(config, code);
      const user = await loadOAuthUser(token.access_token);
      const session = sessions.create(user, token.access_token, token.expires_in);
      setSignedCookie(context, config, SESSION_COOKIE, session.id, SESSION_TTL_MS / 1000);
      const target = parseSetupTarget(new URLSearchParams(setupReturn));
      return context.redirect(target ? `${DASHBOARD_SETUP_PATH}?${setupQuery(target)}` : BASE_PATH);
    } catch (error) {
      await log.error("Dashboard OAuth callback failed", error);
      return context.html(renderOAuthError("failed"), 502);
    }
  });

  app.get(`${BASE_PATH}/logout`, (context) => {
    const session = getSession(context, config, sessions);
    if (session) sessions.delete(session.id);
    clearDashboardCookie(context, config, SESSION_COOKIE);
    return context.redirect(BASE_PATH);
  });

  app.get(`${BASE_PATH}/api/session`, async (context) => {
    const session = getSession(context, config, sessions);
    if (!session)
      return jsonError(
        context,
        new DashboardServiceError(
          "auth_required",
          401,
          localizer(dashboardLocale(), "general.dashboard.message_sign_in_required"),
        ),
      );
    try {
      const guilds = await getSharedGuilds(session, client, core, cluster?.checkGuilds);
      return context.json({
        user: {
          id: session.user.id,
          username: session.user.username,
          displayName: displayName(session.user),
          avatarUrl: discordAvatarUrl(session.user),
          isGlobalAdmin: config.globalAdminIds.includes(session.user.id),
        },
        csrfToken: session.csrfToken,
        guilds,
      });
    } catch (error) {
      await log.error("Dashboard failed to load shared guilds", error);
      return jsonError(
        context,
        new DashboardServiceError(
          "discord_unavailable",
          502,
          localizer(dashboardLocale(), "general.dashboard.message_discord_is_unavailable"),
        ),
      );
    }
  });
}
