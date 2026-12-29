import { checkDashboardWork, dashboardSignal } from "./cluster";
import { localizer } from "@/utils/text/localizer";
import { dashboardLocale } from "./locale";
import type { BaseGuildTextChannel, Client, Guild, Message, MessageCreateOptions } from "discord.js";
import { z } from "zod";
import { humanizerSettingsFromDegree } from "@/constants/humanizer";
import { buildContext } from "@/utils/text/context/builder";
import type { SimplifiedMessageForContext } from "@/utils/text/context/types";
import { prepareParticipantContext } from "@/utils/text/participants/preparation";
import { applyPersonalProviderSelectionsToTomoriState } from "@/utils/provider/personalProviderRuntime";
import { getProviderForTomori } from "@/utils/provider/providerFactory";
import { selectApiKey } from "@/utils/security/keyRotation";
import { decryptApiKey } from "@/utils/security/crypto";
import { resolveEffectiveUserNaming } from "@/utils/text/userNaming";
import { userNamingRepository, userPersonaNamingPairKey } from "@/utils/db/repositories/UserNamingRepository";
import { llmProviderRepo } from "@/utils/db/repositories";
import { withSavedProviderConfig } from "@/utils/provider/savedProviderConfig";
import type { TomoriState } from "@/types/db/schema";
import type { StreamingContext } from "@/types/tool/interfaces";
import type { PendingResponsePresentation } from "@/types/stream/pendingResponse";
import { formatRenderModifierWebhookName } from "@/utils/discord/renderModifierParser";
import { normalizePersonaSpriteKey } from "@/utils/persona/sprites";
import { DashboardServiceError } from "./errors";
import type { DashboardActor, DashboardGuildSnapshot } from "./types";

const testChatSchema = z
  .object({
    personaId: z.number().int().positive(),
    messages: z
      .array(
        z.discriminatedUnion("role", [
          z.object({ role: z.literal("user"), content: z.string().trim().min(1).max(4_000) }).strict(),
          z.object({ role: z.literal("assistant"), content: z.string().trim().min(1).max(1_048_576) }).strict(),
        ]),
      )
      .min(1)
      .max(24),
  })
  .strict()
  .refine((value) => value.messages.at(-1)?.role === "user", {
    error: () => localizer(dashboardLocale(), "general.dashboard.message_the_last_test_chat_message_must_come"),
  });

const activeChats = new Set<string>();

function buildPresentation(parts: PendingResponsePresentation[], snapshot: DashboardGuildSnapshot) {
  const segments: Array<{
    content: string;
    sprite: { name: string; identity: boolean; imageUrl: string; displayName: string } | null;
  }> = [];
  for (const part of parts) {
    const persona = part.sprite && snapshot.rawPersonas.find((entry) => entry.persona_id === part.sprite?.personaId);
    const sprite =
      persona && part.sprite
        ? {
            name: part.sprite.spriteName,
            identity: part.sprite.isIdentity,
            displayName: part.sprite.isIdentity
              ? formatRenderModifierWebhookName(part.sprite.spriteName, persona.persona_nickname)
              : persona.persona_nickname,
            imageUrl: `/settings/api/guilds/${snapshot.serverDiscordId}/personas/${persona.persona_id}/sprites/image?key=${encodeURIComponent(normalizePersonaSpriteKey(part.sprite.spriteName))}`,
          }
        : null;
    const previous = segments.at(-1);
    if (previous && previous.sprite?.imageUrl === sprite?.imageUrl) previous.content += part.text;
    else segments.push({ content: part.text, sprite });
  }
  return segments
    .map((segment) => ({ ...segment, content: segment.content.trim() }))
    .filter((segment) => segment.content);
}

function safeTestState(state: TomoriState): TomoriState {
  return {
    ...state,
    llm: {
      ...state.llm,
      has_tools: false,
      verbatim_tool_calling: false,
    },
    config: {
      ...state.config,
      ...humanizerSettingsFromDegree(0),
      send_message_limit: 0,
      tool_use_enabled: false,
      web_search_enabled: false,
      manage_message_enabled: false,
      thread_creation_enabled: false,
      imagegen_enabled: false,
      videogen_enabled: false,
      voice_message_enabled: false,
      user_blocking_enabled: false,
      self_teaching_enabled: false,
      response_drafting_enabled: false,
      conditioning_interactions_enabled: false,
      dice_rolling_enabled: false,
      danbooru_enabled: false,
      motion_viewer_enabled: false,
      user_info_updates_enabled: false,
    },
  };
}

