import { dashboardLocale } from "./locale";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type Client, DiscordAPIError, type Guild, PermissionFlagsBits, RESTJSONErrorCodes } from "discord.js";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { localizer } from "@/utils/text/localizer";
import type { TomoriDashboardCore } from "./core";
import { DashboardServiceError } from "./errors";
import type { DashboardRuntimeConfig } from "./runtimeConfig";
import type { DashboardGuild, DashboardSession, DiscordOAuthGuild, DiscordOAuthUser } from "./types";

export const SESSION_COOKIE = "tomori_dashboard_session";
export const OAUTH_STATE_COOKIE = "tomori_dashboard_oauth_state";
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const DISCORD_API_BASE = "https://discord.com/api/v10";
const GUILD_CACHE_TTL_MS = 60 * 1000;
const GUILD_CACHE_RATE_LIMIT_GRACE_MS = 30 * 60 * 1000;
const MANAGE_GUILD_PERMISSION = 1n << 5n;
const ADMINISTRATOR_PERMISSION = 1n << 3n;
const pendingGuildLoads = new WeakMap<DashboardSession, Promise<DashboardGuild[]>>();

class DiscordApiError extends Error {
  constructor(readonly status: number) {
    super(`Discord API returned ${status}`);
    this.name = "DiscordApiError";
  }
}

export class DashboardSessionStore {
  private readonly sessions = new Map<string, DashboardSession>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  startCleanup(): void {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => this.cleanup(), 10 * 60 * 1000);
    this.cleanupTimer.unref?.();
  }

  create(user: DiscordOAuthUser, accessToken: string, tokenExpiresInSeconds: number): DashboardSession {
    const now = Date.now();
    const session: DashboardSession = {
      id: randomToken(),
      user,
      accessToken,
      tokenExpiresAt: now + tokenExpiresInSeconds * 1000,
      csrfToken: randomToken(),
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  get(id: string): DashboardSession | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.expiresAt <= Date.now() || session.tokenExpiresAt <= Date.now()) {
      this.sessions.delete(id);
      return null;
    }
    return session;
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }

  stop(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
    this.sessions.clear();
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.expiresAt <= now || session.tokenExpiresAt <= now) {
        this.sessions.delete(sessionId);
      }
    }
  }
}

export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function signValue(value: string, secret: string): string {
  return `${value}.${createHmac("sha256", secret).update(value).digest("base64url")}`;
}

function verifySignedValue(value: string | undefined, secret: string): string | null {
  if (!value) return null;
  const separatorIndex = value.lastIndexOf(".");
  if (separatorIndex < 1) return null;

  const payload = value.slice(0, separatorIndex);
  const supplied = value.slice(separatorIndex + 1);
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const suppliedBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(expected);
  if (suppliedBuffer.length !== expectedBuffer.length) return null;
  return timingSafeEqual(suppliedBuffer, expectedBuffer) ? payload : null;
}

export function setSignedCookie(
  context: Context,
  config: DashboardRuntimeConfig,
  name: string,
  value: string,
  maxAgeSeconds: number,
): void {
  setCookie(context, name, signValue(value, config.sessionSecret), {
    httpOnly: true,
    sameSite: "Lax",
    secure: config.secureCookie,
    path: "/settings",
    maxAge: maxAgeSeconds,
  });
}

export function clearDashboardCookie(context: Context, config: DashboardRuntimeConfig, name: string): void {
  deleteCookie(context, name, {
    httpOnly: true,
    sameSite: "Lax",
    secure: config.secureCookie,
    path: "/settings",
  });
}

export function readSignedCookie(context: Context, config: DashboardRuntimeConfig, name: string): string | null {
  return verifySignedValue(getCookie(context, name), config.sessionSecret);
}

export function getSession(
  context: Context,
  config: DashboardRuntimeConfig,
  store: DashboardSessionStore,
): DashboardSession | null {
  const sessionId = readSignedCookie(context, config, SESSION_COOKIE);
  return sessionId ? store.get(sessionId) : null;
}

export function requireCsrf(context: Context, session: DashboardSession): boolean {
  const supplied = context.req.header("X-CSRF-Token");
  if (!supplied) return false;
  const suppliedBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(session.csrfToken);
  return suppliedBuffer.length === expectedBuffer.length && timingSafeEqual(suppliedBuffer, expectedBuffer);
}

function hasManagePermission(guild: DiscordOAuthGuild): boolean {
  if (guild.owner) return true;
  const permissions = BigInt(guild.permissions || "0");
  return (permissions & MANAGE_GUILD_PERMISSION) !== 0n || (permissions & ADMINISTRATOR_PERMISSION) !== 0n;
}

