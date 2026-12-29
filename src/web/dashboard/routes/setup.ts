import type { Client } from "discord.js";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCachedBlacklistStatusOrThrow } from "@/utils/cache/userCache";
import { readSetupHealth } from "@/utils/discord/interactions/setupRoutes";
import { log } from "@/utils/misc/logger";
import { localizer, resolveSupportedLocale } from "@/utils/text/localizer";
import { authorizeGuildMember, getSession, type DashboardSessionStore } from "../auth";
import { checkDashboardWork } from "../cluster";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { BASE_PATH, type DashboardEnv, jsonError, requireMutationCsrf } from "../http";
import { dashboardLocale } from "../locale";
import type { DashboardRuntimeConfig } from "../runtimeConfig";
import {
  DASHBOARD_SETUP_API,
  DASHBOARD_SETUP_PATH,
  parseSetupTarget,
  setupQuery,
  type SetupTarget,
} from "../setupLinks";
import { finishDashboardSetup, initialSetup, loadDashboardSetupOptions, setupDestination } from "../setupService";
import { renderDashboardSetup, renderDashboardSetupNotice } from "../setupUi";
import type { GuildGateway } from "../gateway";

export const SETUP_OPERATION = "/internal/:guildId/setup";

export function registerSetupOperation(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  app.on(["GET", "POST"], SETUP_OPERATION, async (context) => {
    const { guild: selected, identity } = context.env;
    const target = parseSetupTarget(new URL(context.req.url).searchParams);
    if (!target || (target.guildId ?? identity.id) !== selected.id || !!target.guildId === !!selected.isDirectMessage)
      return context.notFound();
    const locale = dashboardLocale();
    const workspaceKey = selected.id;
    const needsManage = target.kind === "server" || target.kind === "provider";
    let name = localizer(
      locale,
      target.kind === "personal" ? "general.dashboard.setup_account" : "general.dashboard.direct_messages",
    );
    const shared = await authorizeGuildMember(client, identity.id, selected, needsManage);
    if (!shared)
      throw new DashboardServiceError(
        "setup_forbidden",
        403,
        localizer(
          locale,
          needsManage ? "commands.setup.wizard.permission_denied" : "general.dashboard.setup_forbidden",
        ),
      );
    const guild = shared.discordGuild;
    if (guild) {
      if (await getCachedBlacklistStatusOrThrow(workspaceKey, identity.id))
        throw new DashboardServiceError(
          "setup_forbidden",
          403,
          localizer(locale, "general.errors.blacklisted_description"),
        );
      name = shared.guild.name;
    }
    checkDashboardWork();
    const user = await core.ensureUser(identity.id, identity.name);
    if (!user?.user_id)
      throw new DashboardServiceError(
        "setup_unavailable",
        503,
        localizer(locale, "general.dashboard.setup_unavailable"),
      );
    const snapshot = initialSetup(target) ? null : await core.loadGuildSnapshot(workspaceKey);
    const setup = {
      target,
      guild,
      workspaceKey,
      name,
      locale: resolveSupportedLocale(user.language_pref),
      actor: { discordId: identity.id, user: { ...user, user_id: user.user_id }, canManage: shared.guild.canManage },
      snapshot,
    };
    checkDashboardWork();
    if (context.req.method === "POST") {
      const redirect = await finishDashboardSetup(setup, core, await context.req.json().catch(() => null));
      return context.json({ redirect });
    }
    if (initialSetup(target)) {
      const health = await readSetupHealth(workspaceKey);
      if (health === "already-setup") return context.json({ redirect: setupDestination(target, workspaceKey, true) });
      if (health === "broken")
        throw new DashboardServiceError(
          "setup_unavailable",
          409,
          localizer(locale, "general.dashboard.setup_unavailable"),
        );
    }
    if (target.kind === "provider" && !snapshot) {
      const first: SetupTarget = target.guildId ? { kind: "server", guildId: target.guildId } : { kind: "dm" };
      return context.json({ redirect: `${DASHBOARD_SETUP_PATH}?${setupQuery(first)}` });
    }
    return context.json({ options: await loadDashboardSetupOptions(setup) });
  });
}

export function registerSetupRoutes(
  app: Hono,
  sessions: DashboardSessionStore,
  config: DashboardRuntimeConfig,
  gateway: GuildGateway,
) {
  app.get(DASHBOARD_SETUP_PATH, async (context) => {
    const target = parseSetupTarget(new URL(context.req.url).searchParams);
    if (!target) return context.notFound();
    const query = setupQuery(target);
    const session = getSession(context, config, sessions);
    const locale = dashboardLocale();
    if (!session) {
      const params = new URLSearchParams({ setup: query });
      return context.html(
        renderDashboardSetupNotice(
          locale,
          target,
          localizer(locale, "general.dashboard.setup_sign_in"),
          `${BASE_PATH}/login?${params}`,
        ),
      );
    }
    try {
      const response = await gateway.setup(context, session, target);
      const data = (await response.json()) as {
        redirect?: string;
        options?: Awaited<ReturnType<typeof loadDashboardSetupOptions>>;
        error?: { message: string };
      };
      if (response.ok && data.redirect) return context.redirect(data.redirect);
      if (response.ok && data.options)
        return context.html(renderDashboardSetup(locale, target, data.options, session.csrfToken, query));
      return context.html(
        renderDashboardSetupNotice(
          locale,
          target,
          data.error?.message ?? localizer(locale, "general.dashboard.setup_unavailable"),
        ),
        response.status as 403,
      );
    } catch (error) {
      if (!(error instanceof DashboardServiceError))
        log.error("Dashboard setup could not be opened", undefined, undefined, { persist: false });
      return context.html(
        renderDashboardSetupNotice(
          locale,
          target,
          error instanceof DashboardServiceError
            ? error.message
            : localizer(locale, "general.dashboard.setup_unavailable"),
        ),
        error instanceof DashboardServiceError ? error.status : 500,
      );
    }
  });
  app.post(DASHBOARD_SETUP_API, bodyLimit({ maxSize: 16_384 }), async (context) => {
    const session = getSession(context, config, sessions);
    const target = parseSetupTarget(new URL(context.req.url).searchParams);
    if (!target) return context.notFound();
    if (!session)
      return jsonError(
        context,
        new DashboardServiceError(
          "auth_required",
          401,
          localizer(dashboardLocale(), "general.dashboard.message_sign_in_required"),
        ),
      );
    const csrfError = requireMutationCsrf(context, session);
    if (csrfError) return csrfError;
    const response = await gateway.setup(context, session, target);
    if (response.ok && initialSetup(target)) session.guildCache = undefined;
    return response;
  });
}