function buildHistory(
  messages: Array<{ role: "user" | "assistant"; content: string }>,
  actor: DashboardActor,
  persona: TomoriState,
): SimplifiedMessageForContext[] {
  const now = Date.now();
  return messages.map((message, index) => ({
    id: `dashboard-test-${index + 1}`,
    authorId: message.role === "user" ? actor.discordId : `persona-${persona.persona_id ?? 0}`,
    authorName: message.role === "user" ? (actor.user.user_nickname ?? actor.discordId) : persona.persona_nickname,
    authorType: message.role === "user" ? "user" : "persona",
    personaName: message.role === "assistant" ? persona.persona_nickname : null,
    content: message.content,
    createdAt: now - (messages.length - index) * 1_000,
    imageAttachments: [],
    videoAttachments: [],
  }));
}

function createCollectorChannel(guild: Guild, channelId: string, chunks: string[]): BaseGuildTextChannel {
  const channel = {
    id: channelId,
    guild,
    isThread: () => false,
    send: async (payload: string | MessageCreateOptions) => {
      const content = typeof payload === "string" ? payload : (payload.content ?? "");
      if (content) chunks.push(content);
      return {
        id: `${Date.now()}-${chunks.length}`,
        url: "",
        channelId,
        webhookId: null,
      } as Message;
    },
  };
  return channel as unknown as BaseGuildTextChannel;
}

async function resolveApiKey(state: TomoriState, credentialSource: "personal" | "server"): Promise<string> {
  const provider = await getProviderForTomori(state);
  const selected = credentialSource === "server" ? await selectApiKey(state) : null;
  if (selected) return selected.apiKey;
  if (state.config.api_key) {
    return decryptApiKey(state.config.api_key, state.config.key_version || 1);
  }
  if (!provider.getInfo().requiresApiKey) return "";
  throw new DashboardServiceError(
    "provider_key_missing",
    422,
    localizer(dashboardLocale(), "general.dashboard.message_no_usable_text_provider_credential_is_configured"),
  );
}

async function resolveTestChatModel(state: TomoriState, personalTextActive: boolean): Promise<TomoriState> {
  if (personalTextActive || !state.persona_llm) return state;
  const selected = { ...state, llm: state.persona_llm };
  if (state.persona_llm.llm_provider.toLowerCase() === state.llm.llm_provider.toLowerCase()) return selected;
  const saved = await llmProviderRepo.loadSavedProviderConfig(state.server_id, state.persona_llm.llm_provider);
  if (!saved?.api_key)
    throw new DashboardServiceError(
      "provider_key_missing",
      422,
      localizer(dashboardLocale(), "general.dashboard.message_no_usable_text_provider_credential_is_configured"),
    );
  return withSavedProviderConfig(selected, saved);
}

export class DashboardPersonaChatService {
  constructor(private readonly client: Client) {}

  async reply(actor: DashboardActor, snapshot: DashboardGuildSnapshot, guild: Guild, value: unknown) {
    const parsed = testChatSchema.safeParse(value);
    if (!parsed.success) {
      throw new DashboardServiceError(
        "invalid_test_chat",
        422,
        parsed.error.issues[0]?.code === "custom"
          ? parsed.error.issues[0].message
          : localizer(dashboardLocale(), "general.dashboard.message_invalid_chat"),
      );
    }
    const basePersona = snapshot.rawPersonas.find((persona) => persona.persona_id === parsed.data.personaId);
    if (!basePersona)
      throw new DashboardServiceError(
        "persona_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.message_persona_not_found"),
      );

    const activeKey = `${snapshot.serverDiscordId}:${actor.discordId}`;
    if (activeChats.has(activeKey)) {
      throw new DashboardServiceError(
        "test_chat_busy",
        409,
        localizer(dashboardLocale(), "general.dashboard.message_a_test_response_is_already_being_generated"),
      );
    }
    activeChats.add(activeKey);

