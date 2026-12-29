import { authorizeGuildMember } from "./auth";
import type { DashboardGuild } from "./types";
import { dashboardLocale } from "./locale";
import { ChannelType, PermissionFlagsBits, type Client, type GuildBasedChannel, type GuildMember } from "discord.js";
import type { Context } from "hono";
import { getLocaleEndonym, getSupportedLocales, localizer, resolveSupportedLocale } from "@/utils/text/localizer";
import {
  PERSONA_NAMING_VALUE_MAX_LENGTH,
  USER_IDENTITY_FIELD_MAX_LENGTH,
  USER_NICKNAME_MAX_LENGTH,
} from "@/types/personaNaming";
import { type DashboardSessionStore, getSession, requireCsrf } from "./auth";
import type { TomoriDashboardCore } from "./core";
import { DashboardServiceError } from "./errors";
import type { getDashboardRuntimeConfig } from "./runtimeConfig";
import type {
  DashboardActor,
  DashboardGuildSnapshot,
  DashboardSession,
  DiscordOAuthUser,
  RegisteredDashboardUser,
} from "./types";
import { DASHBOARD_SETUP_PATH, setupQuery, type SetupTarget } from "./setupLinks";
import { checkDashboardWork } from "./cluster";

export const BASE_PATH = "/settings";
export type DashboardEnv = {
  Bindings: { identity: { id: string; name: string }; guild: Omit<DashboardGuild, "canManage"> };
  Variables: { spriteContext: { snapshot: DashboardGuildSnapshot; personaId: number; actorDiscordId: string } };
};
export function displayName(user: DiscordOAuthUser): string {
  return user.global_name?.trim() || user.username;
}

export function jsonError(context: Context, error: DashboardServiceError | string, status = 500) {
  if (error instanceof DashboardServiceError) {
    return context.json({ error: { code: error.code, message: error.message } }, error.status);
  }
  return context.json({ error: { code: "internal_error", message: error } }, status as 500);
}

export function parseNonNegativeInt(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parsePositiveInt(value: string | undefined): number | null {
  return parseNonNegativeInt(value) || null;
}

export function canViewDashboardChannel(channel: GuildBasedChannel, member: GuildMember) {
  return channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel) === true;
}

export function isDashboardTextChannel(channel: GuildBasedChannel) {
  return channel.isTextBased() && !channel.isThread();
}

export function dashboardChannelIds(channels: Iterable<GuildBasedChannel>) {
  return new Set(
    Array.from(channels)
      .filter(isDashboardTextChannel)
      .map((channel) => channel.id),
  );
}

export function serializeChannels(channels: Iterable<GuildBasedChannel>, member: GuildMember) {
  return Array.from(channels)
    .filter((channel) => isDashboardTextChannel(channel) && canViewDashboardChannel(channel, member))
    .map((channel) => {
      const parent = channel.parent;
      const visibleParent = parent && canViewDashboardChannel(parent, member) ? parent : null;
      return {
        id: channel.id,
        name: channel.name,
        type: channel.type,
        voice: channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice,
        parentId: visibleParent?.id ?? null,
        parentName: visibleParent?.name ?? null,
        parentPosition: visibleParent?.position ?? -1,
        position: "position" in channel ? channel.position : 0,
      };
    })
    .sort(
      (left, right) =>
        left.parentPosition - right.parentPosition ||
        (left.parentId ?? "").localeCompare(right.parentId ?? "") ||
        left.position - right.position ||
        left.id.localeCompare(right.id),
    );
}

export function requireMutationCsrf(context: Context, session: DashboardSession): Response | null {
  return requireCsrf(context, session)
    ? null
    : jsonError(
        context,
        new DashboardServiceError(
          "csrf_failed",
          403,
          localizer(dashboardLocale(), "general.dashboard.message_security_token_expired_refresh_the_page"),
        ),
      );
}

