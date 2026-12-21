import { dashboardLocale, dashboardLanguage } from "./locale";
import {
  ChannelType,
  DiscordAPIError,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  type Client,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
} from "discord.js";
import { resolve } from "node:path";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { Hono } from "hono";
import { z } from "zod";
import JSZip from "jszip";
import { log } from "@/utils/misc/logger";
import { convertToPNG } from "@/utils/image/imageProcessor";
import { getStmCount } from "@/utils/discord/interactions/personalConfigLoaders";
import { personalMemoriesOperations } from "@/utils/discord/interactions/personalMemoriesRoutes";
import { MEDIA_LIMITS } from "@/utils/security/rateLimiter";
import { getLocaleEndonym, getSupportedLocales, localizer, resolveSupportedLocale } from "@/utils/text/localizer";
import {
  addressingStyleSchema,
  PERSONA_NAMING_VALUE_MAX_LENGTH,
  USER_IDENTITY_FIELD_MAX_LENGTH,
  USER_NICKNAME_MAX_LENGTH,
} from "@/types/personaNaming";
import {
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_TTL_SECONDS,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  DashboardSessionStore,
  assertGuildAccess,
  clearDashboardCookie,
  discordAvatarUrl,
  exchangeOAuthCode,
  fetchDashboardGuildMember,
  getSession,
  getSharedGuilds,
  loadOAuthUser,
  randomToken,
  readSignedCookie,
  requireCsrf,
  setSignedCookie,
} from "./auth";
import { type DashboardStatsTimeframe, TomoriDashboardCore } from "./core";
import { DashboardServiceError } from "./errors";
import { DashboardMemoryService } from "./memoryService";
import { listModerationSettings, updateModerationSettings } from "./moderationService";
import { DashboardLorebookService } from "./lorebookService";
import { DashboardProviderService, ENDPOINT_WORKFLOW_MAX_BYTES } from "./providerService";
import { DashboardPersonaChatService } from "./personaChatService";
import {
  DashboardPersonaService,
  PERSONA_ATTG_MAX_LENGTH,
  PERSONA_IMPORT_MAX_BYTES,
  PERSONA_REFERENCE_MAX_BYTES,
} from "./personaService";
import { DashboardSpriteService, SPRITE_UPLOAD_MAX_BYTES } from "./spriteService";
import { getDashboardRuntimeConfig } from "./runtimeConfig";
import { getSettingsCatalog, isSettingsSectionId, serializeSettingsValues } from "./settingsCatalog";
import { DashboardSettingsService, personaSettingsSectionSchema } from "./settingsService";
import {
  loadRandomTriggers,
  loadSystemPromptChoices,
  loadToolTriggers,
  MAX_TOOL_TRIGGERS_PER_TARGET,
  removeRandomTrigger,
  saveRandomTrigger,
  updateToolTriggers,
} from "./serverBehaviorService";
import {
  loadNaturalNudgeCopy,
  loadNaturalNudgeSettings,
  loadNaturalNudgeStudio,
  loadPersonaNudges,
  parseNudgeCategory,
  updateNaturalNudgeSettings,
  updateNaturalNudgeStudio,
  updatePersonaNudges,
} from "./naturalNudgeService";
import { listPersonalSpotlights, removePersonalSpotlight, savePersonalSpotlight } from "./spotlightService";
import {
  removeServerLogitBias,
  saveServerLogitBias,
  serializeLogitBias,
  setAdvancedServerModel,
} from "./serverModelService";
import { DashboardChannelService } from "./channelService";
import type {
  DashboardActor,
  DashboardGuildSnapshot,
  DashboardSession,
  DiscordOAuthUser,
  RegisteredDashboardUser,
} from "./types";
import { renderDashboardHtml } from "./ui";
import { DashboardSiteService, cleanSiteHtml, siteCopy } from "./siteService";
import { escapeToBuffer } from "hono/utils/html";
import { getCachedBlacklistStatusOrThrow } from "@/utils/cache/userCache";
import { readSetupHealth } from "@/utils/discord/interactions/setupRoutes";
import {
  DASHBOARD_SETUP_API,
  DASHBOARD_SETUP_PATH,
  parseSetupTarget,
  setupQuery,
  type SetupTarget,
} from "./setupLinks";
import { finishDashboardSetup, initialSetup, loadDashboardSetupOptions, setupDestination } from "./setupService";
import { renderDashboardSetup, renderDashboardSetupNotice } from "./setupUi";

const BASE_PATH = "/settings";
const LOGIT_BIAS_IMPORT_BYTES = 2 * 1024 * 1024;
function escapeHtml(value: string): string {
  const buffer = [""];
  escapeToBuffer(value, buffer);
  return buffer.join("");
}

function renderDashboardError(title: string, detail = ""): string {
  const back = localizer(dashboardLocale(), "general.dashboard.site_back");
  return renderDashboardHtml(`<main class="app-main" data-dashboard-entry="failed">
    <div class="stack" data-entry-layout>
      <section class="banner compact" aria-labelledby="entry-title">
        <div class="banner-info"><div class="stack">
          <p class="crumb">TomoriBot Control</p>
          <h1 id="entry-title">${escapeHtml(title)}</h1>
          ${detail ? `<p class="notice error">${escapeHtml(detail)}</p>` : ""}
          <div class="row"><a class="button" href="${BASE_PATH}">${escapeHtml(back)}</a></div>
        </div></div>
        <div class="banner-art" aria-hidden="true">
          <span class="sticker emblem"><img src="${BASE_PATH}/assets/tomori_companion_logo.svg" alt=""></span>
        </div>
      </section>
    </div>
  </main>`);
}

function renderOAuthError(key: "unconfigured" | "invalid_state" | "failed"): string {
  return renderDashboardError(
    localizer(dashboardLocale(), "general.dashboard.site_oauth_title"),
    localizer(dashboardLocale(), `general.dashboard.site_oauth_${key}`),
  );
}

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DASHBOARD_STATS_TIMEFRAMES = new Set<DashboardStatsTimeframe>([
  "today",
  "week",
  "month",
  "quarter",
  "year",
  "all_time",
  "custom",
]);

type DashboardEnv = {
  Variables: { spriteContext: { snapshot: DashboardGuildSnapshot; personaId: number; actorDiscordId: string } };
};

const memoryImportSchema = z
  .object({
    kind: z.enum(["personal", "server"]),
    lineageId: z.number().int().nonnegative(),
    memories: z.array(z.unknown()).max(500),
  })
  .strict();

