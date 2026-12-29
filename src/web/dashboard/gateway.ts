import type { Client } from "discord.js";
import type { Hono, Context } from "hono";
import { localizer } from "@/utils/text/localizer";
import { getSession, getSharedGuilds, type DashboardSessionStore } from "./auth";
import {
  type DashboardCluster,
  type ExecuteOperation,
  type GuildOperation,
  checkDashboardWork,
  dashboardUnavailable,
} from "./cluster";
import type { TomoriDashboardCore } from "./core";
import { DashboardServiceError } from "./errors";
import { dashboardLocale } from "./locale";
import type { DashboardRuntimeConfig } from "./runtimeConfig";
import { displayName, jsonError, requireMutationCsrf, type DashboardEnv } from "./http";
import { SETUP_OPERATION } from "./routes/setup";
import { setupQuery, type SetupTarget } from "./setupLinks";
import type { DashboardSession } from "./types";

export function guildGateway(
  routes: Hono<DashboardEnv>,
  client: Client,
  core: TomoriDashboardCore,
  cluster?: DashboardCluster,
) {
  const actions = new Map<string, { method: string; path: string }>();
  for (const { method, path } of routes.routes) {
    if (method === "ALL") continue;
    if (!path.includes("/:guildId/")) throw new Error(`Guild action has no target: ${path}`);
    actions.set(`${method} ${path}`, { method, path });
  }

  const execute: ExecuteOperation = async (job, body, signal) => {
    const route = actions.get(job.action);
    if (!route || job.params.guildId !== job.guild.id) throw dashboardUnavailable();
    const path = route.path.replace(/:(\w+)/g, (_, key: string) => {
      const value = job.params[key];
      if (!value || value === "." || value === ".." || value.includes("/")) throw dashboardUnavailable();
      return encodeURIComponent(value);
    });
    const url = new URL(path, "http://localhost");
    url.search = job.query;
    const headers = new Headers();
    if (job.contentType) headers.set("Content-Type", job.contentType);
    if (body) headers.set("Content-Length", String(body.byteLength));
    const request = new Request(url, { method: route.method, headers, body, signal });
    checkDashboardWork();
    return routes.fetch(request, { identity: job.actor, guild: job.guild });
  };

  async function invoke(job: GuildOperation, request: Request, session: DashboardSession) {
    const remote = cluster?.remote(job.guild);
    const direct = !remote && !job.action.endsWith(SETUP_OPERATION);
    const body = !direct && request.body ? await request.arrayBuffer() : null;
    if (session.expiresAt <= Date.now() || session.tokenExpiresAt <= Date.now())
      throw new DashboardServiceError(
        "auth_required",
        401,
        localizer(dashboardLocale(), "general.dashboard.message_sign_in_required"),
      );
    checkDashboardWork();
    if (direct) return routes.fetch(request, { identity: job.actor, guild: job.guild });
    if (cluster && remote) return cluster.dispatch(job, body, request.signal);
    return execute(job, body, request.signal);
  }

  function register(app: Hono, sessions: DashboardSessionStore, config: DashboardRuntimeConfig) {
    for (const [action, route] of actions) {
      if (route.path === SETUP_OPERATION) continue;
      app.on(route.method, route.path, async (context) => {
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
        if (context.req.method !== "GET") {
          const csrfError = requireMutationCsrf(context, session);
          if (csrfError) return csrfError;
        }
        const guild = await sharedGuild(context, session, context.req.param("guildId"));
        if (guild instanceof Response) return guild;
        const request = context.req.raw;
        const job: GuildOperation = {
          kind: "operation",
          action,
          actor: { id: session.user.id, name: displayName(session.user) },
          guild,
          params: context.req.param(),
          query: new URL(request.url).search,
          contentType: request.headers.get("content-type") ?? "",
        };
        return invoke(job, request, session);
      });
    }
  }

  async function sharedGuild(context: Context, session: DashboardSession, guildId: string | undefined) {
    const guilds = await getSharedGuilds(session, client, core, cluster?.checkGuilds);
    const guild = guilds.find((g) => g.id === guildId);
    if (!guild || (guild.isDirectMessage && guild.id !== session.user.id))
      return jsonError(
        context,
        new DashboardServiceError(
          "guild_forbidden",
          403,
          localizer(dashboardLocale(), "general.dashboard.server_memory_server_unavailable"),
        ),
      );
    return {
      id: guild.id,
      name: guild.name,
      memberCount: guild.memberCount,
      iconUrl: guild.iconUrl,
      isDirectMessage: guild.isDirectMessage,
    };
  }
  async function setup(context: Context, session: DashboardSession, target: SetupTarget) {
    const guild = target.guildId
      ? await sharedGuild(context, session, target.guildId)
      : { id: session.user.id, name: "", memberCount: null, iconUrl: null, isDirectMessage: true };
    if (guild instanceof Response) return guild;
    const request = context.req.raw;
    return invoke(
      {
        kind: "operation",
        action: `${request.method} ${SETUP_OPERATION}`,
        actor: { id: session.user.id, name: displayName(session.user) },
        guild,
        params: { guildId: guild.id },
        query: setupQuery(target),
        contentType: "application/json",
      },
      request,
      session,
    );
  }
  return { register, execute, setup };
}

export type GuildGateway = ReturnType<typeof guildGateway>;