export async function requireGuildContext(
  context: Context<DashboardEnv>,
  client: Client,
  core: TomoriDashboardCore,
  requireManage = false,
) {
  const { identity, guild } = context.env;
  const guildId = context.req.param("guildId");
  if (guildId !== guild.id) return context.notFound();
  const access = await authorizeGuildMember(client, identity.id, guild, requireManage);
  if (!access) {
    return jsonError(
      context,
      new DashboardServiceError(
        requireManage ? "admin_required" : "guild_forbidden",
        403,
        requireManage
          ? localizer(dashboardLocale(), "general.dashboard.interface_settings_manage_required")
          : localizer(dashboardLocale(), "general.dashboard.server_memory_server_unavailable"),
      ),
    );
  }

  checkDashboardWork();
  const user = await core.ensureUser(identity.id, identity.name);
  if (!user?.user_id) {
    return jsonError(
      context,
      new DashboardServiceError(
        "user_registration_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.message_user_setup_failed"),
      ),
    );
  }
  const snapshot = await core.loadGuildSnapshot(guildId);
  if (!snapshot) {
    const target: SetupTarget = access.guild.isDirectMessage ? { kind: "dm" } : { kind: "server", guildId };
    return context.json(
      {
        error: {
          code: "server_not_setup",
          message: localizer(dashboardLocale(), "general.dashboard.interface_entry_setup_required"),
          setupUrl: access.guild.canManage ? `${DASHBOARD_SETUP_PATH}?${setupQuery(target)}` : undefined,
        },
      },
      404,
    );
  }

  checkDashboardWork();
  return {
    actor: { discordId: identity.id, user: user as RegisteredDashboardUser, canManage: access.guild.canManage },
    snapshot,
    ...access,
  };
}
export function serializeProfile(actor: DashboardActor) {
  return {
    copy: {
      serverFallback: localizer(dashboardLocale(), "general.dashboard.server_fallback"),
      serverFallbackHint: localizer(dashboardLocale(), "general.dashboard.server_fallback_hint"),
      nudgeOptOut: localizer(dashboardLocale(), "general.dashboard.nudge_opt_out"),
      nudgeOptOutHint: localizer(dashboardLocale(), "general.dashboard.nudge_opt_out_hint"),
      gender: localizer(dashboardLocale(), "commands.personal.config.modal_gender_label"),
      genderHint: localizer(dashboardLocale(), "commands.personal.config.modal_gender_description"),
      pronouns: localizer(dashboardLocale(), "commands.personal.config.modal_pronouns_label"),
      pronounsHint: localizer(dashboardLocale(), "commands.personal.config.modal_pronouns_description"),
      prefix: localizer(dashboardLocale(), "commands.personal.config.modal_prefix_label"),
      prefixHint: localizer(dashboardLocale(), "commands.personal.config.modal_prefix_description"),
      suffix: localizer(dashboardLocale(), "commands.personal.config.modal_suffix_label"),
      suffixHint: localizer(dashboardLocale(), "commands.personal.config.modal_suffix_description"),
      addressingStyle: localizer(dashboardLocale(), "commands.personal.config.modal_style_label"),
      addressingStyleHint: localizer(dashboardLocale(), "commands.personal.config.modal_style_description"),
      styleDefault: localizer(dashboardLocale(), "general.dashboard.style_default"),
      styleMasculine: localizer(dashboardLocale(), "commands.personal.config.style_masculine"),
      styleFeminine: localizer(dashboardLocale(), "commands.personal.config.style_feminine"),
      styleNeutral: localizer(dashboardLocale(), "commands.personal.config.style_neutral"),
    },
    limits: {
      nickname: USER_NICKNAME_MAX_LENGTH,
      identity: USER_IDENTITY_FIELD_MAX_LENGTH,
      affix: PERSONA_NAMING_VALUE_MAX_LENGTH,
    },
    genderIdentity: actor.user.gender_identity ?? null,
    pronouns: actor.user.pronouns ?? null,
    addressingStyle: actor.user.addressing_style ?? null,
    nickname: actor.user.user_nickname,
    prefix: actor.user.prefix_override ?? null,
    suffix: actor.user.suffix_override ?? null,
    language: resolveSupportedLocale(actor.user.language_pref),
    languages: getSupportedLocales().map((value) => ({ value, label: getLocaleEndonym(value) })),
    privacyLevel: actor.user.privacy_level,
    personalDtm: actor.user.personal_dtm ?? "follow",
    personalDeliberateToolMode: actor.user.personal_deliberate_tool_mode ?? "follow",
    timezoneOffset: actor.user.timezone_offset ?? null,
    crossServerShortTermMemory: actor.user.shortterm_cache_crossserver_opt_in ?? false,
    personalServerFallback: actor.user.personal_server_fallback_enabled,
    naturalNudgeOptOut: actor.user.natural_nudge_opt_out,
    impersonationPrompt: actor.user.impersonation_prompt ?? null,
    physicalAppearanceTags: actor.user.physical_appearance_tags ?? [],
    hasCharacterReference: Boolean(actor.user.char_ref_url),
  };
}

export async function requireActor(
  context: Context,
  core: TomoriDashboardCore,
  sessionStore: DashboardSessionStore,
  config: ReturnType<typeof getDashboardRuntimeConfig>,
): Promise<{ session: DashboardSession; actor: DashboardActor } | Response> {
  const session = getSession(context, config, sessionStore);
  if (!session)
    return jsonError(
      context,
      new DashboardServiceError(
        "auth_required",
        401,
        localizer(dashboardLocale(), "general.dashboard.message_sign_in_required"),
      ),
    );
  const user = await core.ensureUser(session.user.id, displayName(session.user));
  if (!user?.user_id) {
    return jsonError(
      context,
      new DashboardServiceError(
        "user_registration_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.message_user_setup_failed"),
      ),
    );
  }
  return {
    session,
    actor: {
      discordId: session.user.id,
      user: user as RegisteredDashboardUser,
      canManage: false,
    },
  };
}

export async function requirePersonaManager(
  context: Context<DashboardEnv>,
  client: Client,
  core: TomoriDashboardCore,
  allowDirectMessages: boolean,
  permission: bigint = PermissionFlagsBits.ManageGuild,
) {
  const result = await requireGuildContext(context, client, core, true);
  if (result instanceof Response) return result;
  if (result.guild.isDirectMessage && allowDirectMessages) return result;
  if (!result.member?.permissions.has(permission)) {
    const code =
      permission === PermissionFlagsBits.Administrator ? "persona_replace_admin_required" : "persona_manager_required";
    throw new DashboardServiceError(code, 403, localizer(dashboardLocale(), `general.dashboard.${code}`));
  }
  return result;
}

export async function requireManagedPersona(
  context: Context<DashboardEnv>,
  client: Client,
  core: TomoriDashboardCore,
  allowDirectMessages = false,
) {
  const result = await requirePersonaManager(context, client, core, allowDirectMessages);
  if (result instanceof Response) return result;
  const personaId = parsePositiveInt(context.req.param("personaId"));
  if (!personaId)
    throw new DashboardServiceError(
      "persona_not_found",
      404,
      localizer(dashboardLocale(), "general.dashboard.naming_persona_missing"),
    );
  context.header("Cache-Control", "no-store");
  return { snapshot: result.snapshot, personaId, userId: result.actor.user.user_id };
}