    const controller = new AbortController();
    const request = dashboardSignal();
    const signal = request ? AbortSignal.any([controller.signal, request]) : controller.signal;
    const timeout = setTimeout(() => controller.abort(), 120_000);
    try {
      const personalOverlay = await applyPersonalProviderSelectionsToTomoriState(basePersona, actor.user.user_id);
      const persona = safeTestState(
        await resolveTestChatModel(personalOverlay.tomoriState, Boolean(personalOverlay.activeConfigs.text)),
      );
      const personalized = persona.config.personal_memories_enabled !== false;
      const preferences = personalized
        ? await userNamingRepository.loadPreferences([
            { userId: actor.user.user_id, personaLineageId: persona.persona_lineage_id },
          ])
        : new Map();
      const naming = resolveEffectiveUserNaming({
        global: {
          userNickname: personalized ? actor.user.user_nickname : null,
          prefixOverride: personalized ? (actor.user.prefix_override ?? null) : null,
          suffixOverride: personalized ? (actor.user.suffix_override ?? null) : null,
          addressingStyle: personalized ? (actor.user.addressing_style ?? null) : null,
        },
        liveDisplayName: guild.members.cache.get(actor.discordId)?.displayName ?? actor.discordId,
        persona: personalized ? persona.naming_config : undefined,
        preference: preferences.get(userPersonaNamingPairKey(actor.user.user_id, persona.persona_lineage_id)),
      });
      const history = buildHistory(parsed.data.messages, actor, persona);
      const channelId = `dashboard-test-${snapshot.serverDiscordId}-${actor.discordId}`;
      const preparedParticipantContext = await prepareParticipantContext({
        client: this.client,
        guildId: snapshot.serverDiscordId,
        simplifiedMessageHistory: history,
        personas: snapshot.rawPersonas,
        activePersona: persona,
        visibleUserIds: [actor.discordId],
        syntheticUsers: new Map(),
        matrixUsers: new Map(),
        responderPersonaIds: persona.persona_id ? new Set([persona.persona_id]) : undefined,
      });
      const context = await buildContext({
        guildId: snapshot.serverDiscordId,
        serverName: guild.name,
        serverDescription: guild.description,
        simplifiedMessageHistory: history,
        preparedParticipantContext,
        channelDesc: "Private dashboard persona test chat. No Discord messages are sent.",
        channelName: "Dashboard test chat",
        channelId,
        client: this.client,
        triggererName: naming.nickname,
        triggererFormattedName: naming.formattedName,
        triggererAddressTerm: naming.addressTerm,
        triggererUserId: actor.user.user_id,
        tomoriNickname: persona.persona_nickname,
        tomoriAttributes: persona.attribute_list ?? [],
        tomoriConfig: persona.config,
        personaPrompt: persona.persona_prompt,
        personaLineageId: persona.persona_lineage_id,
        snapshot: {
          tomoriState: persona,
          triggererUserRow: actor.user,
          isTriggererBlacklisted: false,
          isTriggererOptedOut: actor.user.privacy_level === 2,
          triggererPrivacyLevel: actor.user.privacy_level,
          preloadedMember: guild.members.cache.get(actor.discordId) ?? null,
        },
        includeTimestamps: false,
      });

      const provider = await getProviderForTomori(persona);
      const apiKey = await resolveApiKey(persona, personalOverlay.activeConfigs.text ? "personal" : "server");
      const providerConfig = await provider.createConfig(persona, apiKey);
      providerConfig.tools = undefined;
      const chunks: string[] = [];
      const channel = createCollectorChannel(guild, channelId, chunks);
      const streamingContext: StreamingContext = {
        holdResponseText: true,
        disableYouTubeProcessing: true,
        disableAllTools: true,
        suppressUserErrors: true,
        abortSignal: signal,
      };
      checkDashboardWork();
      signal.throwIfAborted();
      const result = await provider.streamToDiscord(
        channel,
        this.client,
        persona,
        providerConfig,
        context.contextItems,
        [],
        [],
        [],
        undefined,
        undefined,
        streamingContext,
        actor.user.language_pref,
        undefined,
        undefined,
        undefined,
        persona.persona_nickname,
      );
      if (result.status !== "completed") {
        throw new DashboardServiceError(
          "test_chat_failed",
          result.status === "timeout" ? 504 : 502,
          result.status === "timeout"
            ? localizer(dashboardLocale(), "general.dashboard.message_the_test_response_timed_out")
            : localizer(dashboardLocale(), "general.dashboard.message_the_selected_model_could_not_answer"),
        );
      }
      const segments = buildPresentation(result.pendingResponse?.presentation ?? [], snapshot);
      const content = segments.length
        ? segments
            .map(
              (segment) =>
                `${segment.sprite ? formatRenderModifierWebhookName(persona.persona_nickname, segment.sprite.name) : persona.persona_nickname}: ${segment.content}`,
            )
            .join("\n")
        : result.pendingResponse?.text.trim() || result.accumulatedText?.trim() || chunks.join("\n").trim();
      if (!content)
        throw new DashboardServiceError(
          "test_chat_empty",
          502,
          localizer(dashboardLocale(), "general.dashboard.message_the_selected_model_returned_no_text"),
        );
      return {
        content,
        segments,
        model: persona.llm.llm_codename,
        provider: persona.llm.llm_provider,
      };
    } catch (error) {
      if (error instanceof DashboardServiceError) throw error;
      if (controller.signal.aborted) {
        throw new DashboardServiceError(
          "test_chat_timeout",
          504,
          localizer(dashboardLocale(), "general.dashboard.message_the_test_response_timed_out"),
        );
      }
      throw new DashboardServiceError(
        "test_chat_failed",
        502,
        localizer(dashboardLocale(), "general.dashboard.message_the_selected_model_could_not_answer"),
      );
    } finally {
      clearTimeout(timeout);
      activeChats.delete(activeKey);
    }
  }
}

export const dashboardTestChatInternals = {
  resolveTestChatModel,
  buildPresentation,
  buildHistory,
  safeTestState,
  resolveApiKey,
  testChatSchema,
};