export function discordAvatarUrl(user: DiscordOAuthUser): string | null {
  if (!user.avatar) return null;
  return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`;
}

function discordGuildIconUrl(guild: Pick<DiscordOAuthGuild, "id" | "icon">): string | null {
  if (!guild.icon) return null;
  return `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=128`;
}

async function discordApi<T>(path: string, accessToken: string): Promise<T> {
  const response = await fetch(`${DISCORD_API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new DiscordApiError(response.status);
  return (await response.json()) as T;
}

export async function exchangeOAuthCode(config: DashboardRuntimeConfig, code: string) {
  const response = await fetch(`${DISCORD_API_BASE}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: "authorization_code",
      code,
      redirect_uri: config.redirectUri,
    }),
  });
  if (!response.ok) throw new Error(`Discord OAuth returned ${response.status}`);
  return (await response.json()) as { access_token: string; expires_in: number };
}

export async function loadOAuthUser(accessToken: string): Promise<DiscordOAuthUser> {
  return discordApi<DiscordOAuthUser>("/users/@me", accessToken);
}

type GuildPresence = {
  members: Map<string, number | null>;
  unavailable: Set<string>;
};

export type CheckGuilds = (ids: string[]) => Promise<GuildPresence>;

export function localGuilds(client: Client, ids: string[]): Map<string, number | null> {
  const members = new Map<string, number | null>();
  for (const id of ids) {
    if (client.guilds.cache.has(id)) members.set(id, client.guilds.cache.get(id)?.memberCount ?? null);
  }
  return members;
}

export async function getSharedGuilds(
  session: DashboardSession,
  client: Client,
  core: Pick<TomoriDashboardCore, "loadGuildSnapshot">,
  checkGuilds?: CheckGuilds,
) {
  const guilds = await loadSharedGuilds(session, client, core, checkGuilds);
  if (!guilds.some((guild) => guild.isDirectMessage)) return guilds;
  return guilds.map((guild) =>
    guild.isDirectMessage
      ? { ...guild, name: localizer(dashboardLocale(), "general.dashboard.direct_messages") }
      : guild,
  );
}

async function loadSharedGuilds(
  session: DashboardSession,
  client: Client,
  core: Pick<TomoriDashboardCore, "loadGuildSnapshot">,
  checkGuilds?: CheckGuilds,
): Promise<DashboardGuild[]> {
  const cacheAge = session.guildCache ? Date.now() - session.guildCache.fetchedAt : null;
  if (session.guildCache && cacheAge !== null && cacheAge < GUILD_CACHE_TTL_MS) {
    return session.guildCache.guilds;
  }

  const pending = pendingGuildLoads.get(session);
  if (pending) return pending;

  const load = (async () => {
    try {
      const userGuilds = await discordApi<DiscordOAuthGuild[]>("/users/@me/guilds", session.accessToken);
      const ids = userGuilds.map(({ id }) => id);
      const { members, unavailable } = checkGuilds
        ? await checkGuilds(ids)
        : { members: localGuilds(client, ids), unavailable: new Set<string>() };
      for (const guild of session.guildCache?.guilds ?? []) {
        if (unavailable.has(guild.id)) members.set(guild.id, guild.memberCount);
      }
      const guilds: DashboardGuild[] = userGuilds
        .filter((guild) => members.has(guild.id))
        .map((guild) => {
          return {
            id: guild.id,
            name: guild.name,
            iconUrl: discordGuildIconUrl(guild),
            memberCount: members.get(guild.id) ?? null,
            canManage: hasManagePermission(guild),
          };
        })
        .sort((left, right) => Number(right.canManage) - Number(left.canManage) || left.name.localeCompare(right.name));

      if (await core.loadGuildSnapshot(session.user.id)) {
        guilds.push({
          id: session.user.id,
          name: "",
          iconUrl: discordAvatarUrl(session.user),
          memberCount: null,
          canManage: true,
          isDirectMessage: true,
        });
      }

      if (!unavailable.size) session.guildCache = { fetchedAt: Date.now(), guilds };
      return guilds;
    } catch (error) {
      if (
        error instanceof DiscordApiError &&
        error.status === 429 &&
        session.guildCache &&
        cacheAge !== null &&
        cacheAge < GUILD_CACHE_RATE_LIMIT_GRACE_MS
      ) {
        return session.guildCache.guilds;
      }
      throw error;
    } finally {
      pendingGuildLoads.delete(session);
    }
  })();
  pendingGuildLoads.set(session, load);
  return load;
}

export async function fetchDashboardGuildMember(guild: Guild, userId: string) {
  try {
    return await guild.members.fetch({ user: userId, force: true });
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMember) return null;
    throw new DashboardServiceError(
      "discord_unavailable",
      502,
      localizer(dashboardLocale(), "general.dashboard.message_discord_is_unavailable"),
    );
  }
}

export async function authorizeGuildMember(
  client: Client,
  userId: string,
  guild: Omit<DashboardGuild, "canManage">,
  requireManage: boolean,
) {
  if (guild.isDirectMessage) {
    return guild.id === userId ? { guild: { ...guild, canManage: true }, discordGuild: null, member: null } : null;
  }

  const discordGuild = client.guilds.cache.get(guild.id);
  if (!discordGuild) return null;
  const member = await fetchDashboardGuildMember(discordGuild, userId);
  if (!member) return null;
  const canManage = member.permissions.has(PermissionFlagsBits.ManageGuild);
  if (requireManage && !canManage) return null;
  return { guild: { ...guild, canManage }, discordGuild, member };
}