const dashboardAssets = {
  "quill.js": { path: "node_modules/quill/dist/quill.js", contentType: "application/javascript; charset=utf-8" },
  "quill.core.css": { path: "node_modules/quill/dist/quill.core.css", contentType: "text/css; charset=utf-8" },
  "site.js": { path: "src/web/dashboard/assets/site.js", contentType: "application/javascript; charset=utf-8" },
  "setup.js": { path: "src/web/dashboard/assets/setup.js", contentType: "application/javascript; charset=utf-8" },
  "ui-kit.css": { path: "src/web/dashboard/assets/ui-kit.css", contentType: "text/css; charset=utf-8" },
  "dashboard.css": { path: "src/web/dashboard/assets/dashboard.css", contentType: "text/css; charset=utf-8" },
  "controls.css": { path: "src/web/dashboard/assets/controls.css", contentType: "text/css; charset=utf-8" },
  "controls.js": { path: "src/web/dashboard/assets/controls.js", contentType: "application/javascript; charset=utf-8" },
  "collection.css": { path: "src/web/dashboard/assets/collection.css", contentType: "text/css; charset=utf-8" },
  "design.js": { path: "src/web/dashboard/assets/design.js", contentType: "application/javascript; charset=utf-8" },
  "fx.js": { path: "src/web/dashboard/assets/fx.js", contentType: "application/javascript; charset=utf-8" },
  "app.js": { path: "src/web/dashboard/assets/app.js", contentType: "application/javascript; charset=utf-8" },
  "tool-trigger-test.js": {
    path: "src/web/dashboard/assets/tool-trigger-test.js",
    contentType: "application/javascript; charset=utf-8",
  },
  "natural-nudges.js": {
    path: "src/web/dashboard/assets/natural-nudges.js",
    contentType: "application/javascript; charset=utf-8",
  },
  "persona-art-tomori.png": { path: "src/web/dashboard/assets/persona-art-tomori.png", contentType: "image/png" },
  "persona-art-nerine.png": { path: "src/web/dashboard/assets/persona-art-nerine.png", contentType: "image/png" },
  "persona-art-aphel.png": { path: "src/web/dashboard/assets/persona-art-aphel.png", contentType: "image/png" },
  "persona-art-lilya.png": { path: "src/web/dashboard/assets/persona-art-lilya.png", contentType: "image/png" },
  "zaya-login.mp4": { path: "src/web/dashboard/assets/zaya-login.mp4", contentType: "video/mp4" },
  "zaya-login-poster.webp": { path: "src/web/dashboard/assets/zaya-login-poster.webp", contentType: "image/webp" },
  "tomori-login.mp4": { path: "src/web/dashboard/assets/tomori-login.mp4", contentType: "video/mp4" },
  "tomori-login-poster.webp": { path: "src/web/dashboard/assets/tomori-login-poster.webp", contentType: "image/webp" },
  "nerine-login.mp4": { path: "src/web/dashboard/assets/nerine-login.mp4", contentType: "video/mp4" },
  "nerine-login-poster.webp": { path: "src/web/dashboard/assets/nerine-login-poster.webp", contentType: "image/webp" },
  "ren-login.mp4": { path: "src/web/dashboard/assets/ren-login.mp4", contentType: "video/mp4" },
  "ren-login-poster.webp": { path: "src/web/dashboard/assets/ren-login-poster.webp", contentType: "image/webp" },
  "aphel-login.mp4": { path: "src/web/dashboard/assets/aphel-login.mp4", contentType: "video/mp4" },
  "aphel-login-poster.webp": { path: "src/web/dashboard/assets/aphel-login-poster.webp", contentType: "image/webp" },
  "lilya-login.mp4": { path: "src/web/dashboard/assets/lilya-login.mp4", contentType: "video/mp4" },
  "lilya-login-poster.webp": { path: "src/web/dashboard/assets/lilya-login-poster.webp", contentType: "image/webp" },
  "locke-login.mp4": { path: "src/web/dashboard/assets/locke-login.mp4", contentType: "video/mp4" },
  "locke-login-poster.webp": { path: "src/web/dashboard/assets/locke-login-poster.webp", contentType: "image/webp" },
  "rina-login.mp4": { path: "src/web/dashboard/assets/rina-login.mp4", contentType: "video/mp4" },
  "rina-login-poster.webp": { path: "src/web/dashboard/assets/rina-login-poster.webp", contentType: "image/webp" },
  "navigation-icons.svg": { path: "src/web/dashboard/assets/navigation-icons.svg", contentType: "image/svg+xml" },
  "tomoribot_logo.png": { path: "src/web/assets/tomoribot_logo.png", contentType: "image/png" },
  "tomori_companion_logo.svg": {
    path: "src/web/assets/tomori_companion_logo.svg",
    contentType: "image/svg+xml",
  },
  "noto-sans-jp.ttf": { path: "assets/fonts/NotoSansJP-Regular.ttf", contentType: "font/ttf" },
  "noto-sans-jp-bold.ttf": { path: "assets/fonts/NotoSansJP-Bold.ttf", contentType: "font/ttf" },
  "tomori_texture5.png": { path: "src/web/assets/tomori_texture5.png", contentType: "image/png" },
} as const;

type DashboardServer = ReturnType<typeof Bun.serve>;
let runningServer: DashboardServer | null = null;

function displayName(user: DiscordOAuthUser): string {
  return user.global_name?.trim() || user.username;
}

function jsonError(context: Context, error: DashboardServiceError | string, status = 500) {
  if (error instanceof DashboardServiceError) {
    return context.json({ error: { code: error.code, message: error.message } }, error.status);
  }
  return context.json({ error: { code: "internal_error", message: error } }, status as 500);
}

function lorebookError(context: Context, error: unknown) {
  const failure =
    error instanceof DashboardServiceError
      ? error
      : new DashboardServiceError(
          "lorebook_failed",
          500,
          localizer(dashboardLocale(), "general.dashboard.message_lorebook_operation_failed"),
        );
  const key =
    failure.code === "lorebook_too_large"
      ? "general.dashboard.lorebook_error_too_large"
      : failure.code === "lorebook_limit"
        ? "general.dashboard.lorebook_error_limit"
        : failure.code === "lorebook_exists"
          ? "general.dashboard.lorebook_error_exists"
          : failure.code === "lorebook_missing"
            ? "general.dashboard.lorebook_error_missing"
            : failure.code === "lorebook_unavailable"
              ? "general.dashboard.lorebook_error_unavailable"
              : failure.code === "invalid_lorebook_channel"
                ? "general.dashboard.lorebook_error_channel"
                : failure.status === 403
                  ? "general.dashboard.lorebook_error_forbidden"
                  : failure.status === 422
                    ? "general.dashboard.lorebook_error_invalid"
                    : "general.dashboard.lorebook_error_failed";
  return jsonError(context, new DashboardServiceError(failure.code, failure.status, localizer(dashboardLocale(), key)));
}

function parsePositiveInt(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseLineageId(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseNonNegativeInt(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function serializeProfile(actor: DashboardActor) {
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

function canViewDashboardChannel(channel: GuildBasedChannel, member: GuildMember) {
  return channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel) === true;
}

function isDashboardTextChannel(channel: GuildBasedChannel) {
  return channel.isTextBased() && !channel.isThread();
}

function dashboardChannelIds(channels: Iterable<GuildBasedChannel>) {
  return new Set(
    Array.from(channels)
      .filter(isDashboardTextChannel)
      .map((channel) => channel.id),
  );
}

function serializeChannels(channels: Iterable<GuildBasedChannel>, member: GuildMember) {
  return Array.from(channels)
    .filter((channel) => isDashboardTextChannel(channel) && canViewDashboardChannel(channel, member))
    .map((channel) => {
      const parent = channel.parent;
      const visibleParent = parent && canViewDashboardChannel(parent, member) ? parent : null;
      return {
        id: channel.id,
        name: channel.name,
        type: channel.type,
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

async function requireActor(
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

async function requireGuildContext(
  context: Context,
  client: Client,
  core: TomoriDashboardCore,
  sessionStore: DashboardSessionStore,
  config: ReturnType<typeof getDashboardRuntimeConfig>,
  requireManage = false,
) {
  const actorResult = await requireActor(context, core, sessionStore, config);
  if (actorResult instanceof Response) return actorResult;
  if (context.req.method !== "GET") {
    const csrfError = requireMutationCsrf(context, actorResult.session);
    if (csrfError) return csrfError;
  }

  const guildId = context.req.param("guildId");
  if (!guildId) {
    return jsonError(
      context,
      new DashboardServiceError(
        "guild_required",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_a_server_is_required"),
      ),
    );
  }
  const access = await assertGuildAccess(actorResult.session, client, guildId, core, requireManage);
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

  return {
    ...actorResult,
    actor: { ...actorResult.actor, canManage: access.guild.canManage },
    snapshot,
    ...access,
  };
}

function requireMutationCsrf(context: Context, session: DashboardSession): Response | null {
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

export function createDashboardApp(client: Client) {
  const config = getDashboardRuntimeConfig(client);
  const sessions = new DashboardSessionStore();
  const core = new TomoriDashboardCore();
  const memories = new DashboardMemoryService(core);
  const lorebooks = new DashboardLorebookService();
  const providers = new DashboardProviderService(core);
  const personas = new DashboardPersonaService(core, client);
  const sprites = new DashboardSpriteService();
  const personaChat = new DashboardPersonaChatService(client);
  const settings = new DashboardSettingsService(core);
  const channelSettings = new DashboardChannelService(core);
  const site = new DashboardSiteService();
  const app = new Hono<DashboardEnv>();
  sessions.startCleanup();

  const requireSpotlightContext = async (context: Context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    const { discordGuild: guild, member } = result;
    const unavailable = () =>
      jsonError(
        context,
        new DashboardServiceError(
          "spotlight_guild_unavailable",
          403,
          localizer(dashboardLocale(), "general.dashboard.spotlight_guild_unavailable"),
        ),
      );
    return guild && member ? { ...result, guild, member } : unavailable();
  };

  const spotlightChannels = ({
    guild,
    member,
  }: Exclude<Awaited<ReturnType<typeof requireSpotlightContext>>, Response>) =>
    guild.channels.cache.filter(
      (channel) => channel.type === ChannelType.GuildText && canViewDashboardChannel(channel, member),
    );

  const requireModerationContext = async (context: Context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    const guild = result.discordGuild;
    if (!guild) {
      return jsonError(
        context,
        new DashboardServiceError(
          "moderation_admin_required",
          403,
          localizer(dashboardLocale(), "general.dashboard.moderation_admin_required"),
        ),
      );
    }
    return { guild, serverId: result.snapshot.serverId };
  };

  const requirePersonaManager = async (
    context: Context,
    allowDirectMessages: boolean,
    permission: bigint = PermissionFlagsBits.ManageGuild,
  ) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    if (result.guild.isDirectMessage && allowDirectMessages) return result;
    if (!result.member?.permissions.has(permission)) {
      const code =
        permission === PermissionFlagsBits.Administrator
          ? "persona_replace_admin_required"
          : "persona_manager_required";
      throw new DashboardServiceError(code, 403, localizer(dashboardLocale(), `general.dashboard.${code}`));
    }
    return result;
  };

  const requireProviderConnectionContext = (context: Context, scope: "server" | "personal") =>
    requireGuildContext(context, client, core, sessions, config, scope === "server");

  const requireServerBehaviorContext = async (context: Context, channelBound = false) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    if (result.guild.isDirectMessage && !channelBound) return { ...result, channels: [] };
    const { discordGuild: guild, member } = result;
    if (!guild || !member)
      throw new DashboardServiceError(
        "admin_required",
        403,
        localizer(dashboardLocale(), "general.dashboard.behavior_admin_required"),
      );
    const channels = channelBound
      ? serializeChannels(
          [...guild.channels.cache.values()].filter((channel) => channel.type === ChannelType.GuildText),
          member,
        )
      : [];
    return { ...result, channels };
  };

  const requireServerMemoryContext = async (context: Context) => {
    context.header("Cache-Control", "private, no-store");
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    if (result.guild.isDirectMessage) return { ...result, channels: [], selectableChannels: new Set<string>() };
    const { discordGuild: guild, member } = result;
    if (!guild || !member)
      throw new DashboardServiceError(
        "guild_forbidden",
        403,
        localizer(dashboardLocale(), "general.dashboard.server_memory_server_unavailable"),
      );
    const allowed = new Set(
      context.req.method === "DELETE" ? [] : await core.loadAllowedChannelIds(result.snapshot.serverId),
    );
    const channels =
      context.req.method === "DELETE"
        ? []
        : serializeChannels(guild.channels.cache.values(), member).filter(
            ({ id, type }) =>
              (type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement) &&
              (!allowed.size || allowed.has(id)),
          );
    return {
      ...result,
      channels,
      selectableChannels: new Set(channels.map(({ id }) => id)),
    };
  };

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

  app.get("/", (context) => context.redirect(BASE_PATH));
  app.get(BASE_PATH, (context) => context.html(renderDashboardHtml()));

  const requireSetupContext = async (
    context: Context,
    session: DashboardSession,
    target: SetupTarget,
    locale: string,
  ) => {
    const workspaceKey = target.guildId ?? session.user.id;
    const needsManage = target.kind === "server" || target.kind === "provider";
    let guild: Guild | null = null;
    let name = localizer(
      locale,
      target.kind === "personal" ? "general.dashboard.setup_account" : "general.dashboard.direct_messages",
    );
    if (target.guildId) {
      const shared = await assertGuildAccess(session, client, target.guildId, core, needsManage);
      guild = shared?.discordGuild ?? null;
      if (!shared || !guild)
        throw new DashboardServiceError(
          "setup_forbidden",
          403,
          localizer(
            locale,
            needsManage ? "commands.setup.wizard.permission_denied" : "general.dashboard.setup_forbidden",
          ),
        );
      if (await getCachedBlacklistStatusOrThrow(workspaceKey, session.user.id))
        throw new DashboardServiceError(
          "setup_forbidden",
          403,
          localizer(locale, "general.errors.blacklisted_description"),
        );
      name = shared.guild.name;
    }
    const actorResult = await requireActor(context, core, sessions, config);
    if (actorResult instanceof Response)
      throw new DashboardServiceError(
        "setup_unavailable",
        503,
        localizer(locale, "general.dashboard.setup_unavailable"),
      );
    const snapshot = initialSetup(target) ? null : await core.loadGuildSnapshot(workspaceKey);
    return {
      target,
      guild,
      workspaceKey,
      name,
      locale: resolveSupportedLocale(actorResult.actor.user.language_pref),
      actor: actorResult.actor,
      snapshot,
    };
  };

  app.get(DASHBOARD_SETUP_PATH, async (context) => {
    context.header("Cache-Control", "private, no-store");
    const target = parseSetupTarget(new URL(context.req.url).searchParams);
    if (!target) return context.notFound();
    const query = setupQuery(target);
    const session = getSession(context, config, sessions);
    if (!session) {
      const params = new URLSearchParams({ setup: query });
      return context.html(
        renderDashboardSetupNotice(
          dashboardLocale(),
          target,
          localizer(dashboardLocale(), "general.dashboard.setup_sign_in"),
          `${BASE_PATH}/login?${params}`,
        ),
      );
    }
    const locale = dashboardLocale();
    try {
      const setup = await requireSetupContext(context, session, target, locale);
      if (initialSetup(target)) {
        const health = await readSetupHealth(setup.workspaceKey);
        if (health === "already-setup") return context.redirect(setupDestination(target, setup.workspaceKey, true));
        if (health === "broken")
          return context.html(
            renderDashboardSetupNotice(locale, target, localizer(locale, "general.dashboard.setup_unavailable")),
            409,
          );
      }
      if (target.kind === "provider" && !setup.snapshot) {
        const firstSetup: SetupTarget = target.guildId ? { kind: "server", guildId: target.guildId } : { kind: "dm" };
        return context.redirect(`${DASHBOARD_SETUP_PATH}?${setupQuery(firstSetup)}`);
      }
      const options = await loadDashboardSetupOptions(setup);
      return context.html(renderDashboardSetup(locale, target, options, session.csrfToken, query));
    } catch (error) {
      if (!(error instanceof DashboardServiceError)) log.error("Dashboard setup could not be opened", error);
      const message =
        error instanceof DashboardServiceError
          ? error.message
          : localizer(locale, "general.dashboard.setup_unavailable");
      return context.html(
        renderDashboardSetupNotice(locale, target, message),
        error instanceof DashboardServiceError ? error.status : 500,
      );
    }
  });

  app.post(DASHBOARD_SETUP_API, bodyLimit({ maxSize: 16_384 }), async (context) => {
    context.header("Cache-Control", "private, no-store");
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
    const locale = dashboardLocale();
    try {
      const setup = await requireSetupContext(context, session, target, locale);
      const redirect = await finishDashboardSetup(setup, core, await context.req.json().catch(() => null));
      if (initialSetup(target)) session.guildCache = undefined;
      return context.json({ redirect });
    } catch (error) {
      if (error instanceof DashboardServiceError) return jsonError(context, error);
      log.error("Dashboard setup mutation failed", undefined, {
        metadata: { kind: target.kind, error: error instanceof Error ? error.name : "unknown" },
      });
      return jsonError(context, localizer(locale, "general.dashboard.setup_failed"));
    }
  });

  app.get(`${BASE_PATH}/api/site`, async (context) => {
    context.header("Cache-Control", "no-store");
    const entries = await site.list();
    const signedIn = getSession(context, config, sessions) !== null;
    return context.json({
      entries: entries
        .filter((entry) => entry.kind === "page" || entry.showOnLogin || signedIn)
        .map(({ id, kind, title, url, showOnLogin, showInSidebar }) => ({
          id,
          kind,
          title,
          url,
          showOnLogin,
          showInSidebar,
        })),
      copy: siteCopy(),
    });
  });
  app.get(`${BASE_PATH}/pages/:pageId`, async (context) => {
    context.header("Cache-Control", "no-store");
    const entries = await site.list();
    const copy = siteCopy();
    const page = entries.find((entry) => entry.kind === "page" && entry.id === context.req.param("pageId"));
    if (!page) return context.html(renderDashboardError(copy.missing), 404);
    const links = entries
      .filter((entry) => entry.kind === "page" || entry.showOnLogin)
      .map((entry) => {
        const href = entry.kind === "page" ? `${BASE_PATH}/pages/${entry.id}` : entry.url;
        const current = entry.id === page.id ? ' aria-current="page"' : "";
        return `<a href="${escapeHtml(href)}"${current}>${escapeHtml(entry.title)}</a>`;
      })
      .join("");
    return context.html(
      renderDashboardHtml(`<main class="app-main" data-public-page>
        <div class="stack" data-public-page-layout>
          <header class="banner compact">
            <div class="banner-info">
              <div class="row"><a class="button" href="${BASE_PATH}"><svg class="glyph" aria-hidden="true"><use href="${BASE_PATH}/assets/navigation-icons.svg#arrow-left"></use></svg>${escapeHtml(copy.back)}</a></div>
              <h1 id="public-page-title">${escapeHtml(page.title)}</h1>
            </div>
            <div class="banner-art" aria-hidden="true">
              <span class="sticker emblem"><img src="${BASE_PATH}/assets/tomori_companion_logo.svg" alt=""></span>
            </div>
          </header>
          <div class="stage">
            <article class="card" aria-labelledby="public-page-title"><div class="site-prose">${page.content}</div></article>
            <nav class="site-public-links" aria-label="${escapeHtml(copy.public_links)}">${links}</nav>
          </div>
        </div>
      </main>`),
    );
  });
  app.use(`${BASE_PATH}/api/site-admin/*`, async (context, next) => {
    const session = getSession(context, config, sessions);
    if (!session) return jsonError(context, new DashboardServiceError("auth_required", 401, siteCopy().forbidden));
    if (!config.globalAdminIds.includes(session.user.id))
      return jsonError(context, new DashboardServiceError("global_admin_required", 403, siteCopy().forbidden));
    if (context.req.method !== "GET") {
      const error = requireMutationCsrf(context, session);
      if (error) return error;
    }
    context.header("Cache-Control", "no-store");
    await next();
  });
  app.get(`${BASE_PATH}/api/site-admin/entries`, async (context) => context.json({ entries: await site.list(true) }));
  app.post(`${BASE_PATH}/api/site-admin/preview`, bodyLimit({ maxSize: 150_000 }), async (context) => {
    const parsed = z
      .object({ content: z.string().max(100_000) })
      .strict()
      .safeParse(await context.req.json());
    if (!parsed.success)
      return jsonError(context, new DashboardServiceError("invalid_site_entry", 422, siteCopy().invalid));
    return context.json({ content: cleanSiteHtml(parsed.data.content) });
  });
  app.put(`${BASE_PATH}/api/site-admin/entries/:id`, bodyLimit({ maxSize: 150_000 }), async (context) => {
    return context.json({ entry: await site.save(context.req.param("id"), await context.req.json()) });
  });
  app.delete(`${BASE_PATH}/api/site-admin/entries/:id`, async (context) => {
    await site.deleteLink(context.req.param("id"));
    return context.json({ success: true });
  });
  app.get(`${BASE_PATH}/assets/:assetName`, async (context) => {
    const assetName = context.req.param("assetName") as keyof typeof dashboardAssets;
    const asset = dashboardAssets[assetName];
    if (!asset) return context.notFound();
    const file = Bun.file(resolve(process.cwd(), asset.path));
    if (!(await file.exists())) return context.notFound();
    context.header("Content-Type", asset.contentType);
    context.header(
      "Cache-Control",
      assetName === "controls.js" ||
        assetName === "setup.js" ||
        assetName === "site.js" ||
        assetName === "ui-kit.css" ||
        assetName === "dashboard.css" ||
        assetName === "controls.css" ||
        assetName === "collection.css" ||
        assetName === "design.js" ||
        assetName === "fx.js" ||
        assetName === "app.js" ||
        assetName === "tool-trigger-test.js" ||
        assetName === "natural-nudges.js" ||
        assetName === "navigation-icons.svg"
        ? "no-cache"
        : "public, max-age=86400",
    );
    if (asset.contentType === "video/mp4") {
      const size = file.size;
      context.header("Accept-Ranges", "bytes");
      const bytes = /^bytes=(\d*)-(\d*)$/i.exec(context.req.header("Range") ?? "");
      if (bytes && (bytes[1] || bytes[2])) {
        const [, first, last] = bytes;
        const start = first ? Number(first) : Math.max(0, size - Number(last));
        const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
        if (start > end) {
          context.header("Content-Range", `bytes */${size}`);
          return context.body(null, 416);
        }
        context.header("Content-Range", `bytes ${start}-${end}/${size}`);
        context.header("Content-Length", String(end - start + 1));
        return context.body(file.slice(start, end + 1).stream(), 206);
      }
      context.header("Content-Length", String(size));
      return context.body(file.stream());
    }
    return context.body(await file.arrayBuffer());
  });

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
      const guilds = await getSharedGuilds(session, client, core);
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

  app.get(`${BASE_PATH}/api/guilds/:guildId/overview`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    context.header("Cache-Control", "private, no-store");
    const { discordGuild: cachedGuild, member } = result;
    const channels = cachedGuild && member ? serializeChannels(cachedGuild.channels.cache.values(), member) : [];
    const visibleChannelIds = new Set(channels.map((channel) => channel.id));
    const allowedChannelIds = await core.loadAllowedChannelIds(result.snapshot.serverId);
    const mainPersona = result.snapshot.rawPersonas[0];
    const canManageGuildPersonas = result.actor.canManage && !result.guild.isDirectMessage;

    return context.json({
      guild: result.guild,
      setupComplete: true,
      canManage: result.actor.canManage,
      canReplacePersona: result.actor.canManage && Boolean(member?.permissions.has(PermissionFlagsBits.Administrator)),
      profile: serializeProfile(result.actor),
      personas: result.actor.canManage
        ? result.snapshot.personas
        : result.snapshot.personas.map(
            ({ personaId, lineageId, nickname, isAlter, avatarUrl, triggerWords, attributes }) => ({
              personaId,
              lineageId,
              nickname,
              isAlter,
              avatarUrl,
              triggerWords,
              attributes: attributes.filter((attribute) => attribute.isPublic).slice(0, 1),
            }),
          ),
      personaGuildSettings: canManageGuildPersonas
        ? {
            attgMaxLength: PERSONA_ATTG_MAX_LENGTH,
            values: Object.fromEntries(
              result.snapshot.rawPersonas.map((persona) => [
                persona.persona_id,
                {
                  hasCharacterReference: Boolean(persona.char_ref_url),
                  attg: {
                    nai_attg_author: persona.nai_attg_author ?? "",
                    nai_attg_title: persona.nai_attg_title ?? "",
                    nai_attg_tags: persona.nai_attg_tags ?? "",
                    nai_attg_genre: persona.nai_attg_genre ?? "",
                    nai_attg_stars: persona.nai_attg_stars ?? null,
                  },
                },
              ]),
            ),
          }
        : null,
      personaNamingHabits: result.actor.canManage
        ? {
            values: Object.fromEntries(
              result.snapshot.rawPersonas.map((persona) => [persona.persona_id, persona.naming_config]),
            ),
            styles: ["neutral", ...addressingStyleSchema.options.filter((style) => style !== "neutral")].map(
              (value) => ({ value, label: localizer(dashboardLocale(), `commands.config.panel.style_${value}`) }),
            ),
            maxLength: PERSONA_NAMING_VALUE_MAX_LENGTH,
          }
        : null,
      personaNaming: {
        values: await core.loadPersonaNaming(result.actor.user.user_id, result.snapshot),
        maxLength: PERSONA_NAMING_VALUE_MAX_LENGTH,
        copy: {
          tab: localizer(dashboardLocale(), "general.dashboard.naming_tab"),
          title: localizer(dashboardLocale(), "general.dashboard.naming_title"),
          description: localizer(dashboardLocale(), "general.dashboard.naming_description"),
          nickname: localizer(dashboardLocale(), "general.dashboard.naming_nickname"),
          prefix: localizer(dashboardLocale(), "general.dashboard.naming_prefix"),
          suffix: localizer(dashboardLocale(), "general.dashboard.naming_suffix"),
          inherit: localizer(dashboardLocale(), "general.dashboard.naming_inherit"),
          custom: localizer(dashboardLocale(), "general.dashboard.naming_custom"),
          none: localizer(dashboardLocale(), "general.dashboard.naming_none"),
          hint: localizer(dashboardLocale(), "general.dashboard.naming_hint"),
          value: localizer(dashboardLocale(), "general.dashboard.naming_value"),
          save: localizer(dashboardLocale(), "general.dashboard.save"),
          reset: localizer(dashboardLocale(), "general.dashboard.reset_defaults"),
          saved: localizer(dashboardLocale(), "general.dashboard.naming_saved"),
          resetTitle: localizer(dashboardLocale(), "general.dashboard.naming_reset"),
          resetDetail: localizer(dashboardLocale(), "general.dashboard.naming_reset_detail"),
        },
      },
      channels,
      allowedChannelIds: allowedChannelIds.filter((id) => visibleChannelIds.has(id)),
      channelWhitelistActive: allowedChannelIds.length > 0,
      memoryPolicy: {
        personalMemoryUseEnabled: result.snapshot.config.personal_memories_enabled !== false,
        serverMemoryTeachingEnabled: result.snapshot.config.server_memteaching_enabled !== false,
        selfTeachingEnabled: result.snapshot.config.self_teaching_enabled !== false,
      },
      modelSummary: {
        text: mainPersona?.llm ? { provider: mainPersona.llm.llm_provider, name: mainPersona.llm.llm_codename } : null,
        vision: mainPersona?.vision_llm
          ? { provider: mainPersona.vision_llm.llm_provider, name: mainPersona.vision_llm.llm_codename }
          : null,
        fallbacks:
          mainPersona?.fallback_chain?.map((entry) =>
            entry.kind === "llm"
              ? { type: "model", label: `${entry.model.llm_provider}/${entry.model.llm_codename}` }
              : { type: "endpoint", label: entry.endpoint.label },
          ) ?? [],
      },
      settings: result.actor.canManage
        ? {
            catalog: getSettingsCatalog(),
            logitBias: {
              entries: serializeLogitBias(result.snapshot.config.llm_logit_biases ?? []),
              maxImportBytes: LOGIT_BIAS_IMPORT_BYTES,
            },
            stmCategories: {
              values: await core.loadStmCategories(result.snapshot.serverId),
              copy: {
                title: localizer(dashboardLocale(), "general.dashboard.stm_categories_title"),
                description: localizer(dashboardLocale(), "general.dashboard.stm_categories_description"),
                label: localizer(dashboardLocale(), "general.dashboard.stm_category_label"),
                categoryDescription: localizer(dashboardLocale(), "general.dashboard.stm_category_description"),
                hint: localizer(dashboardLocale(), "general.dashboard.stm_categories_hint"),
                warning: localizer(dashboardLocale(), "general.dashboard.stm_categories_warning"),
                confirm: localizer(dashboardLocale(), "general.dashboard.stm_categories_confirm"),
                save: localizer(dashboardLocale(), "general.dashboard.save"),
                reset: localizer(dashboardLocale(), "general.dashboard.reset_defaults"),
                saved: localizer(dashboardLocale(), "general.dashboard.stm_categories_saved"),
                resetTitle: localizer(dashboardLocale(), "general.dashboard.stm_categories_reset"),
                resetDetail: localizer(dashboardLocale(), "general.dashboard.stm_categories_reset_detail"),
              },
            },
            values: serializeSettingsValues({
              ...result.snapshot.config,
              ...(await core.loadStmSettings(result.snapshot.serverId)),
            }),
          }
        : null,
    });
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/stats`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    const requested = context.req.query("timeframe") ?? "all_time";
    if (!DASHBOARD_STATS_TIMEFRAMES.has(requested as DashboardStatsTimeframe)) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_timeframe",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_choose_a_valid_statistics_timeframe"),
        ),
      );
    }
    let range: { from: string; through: string } | undefined;
    if (requested === "custom") {
      const from = context.req.query("from") ?? "";
      const through = context.req.query("through") ?? "";
      const validDay = (day: string) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith("0000-")) return false;
        const parsed = new Date(`${day}T00:00:00.000Z`);
        return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
      };
      if (!validDay(from) || !validDay(through) || from > through || through > new Date().toISOString().slice(0, 10)) {
        return jsonError(
          context,
          new DashboardServiceError(
            "invalid_stats_range",
            400,
            localizer(dashboardLocale(), "general.dashboard.message_choose_a_valid_statistics_range"),
          ),
        );
      }
      range = { from, through };
    }
    try {
      return context.json({
        stats: await core.loadServerStats(result.snapshot, requested as DashboardStatsTimeframe, range),
      });
    } catch (error) {
      await log.error("Dashboard failed to load server statistics", error);
      return jsonError(
        context,
        localizer(dashboardLocale(), "general.dashboard.message_server_statistics_could_not_be_loaded"),
      );
    }
  });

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

  app.get(`${BASE_PATH}/api/guilds/:guildId/personal-spotlights`, async (context) => {
    const result = await requireSpotlightContext(context);
    if (result instanceof Response) return result;
    const channels = serializeChannels(spotlightChannels(result).values(), result.member);
    const spotlights = await listPersonalSpotlights(result.actor, result.snapshot);
    return context.json({ channels, spotlights });
  });

  app.put(`${BASE_PATH}/api/guilds/:guildId/personal-spotlights`, async (context) => {
    const result = await requireSpotlightContext(context);
    if (result instanceof Response) return result;
    const spotlight = await savePersonalSpotlight(
      result.actor,
      result.snapshot,
      new Set(spotlightChannels(result).keys()),
      await context.req.json().catch(() => null),
    );
    return context.json({ spotlight });
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/personal-spotlights/:channelId`, async (context) => {
    const result = await requireSpotlightContext(context);
    if (result instanceof Response) return result;
    await removePersonalSpotlight(result.actor, result.snapshot, context.req.param("channelId"));
    return context.json({ deleted: true });
  });

  const moderationPath = `${BASE_PATH}/api/guilds/:guildId/moderation`;
  app.get(moderationPath, async (context) => {
    const access = await requireModerationContext(context);
    if (access instanceof Response) return access;
    return context.json(await listModerationSettings(access.guild, access.serverId));
  });

  app.get(`${moderationPath}/members`, async (context) => {
    const access = await requireModerationContext(context);
    if (access instanceof Response) return access;
    const query = context.req.query("q")?.trim() ?? "";
    if (query.length < 2 || query.length > 100) {
      throw new DashboardServiceError(
        "moderation_invalid",
        422,
        localizer(dashboardLocale(), "general.dashboard.moderation_invalid"),
      );
    }
    const exact = /^\d{17,20}$/.test(query);
    const members = exact
      ? [await fetchDashboardGuildMember(access.guild, query)]
      : [...(await access.guild.members.search({ query, limit: 15 })).values()];
    return context.json({
      members: members.flatMap((member) =>
        member && !member.user.bot ? [{ id: member.id, name: member.displayName, username: member.user.username }] : [],
      ),
    });
  });

  app.patch(moderationPath, async (context) => {
    const access = await requireModerationContext(context);
    if (access instanceof Response) return access;
    const { guild, serverId } = access;
    return context.json(
      await updateModerationSettings(guild.id, serverId, await context.req.json().catch(() => null), {
        hasRole: async (id) => {
          try {
            return (await guild.roles.fetch(id, { force: true }))?.guild.id === guild.id;
          } catch (error) {
            if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownRole) return false;
            throw error;
          }
        },
        findMember: async (id) => (await fetchDashboardGuildMember(guild, id))?.user ?? null,
      }),
    );
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/memories/personal`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    const lineageId = parseLineageId(context.req.query("lineageId"));
    if (lineageId === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_lineage",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory_scope"),
        ),
      );
    }
    try {
      return context.json(await memories.listPersonal(result.actor, result.snapshot, lineageId));
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_memories_failed"),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/memories/personal`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    try {
      const input = memories.parseMutation(await context.req.json().catch(() => null));
      return context.json({ memory: await memories.addPersonal(result.actor, result.snapshot, input) }, 201);
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_memory_save_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/memories/personal/:memoryId`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    const memoryId = parsePositiveInt(context.req.param("memoryId"));
    if (!memoryId)
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_memory_id",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory"),
        ),
      );
    try {
      const input = memories.parseMutation(await context.req.json().catch(() => null));
      return context.json({ memory: await memories.updatePersonal(result.actor, result.snapshot, memoryId, input) });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_memory_update_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/memories/personal/:memoryId`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    const memoryId = parsePositiveInt(context.req.param("memoryId"));
    const lineageId = parseLineageId(context.req.query("lineageId"));
    if (!memoryId || lineageId === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_memory_id",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory"),
        ),
      );
    }
    try {
      await memories.removePersonal(result.actor, result.snapshot, memoryId, lineageId);
      return context.json({ deleted: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_memory_delete_failed"),
      );
    }
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/memories/server`, async (context) => {
    const result = await requireServerMemoryContext(context);
    if (result instanceof Response) return result;
    const lineageId = parseLineageId(context.req.query("lineageId"));
    if (lineageId === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_lineage",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory_scope"),
        ),
      );
    }
    try {
      return context.json({
        ...(await memories.listServer(result.actor, result.snapshot, lineageId, result.selectableChannels)),
        channels: result.channels,
      });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_memories_failed"),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/memories/server`, async (context) => {
    const result = await requireServerMemoryContext(context);
    if (result instanceof Response) return result;
    try {
      const input = memories.parseMutation(await context.req.json().catch(() => null), "server");
      return context.json(
        { memory: await memories.addServer(result.actor, result.snapshot, input, result.selectableChannels) },
        201,
      );
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_memory_save_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/memories/server/:memoryId`, async (context) => {
    const result = await requireServerMemoryContext(context);
    if (result instanceof Response) return result;
    const memoryId = parsePositiveInt(context.req.param("memoryId"));
    if (!memoryId)
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_memory_id",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory"),
        ),
      );
    try {
      const input = memories.parseMutation(await context.req.json().catch(() => null), "server");
      return context.json({
        memory: await memories.updateServer(result.actor, result.snapshot, memoryId, input, result.selectableChannels),
      });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_memory_update_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/memories/server/:memoryId`, async (context) => {
    const result = await requireServerMemoryContext(context);
    if (result instanceof Response) return result;
    const memoryId = parsePositiveInt(context.req.param("memoryId"));
    const lineageId = parseLineageId(context.req.query("lineageId"));
    if (!memoryId || lineageId === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_memory_id",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory"),
        ),
      );
    }
    try {
      await memories.removeServer(result.actor, result.snapshot, memoryId, lineageId);
      return context.json({ deleted: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_memory_delete_failed"),
      );
    }
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/memories/export`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    const lineageId = parseLineageId(context.req.query("lineageId"));
    const kind = context.req.query("kind") === "server" ? "server" : "personal";
    if (lineageId === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_lineage",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory_scope"),
        ),
      );
    }
    if (kind === "server") {
      return jsonError(
        context,
        new DashboardServiceError(
          "server_memory_transfer_unavailable",
          409,
          localizer(dashboardLocale(), "general.dashboard.message_server_memory_transfer_is_unavailable_in_the"),
        ),
      );
    }
    try {
      const payload = await memories.listPersonal(result.actor, result.snapshot, lineageId);
      return context.json({
        format: "tomoribot-dashboard-memory-v2",
        exportedAt: new Date().toISOString(),
        guildId: result.guild.id,
        kind,
        lineageId,
        memories: payload.memories.map((memory) => ({ content: memory.content, tags: memory.tags })),
      });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_memory_export_failed"),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/memories/import`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    const parsed = memoryImportSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_import",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory_import_file"),
        ),
      );
    }
    try {
      if (parsed.data.kind === "personal") {
        return context.json(
          await memories.importPersonal(result.actor, result.snapshot, parsed.data.lineageId, parsed.data.memories),
        );
      }
      await memories.assertCanAdd(result.actor, result.snapshot, parsed.data.lineageId, "server");
    } catch (error) {
      if (!(error instanceof DashboardServiceError)) {
        await log.error("Dashboard memory import authorization failed", error, undefined, { persist: false });
      }
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_memory_import_failed"),
      );
    }
    return jsonError(
      context,
      new DashboardServiceError(
        "server_memory_transfer_unavailable",
        409,
        localizer(dashboardLocale(), "general.dashboard.message_server_memory_transfer_is_unavailable_in_the"),
      ),
    );
  });

  const lorebookRoot = `${BASE_PATH}/api/guilds/:guildId/lorebooks`;
  app.use(
    `${lorebookRoot}/import`,
    bodyLimit({
      maxSize: 2 * 1024 * 1024,
      onError: (context) =>
        lorebookError(
          context,
          new DashboardServiceError(
            "lorebook_too_large",
            413,
            localizer(dashboardLocale(), "general.dashboard.message_lorebook_import_is_too_large"),
          ),
        ),
    }),
  );

  app.get(lorebookRoot, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    const raw = context.req.query("lineageId");
    const book = context.req.query("bookId");
    if (!raw || !/^\d+$/.test(raw) || (book !== undefined && !/^[1-9]\d*$/.test(book)))
      return lorebookError(
        context,
        new DashboardServiceError(
          "invalid_lorebook",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_lorebook_scope"),
        ),
      );
    try {
      return context.json(
        await lorebooks.list(result.snapshot, Number(raw), book === undefined ? undefined : Number(book)),
      );
    } catch (error) {
      if (!(error instanceof DashboardServiceError))
        await log.error("Dashboard lorebook load failed", error, undefined, { persist: false });
      return lorebookError(context, error);
    }
  });

  app.get(`${lorebookRoot}/export`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    const raw = context.req.query("lineageId");
    const book = context.req.query("bookId");
    if (!raw || !/^\d+$/.test(raw) || (book !== undefined && !/^[1-9]\d*$/.test(book)))
      return lorebookError(
        context,
        new DashboardServiceError(
          "invalid_lorebook",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_lorebook_scope"),
        ),
      );
    try {
      return context.json(
        await lorebooks.export(result.snapshot, Number(raw), book === undefined ? undefined : Number(book)),
      );
    } catch (error) {
      if (!(error instanceof DashboardServiceError))
        await log.error("Dashboard lorebook export failed", error, undefined, { persist: false });
      return lorebookError(context, error);
    }
  });

  app.on(
    ["POST", "PATCH", "DELETE"],
    [
      `${lorebookRoot}/books`,
      `${lorebookRoot}/books/:bookId`,
      `${lorebookRoot}/entries`,
      `${lorebookRoot}/entries/:entryId`,
      `${lorebookRoot}/entries/:entryId/activation`,
      `${lorebookRoot}/entries/:entryId/flags`,
      `${lorebookRoot}/entries/:entryId/content`,
      `${lorebookRoot}/entries/:entryId/keys`,
      `${lorebookRoot}/entries/:entryId/channels`,
      `${lorebookRoot}/import`,
    ],
    async (context) => {
      const result = await requireGuildContext(context, client, core, sessions, config, true);
      if (result instanceof Response) return result;
      const path = context.req.path;
      const method = context.req.method;
      const rawBook = context.req.param("bookId");
      const rawEntry = context.req.param("entryId");
      if ((rawBook && !/^[1-9]\d*$/.test(rawBook)) || (rawEntry && !/^[1-9]\d*$/.test(rawEntry)))
        return lorebookError(
          context,
          new DashboardServiceError(
            "invalid_lorebook",
            422,
            localizer(dashboardLocale(), "general.dashboard.message_invalid_lorebook_request"),
          ),
        );
      const allowed = new Set(client.guilds.cache.get(result.guild.id)?.channels.cache.keys() ?? []);
      try {
        if (path.endsWith("/import") && method === "POST")
          return context.json(
            await lorebooks.transfer(
              result.actor,
              result.snapshot,
              await context.req.json().catch(() => null),
              allowed,
            ),
          );
        if (path.endsWith("/books") && method === "POST")
          return context.json(
            await lorebooks.book(
              result.actor,
              result.snapshot,
              null,
              "create",
              await context.req.json().catch(() => null),
              allowed,
            ),
          );
        if (rawBook && (method === "PATCH" || method === "DELETE"))
          return context.json(
            await lorebooks.book(
              result.actor,
              result.snapshot,
              Number(rawBook),
              method === "PATCH" ? "edit" : "delete",
              method === "PATCH" ? await context.req.json().catch(() => null) : null,
              allowed,
            ),
          );
        if (path.endsWith("/entries") && method === "POST")
          return context.json(
            await lorebooks.entry(
              result.actor,
              result.snapshot,
              null,
              "add",
              await context.req.json().catch(() => null),
              allowed,
            ),
          );
        if (
          rawEntry &&
          (method === "PATCH" ||
            (method === "DELETE" &&
              !path.endsWith("/activation") &&
              !path.endsWith("/flags") &&
              !path.endsWith("/content") &&
              !path.endsWith("/keys") &&
              !path.endsWith("/channels")))
        ) {
          const raw = context.req.query("lineageId");
          const book = context.req.query("bookId");
          const payload =
            method === "DELETE"
              ? raw && /^\d+$/.test(raw) && (!book || /^[1-9]\d*$/.test(book))
                ? { lineageId: Number(raw), ...(book ? { bookId: Number(book) } : {}) }
                : null
              : await context.req.json().catch(() => null);
          const action =
            method === "DELETE"
              ? "delete"
              : path.endsWith("/activation")
                ? "activation"
                : path.endsWith("/flags")
                  ? "flags"
                  : path.endsWith("/content")
                    ? "content"
                    : path.endsWith("/keys")
                      ? "keys"
                      : path.endsWith("/channels")
                        ? "channels"
                        : "edit";
          return context.json(
            await lorebooks.entry(result.actor, result.snapshot, Number(rawEntry), action, payload, allowed),
          );
        }
        return context.notFound();
      } catch (error) {
        if (!(error instanceof DashboardServiceError))
          await log.error("Dashboard lorebook update failed", error, undefined, { persist: false });
        return lorebookError(context, error);
      }
    },
  );

  app.get(`${BASE_PATH}/api/guilds/:guildId/channel-settings`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    const ids = [...new Set(context.req.queries("channelId") ?? [])];
    const available = dashboardChannelIds(client.guilds.cache.get(result.guild.id)?.channels.cache.values() ?? []);
    if (ids.length > 500 || ids.some((id) => !available.has(id)))
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_channel_settings",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_channel_settings"),
        ),
      );
    try {
      return context.json({
        ...(await channelSettings.load(result.snapshot, ids)),
        availableChannelIds: [...available],
      });
    } catch (error) {
      await log.error("Dashboard channel settings load failed", error, undefined, { persist: false });
      return jsonError(
        context,
        localizer(dashboardLocale(), "general.dashboard.message_channel_settings_could_not_be_loaded"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/channel-settings`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    const available = dashboardChannelIds(client.guilds.cache.get(result.guild.id)?.channels.cache.values() ?? []);
    try {
      return context.json(
        await channelSettings.patch(result.snapshot, await context.req.json().catch(() => null), available),
      );
    } catch (error) {
      if (!(error instanceof DashboardServiceError))
        await log.error("Dashboard channel settings save failed", error, undefined, { persist: false });
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_channel_settings_could_not_be_saved"),
      );
    }
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/providers/personal`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config);
    if (result instanceof Response) return result;
    try {
      return context.json(await providers.loadPersonalWorkspace(result.actor, result.snapshot));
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    try {
      return context.json(await providers.loadServerWorkspace(result.snapshot));
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_providers_failed"),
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config);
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
    const result = await requireGuildContext(context, client, core, sessions, config);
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
    const result = await requireGuildContext(context, client, core, sessions, config);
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
    const result = await requireGuildContext(context, client, core, sessions, config);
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
    const result = await requireGuildContext(context, client, core, sessions, config, scope === "server");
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
    const result = await requireGuildContext(context, client, core, sessions, config, scope === "server");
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
    const result = await requireGuildContext(context, client, core, sessions, config, scope === "server");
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
    const result = await requireGuildContext(context, client, core, sessions, config, scope === "server");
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, false);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    await setAdvancedServerModel(result.snapshot, await context.req.json().catch(() => null));
    return context.json({ saved: true });
  });

  const logitBiasPath = `${BASE_PATH}/api/guilds/:guildId/settings/logit-bias`;
  app.post(logitBiasPath, bodyLimit({ maxSize: LOGIT_BIAS_IMPORT_BYTES + 1024 }), async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    const entries = await saveServerLogitBias(result.snapshot, await context.req.json().catch(() => null));
    return context.json({ entries });
  });

  app.delete(`${logitBiasPath}/:id`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    const entries = await removeServerLogitBias(result.snapshot, context.req.param("id"));
    return context.json({ entries });
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/providers/server/models`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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

  app.put(`${BASE_PATH}/api/guilds/:guildId/stm/categories`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config);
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
    const result = await requirePersonaManager(context, true);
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
  const requireManagedPersona = async (context: Context, allowDirectMessages = false) => {
    const result = await requirePersonaManager(context, allowDirectMessages);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId)
      throw new DashboardServiceError(
        "persona_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.naming_persona_missing"),
      );
    context.header("Cache-Control", "no-store");
    return { snapshot: result.snapshot, personaId };
  };

  app.get(`${personaPath}/export`, async (context) => {
    const result = await requireManagedPersona(context, true);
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
    const result = await requireManagedPersona(context);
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
      const result = await requireManagedPersona(context);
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
    const result = await requireManagedPersona(context);
    if (result instanceof Response) return result;
    return context.json(
      await personas.updateAttg(result.snapshot, result.personaId, await context.req.json().catch(() => null)),
    );
  });

  app.get(`${personaPath}/voice`, async (context) => {
    const result = await requireManagedPersona(context, true);
    if (result instanceof Response) return result;
    return context.json(await personas.loadVoiceSettings(result.snapshot, result.personaId));
  });

  app.patch(`${personaPath}/voice`, async (context) => {
    const result = await requireManagedPersona(context, true);
    if (result instanceof Response) return result;
    await personas.updateVoiceSettings(result.snapshot, result.personaId, await context.req.json().catch(() => null));
    return context.json({ saved: true });
  });

  app.get(`${personaPath}/preset`, async (context) => {
    const result = await requireManagedPersona(context);
    if (result instanceof Response) return result;
    return context.json(await personas.loadPresetIdentity(result.snapshot, result.personaId));
  });

  app.post(`${personaPath}/preset/resync`, async (context) => {
    const result = await requireManagedPersona(context);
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
    const result = await requirePersonaManager(context, false);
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
    const result = await requirePersonaManager(context, false);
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

  app.get(`${BASE_PATH}/api/guilds/:guildId/settings/response-drafting`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    return context.json(await core.loadDraftingSelections(result.snapshot));
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/settings/response-drafting`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    await settings.setDraftingSelection(result.snapshot, await context.req.json().catch(() => null));
    return context.json({ saved: true });
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/settings/system-prompt-presets`, async (context) => {
    const result = await requireServerBehaviorContext(context);
    if (result instanceof Response) return result;
    return context.json(await loadSystemPromptChoices(result.snapshot));
  });

  app.on(["GET", "PATCH"], `${BASE_PATH}/api/guilds/:guildId/settings/tool-triggers`, async (context) => {
    const result = await requireServerBehaviorContext(context);
    if (result instanceof Response) return result;
    const targets =
      context.req.method === "GET"
        ? loadToolTriggers(result.snapshot)
        : await updateToolTriggers(result.snapshot, await context.req.json().catch(() => null));
    return context.json({ targets, maxPerTarget: MAX_TOOL_TRIGGERS_PER_TARGET });
  });

  const naturalNudgesPath = `${BASE_PATH}/api/guilds/:guildId/natural-nudges`;
  app.on(["GET", "PATCH"], `${personaPath}/nudges`, async (context) => {
    const result = await requireManagedPersona(context);
    if (result instanceof Response) return result;
    const { snapshot, personaId } = result;
    if (context.req.method === "PATCH")
      return context.json(await updatePersonaNudges(snapshot, personaId, await context.req.json().catch(() => null)));
    return context.json(await loadPersonaNudges(snapshot, personaId));
  });

  app.on(["GET", "PATCH"], naturalNudgesPath, async (context) => {
    const result = await requireServerBehaviorContext(context, true);
    if (result instanceof Response) return result;
    context.header("Cache-Control", "private, no-store");
    const ids = new Set(result.channels.map(({ id }) => id));
    if (context.req.method === "PATCH") {
      await updateNaturalNudgeSettings(result.snapshot, ids, await context.req.json().catch(() => null));
      return context.json(await loadNaturalNudgeSettings(result.snapshot, ids));
    }
    const guild = client.guilds.cache.get(result.guild.id);
    const channelChoices = result.channels.map((channel) => {
      const source = guild?.channels.cache.get(channel.id);
      return { ...channel, topic: source?.type === ChannelType.GuildText ? source.topic : null };
    });
    return context.json({
      ...(await loadNaturalNudgeSettings(result.snapshot, ids)),
      copy: loadNaturalNudgeCopy(),
      channelChoices,
    });
  });

  app.on(["GET", "PATCH"], `${naturalNudgesPath}/studio`, async (context) => {
    const result = await requirePersonaManager(context, false);
    if (result instanceof Response) return result;
    context.header("Cache-Control", "private, no-store");
    if (context.req.method === "PATCH")
      return context.json(await updateNaturalNudgeStudio(result.snapshot, await context.req.json().catch(() => null)));
    return context.json(
      await loadNaturalNudgeStudio(result.snapshot, parseNudgeCategory(context.req.query("category"))),
    );
  });

  const randomTriggerPath = `${BASE_PATH}/api/guilds/:guildId/settings/random-triggers`;
  app.on(["GET", "POST"], randomTriggerPath, async (context) => {
    const result = await requireServerBehaviorContext(context, true);
    if (result instanceof Response) return result;
    const ids = new Set(result.channels.map(({ id }) => id));
    if (context.req.method === "GET")
      return context.json({ channels: result.channels, triggers: await loadRandomTriggers(result.snapshot, ids) });
    const allowed = await core.loadAllowedChannelIds(result.snapshot.serverId);
    const candidates = allowed.length ? new Set(allowed.filter((id) => ids.has(id))) : ids;
    await saveRandomTrigger(result.snapshot, candidates, await context.req.json().catch(() => null));
    return context.json({ saved: true }, 201);
  });

  app.on(["PATCH", "DELETE"], `${randomTriggerPath}/:triggerId`, async (context) => {
    const result = await requireServerBehaviorContext(context, true);
    if (result instanceof Response) return result;
    const triggerId = parsePositiveInt(context.req.param("triggerId"));
    if (triggerId === null)
      throw new DashboardServiceError(
        "random_schedule_missing",
        404,
        localizer(dashboardLocale(), "general.dashboard.random_schedule_missing"),
      );
    const ids = new Set(result.channels.map(({ id }) => id));
    if (context.req.method === "DELETE") await removeRandomTrigger(result.snapshot, ids, triggerId);
    else await saveRandomTrigger(result.snapshot, ids, await context.req.json().catch(() => null), triggerId);
    return context.json({ saved: true });
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/settings/:sectionId`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    const sectionId = context.req.param("sectionId");
    if (!isSettingsSectionId(sectionId)) {
      return jsonError(
        context,
        new DashboardServiceError(
          "settings_section_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_settings_section_not_found"),
        ),
      );
    }
    const cachedGuild = client.guilds.cache.get(result.guild.id);
    const validChannelIds = new Set(cachedGuild?.channels.cache.keys() ?? []);
    try {
      const updated = await settings.updateSettings(
        result.snapshot,
        sectionId,
        await context.req.json().catch(() => null),
        validChannelIds,
      );
      return context.json({
        sectionId,
        values: serializeSettingsValues(updated as unknown as Record<string, unknown>)[sectionId],
      });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_settings_update_failed"),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/personas`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
      const created = await personas.create(
        result.snapshot,
        guild,
        result.actor.discordId,
        await context.req.json().catch(() => null),
      );
      const snapshot = await core.loadGuildSnapshot(result.guild.id);
      return context.json(
        {
          persona: snapshot?.personas.find((persona) => persona.personaId === created.personaId) ?? null,
        },
        201,
      );
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_persona_creation_failed"),
      );
    }
  });

  const mainReplacementPath = `${BASE_PATH}/api/guilds/:guildId/personas/main/replacement`;
  app.get(mainReplacementPath, async (context) => {
    const result = await requirePersonaManager(context, true);
    if (result instanceof Response) return result;
    context.header("Cache-Control", "private, no-store");
    return context.json({ presets: await personas.listOfficialPresets(result.actor.user.language_pref) });
  });
  app.on(
    ["POST", "PUT"],
    mainReplacementPath,
    bodyLimit({ maxSize: PERSONA_IMPORT_MAX_BYTES + 65536 }),
    async (context) => {
      const result = await requirePersonaManager(context, true);
      if (result instanceof Response) return result;
      const { revision, ...selection } = await context.req.parseBody();
      const locale = result.actor.user.language_pref;
      context.header("Cache-Control", "private, no-store");
      if (context.req.method === "POST") {
        return context.json(await personas.previewMainReplacement(result.snapshot, locale, selection));
      }
      return context.json(
        await personas.replaceMainPersona(
          result.guild.id,
          Boolean(result.guild.isDirectMessage),
          result.actor.discordId,
          locale,
          selection,
          revision,
        ),
      );
    },
  );

  app.on(
    ["POST", "PUT"],
    `${BASE_PATH}/api/guilds/:guildId/personas/:personaId/replacement`,
    bodyLimit({ maxSize: PERSONA_IMPORT_MAX_BYTES + 65536 }),
    async (context) => {
      const result = await requirePersonaManager(context, false, PermissionFlagsBits.Administrator);
      if (result instanceof Response) return result;
      const personaId = parsePositiveInt(context.req.param("personaId"));
      if (!personaId)
        throw new DashboardServiceError(
          "invalid_persona",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_persona"),
        );
      const { revision, ...selection } = await context.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      const locale = result.actor.user.language_pref;
      context.header("Cache-Control", "private, no-store");
      if (context.req.method === "POST") {
        return context.json(await personas.previewCharacterReplacement(result.snapshot, personaId, locale, selection));
      }
      return context.json(
        await personas.replaceCharacter(
          result.guild.id,
          personaId,
          result.actor.discordId,
          locale,
          selection,
          revision,
        ),
      );
    },
  );

  const personaPresetsPath = `${BASE_PATH}/api/guilds/:guildId/personas/presets`;
  app.get(personaPresetsPath, async (context) => {
    const result = await requirePersonaManager(context, false);
    if (result instanceof Response) return result;
    context.header("Cache-Control", "private, no-store");
    return context.json({ presets: await personas.listOfficialPresets(result.actor.user.language_pref) });
  });
  app.post(personaPresetsPath, bodyLimit({ maxSize: 1024 }), async (context) => {
    const result = await requirePersonaManager(context, false);
    if (result instanceof Response) return result;
    const added = await personas.addOfficialPreset(
      result.snapshot,
      result.actor.discordId,
      result.actor.user.language_pref,
      await context.req.json().catch(() => null),
    );
    return context.json(added, 201);
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/personas/import`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
      const body = await context.req.parseBody();
      const file = body.file;
      if (!(file instanceof File)) {
        return jsonError(
          context,
          new DashboardServiceError(
            "persona_file_required",
            422,
            localizer(dashboardLocale(), "general.dashboard.message_choose_a_persona_file"),
          ),
        );
      }
      const identityMode = body.identityMode === "preserve" ? "preserve" : "fork";
      const imported = await personas.import(result.snapshot, guild, result.actor.discordId, file, identityMode);
      const snapshot = await core.loadGuildSnapshot(result.guild.id);
      return context.json(
        {
          persona: snapshot?.personas.find((persona) => persona.personaId === imported.personaId) ?? null,
        },
        201,
      );
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_persona_import_failed"),
      );
    }
  });

  const spriteRoot = `${BASE_PATH}/api/guilds/:guildId/personas/:personaId/sprites`;
  const spriteGuard: MiddlewareHandler<DashboardEnv> = async (context, next) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId) return context.notFound();
    sprites.persona(result.snapshot, personaId);
    context.set("spriteContext", { snapshot: result.snapshot, personaId, actorDiscordId: result.actor.discordId });
    context.header("Cache-Control", "private, no-store");
    await next();
  };
  app.use(`${spriteRoot}/*`, spriteGuard);
  const spriteBodyLimit = bodyLimit({
    maxSize: SPRITE_UPLOAD_MAX_BYTES + 64 * 1024,
    onError: (context) =>
      jsonError(
        context,
        new DashboardServiceError(
          "sprite_size",
          413,
          localizer(dashboardLocale(), "general.dashboard.sprite_errors.size"),
        ),
      ),
  });
  app.use(`${spriteRoot}/*`, spriteBodyLimit);
  app.get(spriteRoot, async (context) => {
    const { snapshot, personaId } = context.get("spriteContext");
    return context.json(await sprites.list(snapshot, personaId));
  });
  app.on(["POST", "PUT"], spriteRoot, async (context) => {
    const { snapshot, personaId } = context.get("spriteContext");
    const key = context.req.method === "PUT" ? context.req.query("key") : null;
    if (key === undefined || key === "") return context.notFound();
    return context.json(await sprites.save(snapshot, personaId, key, await context.req.parseBody({ all: true })));
  });
  app.delete(spriteRoot, async (context) => {
    const { snapshot, personaId } = context.get("spriteContext");
    const key = context.req.query("key");
    if (!key) return context.notFound();
    return context.json(await sprites.remove(snapshot, personaId, key));
  });
  app.post(`${spriteRoot}/import`, async (context) => {
    const { snapshot, personaId, actorDiscordId } = context.get("spriteContext");
    const body = await context.req.parseBody({ all: true });
    return context.json(await sprites.import(snapshot, personaId, actorDiscordId, body.file));
  });
  app.get(`${spriteRoot}/export`, async (context) => {
    const { snapshot, personaId } = context.get("spriteContext");
    const result = await sprites.export(snapshot, personaId);
    const [download] = result.files;
    let filename = download.filename;
    let buffer = download.buffer;
    if (result.files.length > 1) {
      const archive = new JSZip();
      for (const file of result.files) {
        archive.file(file.filename, file.buffer, { compression: "STORE" });
      }
      filename = "sprites-export.zip";
      buffer = await archive.generateAsync({ type: "nodebuffer", compression: "STORE" });
    }
    context.header("Content-Type", "application/zip");
    context.header("Content-Disposition", `attachment; filename="${filename}"`);
    context.header("X-Sprite-Skipped", String(result.skippedCount));
    return context.body(new Uint8Array(buffer));
  });
  app.get(`${spriteRoot}/image`, async (context) => {
    const { snapshot, personaId } = context.get("spriteContext");
    const key = context.req.query("key");
    if (!key) return context.notFound();
    context.header("Content-Type", "image/png");
    return context.body(new Uint8Array(await sprites.image(snapshot, personaId, key)));
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/personas/:personaId/text-model`, async (context) => {
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const result = await requireGuildContext(context, client, core, sessions, config, true);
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
    const guildId = context.req.param("guildId");
    if (!guildId) return context.notFound();
    if (!(await assertGuildAccess(session, client, guildId, core))) {
      return jsonError(
        context,
        new DashboardServiceError(
          "guild_forbidden",
          403,
          localizer(dashboardLocale(), "general.dashboard.server_memory_server_unavailable"),
        ),
      );
    }
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId) return context.notFound();
    const snapshot = await core.loadGuildSnapshot(guildId);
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

  app.onError(async (error, context) => {
    if (error instanceof DashboardServiceError) return jsonError(context, error);
    await log.error("Unhandled dashboard request error", error);
    return jsonError(context, localizer(dashboardLocale(), "general.dashboard.message_dashboard_request_failed"));
  });

  return { app, config };
}

export function startSettingsWebsite(client: Client): void {
  const config = getDashboardRuntimeConfig(client);
  if (!config.enabled) {
    log.info("Settings dashboard disabled (set WEB_SETTINGS_ENABLED=true to enable)");
    return;
  }
  if (!config.sessionSecret) {
    log.warn("Settings dashboard disabled: WEB_SETTINGS_SESSION_SECRET or CRYPTO_SECRET is required");
    return;
  }
  if (runningServer) {
    log.warn("Settings dashboard is already running");
    return;
  }

  const { app } = createDashboardApp(client);
  try {
    runningServer = Bun.serve({
      hostname: config.host,
      port: config.port,
      fetch: app.fetch,
    });
    log.success(`Settings dashboard listening at ${config.publicUrl}${BASE_PATH}`);
  } catch (error) {
    log.error("Failed to start settings dashboard", error);
  }
}
