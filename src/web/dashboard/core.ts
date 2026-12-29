import { dashboardLocale } from "./locale";
import { type HumanizerSettings, pickHumanizerSettings } from "@/constants/humanizer";
import { replaceStoredCharReference } from "@/utils/storage/charRefOperations";
import { loadCharRefAsBase64 } from "@/utils/storage/charrefStorage";
import type {
  AssembledServerConfig,
  CustomEndpointApiStyle,
  CustomEndpointCapability,
  CustomEndpointRow,
  FallbackModelRef,
  PersonalProviderCapability,
  PersonalMemoryRow,
  ResponseRuleCheckerRef,
  SavedProviderConfigRow,
  ServerAutoTriggerConfigRow,
  ServerByokConfigRow,
  ServerCapabilitiesConfigRow,
  ServerChannelScopeConfigRow,
  ServerChatConfigRow,
  ServerMemberPermissionsConfigRow,
  ServerMemoryConfigRow,
  ServerModelConfigRow,
  ServerNoticeEmbedsConfigRow,
  ServerNovelaiImagegenConfigRow,
  ServerNsfwConfigRow,
  ServerSpeechConfigRow,
  ServerTriggerBehaviorConfigRow,
  ServerMemoryRow,
  ServerStmConfigRow,
  TomoriState,
  UserSavedProviderConfigRow,
  UserRow,
} from "@/types/db/schema";
import {
  configRepository,
  imageModelRepo,
  llmModelRepo,
  llmOverrideRepo,
  llmProviderRepo,
  personalMemoryRepository,
  personaRepository,
  serverMemoryRepository,
  statRepository,
  userRepository,
  whitelistRepository,
} from "@/utils/db/repositories";
import { invalidateTomoriStateCache } from "@/utils/cache/tomoriStateCache";
import { invalidateUserCache } from "@/utils/cache/userCache";
import { ELEVENLABS_SERVICE_NAME } from "@/utils/audio/elevenLabsShared";
import { loadStoredPersonaAvatarBuffer } from "@/utils/storage/avatarStorage";
import { registerCustomEndpoint, validateCustomEndpointReachability } from "@/utils/provider/customEndpointService";
import { buildCustomProviderName, isCustomProvider, parseCustomProvider } from "@/utils/provider/customProviderUtils";
import { getFallbackModelRefKey, getPrimaryFallbackRefKeys } from "@/utils/provider/fallbackModelIdentity";
import { providerPanelOperations, removeScopedRegistration } from "@/utils/provider/providerPanelOperations";
import { DashboardServiceError } from "./errors";
import { shortTermMemoryRepository } from "@/utils/db/repositories/ShortTermMemoryRepository";
import { serverStmConfigSchema } from "@/types/db/schema";
import { userNamingRepository, userPersonaNamingPairKey } from "@/utils/db/repositories/UserNamingRepository";
import { personalConfigOperations } from "@/utils/discord/interactions/personalConfigOperations";
import {
  loadResponseDraftingView,
  responseDraftingOperations,
} from "@/utils/discord/interactions/responseDraftingOperations";
import { findProviderOption, findProviderOptionByActiveProvider } from "@/utils/provider/providerOptionRegistry";
import { loadImageModelOptions } from "@/utils/provider/usableImageModels";
import { localizer } from "@/utils/text/localizer";
import { configPersonaOperations } from "@/utils/discord/interactions/configPersonaOperations";
import { loadAvailableModelsForCapability } from "@/utils/discord/interactions/personalConfigLoaders";
import {
  type OpenRouterModelCapability,
  type RegisteredOpenRouterModelEntry,
  loadRegisteredOpenRouterEntriesForCapability,
  registerHostedTranscriptionModelForScope,
  registerOpenRouterModelForScope,
} from "@/utils/provider/openrouterModelRegistry";
import { getAllProviderChoices, getProviderDisplayName } from "@/utils/provider/providerInfoRegistry";
import {
  assignPersonalCapabilityToProvider,
  getActivePersonalProviderForCapability,
  getStoredPersonalProviderForCapability,
  hasConfiguredPersonalModel,
  setPersonalTextPrimary,
  withCapabilityEnabled,
} from "@/utils/provider/personalProviderHelpers";
import {
  loadUserSavedProvidersForCapability,
  loadSavedProvidersForCapability,
} from "@/utils/provider/savedProviderConfig";
import {
  configModelOperations,
  loadConfigModelChoices,
  loadConfigModelProviders,
  resolveNaiPresetTarget,
} from "@/utils/discord/interactions/configModelOperations";
import type { SettingsSectionId } from "./settingsCatalog";
import type { DashboardGuildSnapshot, DashboardPersona } from "./types";

export interface PersonaIdentityPatch {
  nickname: string;
}

export interface PersonaPromptPatch {
  triggerWords?: string[];
  expectedTriggerWords?: string[];
  personaPrompt?: string | null;
}

export interface PersonaContextPatch {
  contextNote: string | null;
  contextNoteDepth: number;
}

export interface PersonaAppearancePatch {
  physicalAppearanceTags: string[];
  expectedPhysicalAppearanceTags: string[];
}

export interface DashboardCustomEndpointInput {
  label: string;
  capability: CustomEndpointCapability;
  apiStyle: CustomEndpointApiStyle;
  endpointUrl: string;
  modelName: string | null;
  authToken: string | null;
  numCtx: number | null;
  hasTools: boolean;
  seesImages: boolean;
  seesVideos: boolean;
  supportsStructOutput: boolean;
  strictRoleAlternation: boolean;
  supportsPrefixCompletion: boolean;
}

export type DashboardProviderScope =
  | { kind: "server"; snapshot: DashboardGuildSnapshot }
  | { kind: "personal"; snapshot: DashboardGuildSnapshot; userId: number; userDiscordId: string };

export type DashboardServerModelKind = "text" | "vision" | "embedding" | "image" | "imageNai" | "video";
export type DashboardPersonalModelKind =
  | "text"
  | "vision"
  | "embedding"
  | "image"
  | "image_nai"
  | "video"
  | "speech_design"
  | "speech_clone"
  | "transcription";

const PERSONAL_MODEL_KINDS: DashboardPersonalModelKind[] = [
  "text",
  "vision",
  "embedding",
  "image",
  "image_nai",
  "video",
  "speech_design",
  "speech_clone",
  "transcription",
];

interface DashboardServerModelOption {
  id: number;
  label: string;
  provider: string;
}

export interface DashboardServerModelWorkspace {
  options: Record<DashboardServerModelKind, DashboardServerModelOption[]>;
  selected: Record<DashboardServerModelKind, number | null>;
  transcription: {
    options: DashboardServerModelOption[];
    selected: DashboardTranscriptionSelection | null;
  };
}

export interface DashboardTranscriptionSelection {
  provider: string;
  modelId: number;
}

export type DashboardStatsTimeframe = "today" | "week" | "month" | "quarter" | "year" | "all_time" | "custom";

export interface DashboardServerStats {
  timeframe: DashboardStatsTimeframe;
  history: {
    from: string;
    through: string;
    days: Array<{ date: string; inputTokens: number; outputTokens: number }>;
    models: Array<{ date: string; model: string; inputTokens: number; outputTokens: number; cost: number }> | null;
  } | null;
  totals: {
    messages: number;
    commands: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCost: number;
    textGenerations: number;
    imageGenerations: number;
    videoGenerations: number;
  };
  personas: Array<{ lineageId: number; name: string; count: number }>;
  models: Array<{ name: string; inputTokens: number; outputTokens: number; cost: number }>;
  tools: Array<{ name: string; count: number }>;
  topCommands: Array<{ name: string; count: number }>;
}

function resolveStatsWindow(timeframe: DashboardStatsTimeframe): string | undefined {
  if (timeframe === "all_time") return undefined;
  const now = new Date();
  const floor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (timeframe === "week") floor.setUTCDate(floor.getUTCDate() - 6);
  if (timeframe === "month") floor.setUTCDate(floor.getUTCDate() - 29);
  if (timeframe === "quarter") floor.setUTCDate(floor.getUTCDate() - 89);
  if (timeframe === "year") floor.setUTCFullYear(floor.getUTCFullYear() - 1);
  return floor.toISOString().split("T")[0];
}

function serializeProviderParameters(row: SavedProviderConfigRow | UserSavedProviderConfigRow) {
  return {
    provider: row.provider,
    displayName: getProviderDisplayName(row.provider),
    temperature: row.llm_temperature ?? null,
    top_p: row.llm_top_p ?? null,
    top_k: row.llm_top_k ?? null,
    frequency_penalty: row.llm_frequency_penalty ?? null,
    presence_penalty: row.llm_presence_penalty ?? null,
    min_p: row.llm_min_p ?? null,
    max_output_tokens: row.llm_max_output_tokens ?? null,
    thinking_level: row.thinking_level,
  };
}

export class TomoriDashboardCore {
  async replaceUserCharacterReference(user: UserRow, discordId: string, buffer: Buffer | null): Promise<boolean> {
    const userId = user.user_id;
    if (!userId) return false;
    return replaceStoredCharReference({
      entityType: "users",
      entityId: discordId,
      previousRef: user.char_ref_url ?? null,
      nextBuffer: buffer,
      persistNextRef: async (nextRef) => (await this.updateUser(userId, discordId, { char_ref_url: nextRef })) !== null,
      onPersistSuccess: () => undefined,
    });
  }

  async loadUserCharacterReference(user: UserRow, discordId: string): Promise<Buffer | null> {
    if (!user.char_ref_url) return null;
    const base64 = await loadCharRefAsBase64(user.char_ref_url, "users", discordId);
    return base64 ? Buffer.from(base64, "base64") : null;
  }
  async ensureUser(discordId: string, displayName: string): Promise<UserRow | null> {
    return userRepository.register(discordId, displayName);
  }

  async loadUser(discordId: string): Promise<UserRow | null> {
    return userRepository.loadByDiscordId(discordId);
  }

  async updateUser(userId: number, userDiscordId: string, patch: Partial<UserRow>): Promise<UserRow | null> {
    const updated = await userRepository.update(userId, patch);
    if (updated) invalidateUserCache(userDiscordId);
    return updated;
  }

  setProfileNaming(input: Parameters<typeof personalConfigOperations.setNaming>[0]) {
    return personalConfigOperations.setNaming(input);
  }

  setProfileLanguage(input: Parameters<typeof personalConfigOperations.setLanguage>[0]) {
    return personalConfigOperations.setLanguage(input);
  }

  setPersonalRandomizer(input: Parameters<typeof personalConfigOperations.setRandomizer>[0]) {
    return personalConfigOperations.setRandomizer(input);
  }

  private requireDraftingState(snapshot: DashboardGuildSnapshot) {
    const state = snapshot.rawPersonas.find((persona) => !persona.is_alter) ?? snapshot.rawPersonas[0];
    if (!state) {
      throw new DashboardServiceError(
        "drafting_unavailable",
        404,
        localizer(dashboardLocale(), "general.dashboard.interface_drafting_load_failed"),
      );
    }
    return state;
  }

  async loadDraftingSelections(snapshot: DashboardGuildSnapshot) {
    const state = this.requireDraftingState(snapshot);
    const view = await loadResponseDraftingView(state, dashboardLocale());
    const scope = { kind: "server" as const, ownerId: state.server_id, state };
    const reviewerId = state.config.response_reviewer_llm_id ?? null;
    const reviewers = view.reviewers.map(({ provider, models }) => ({
      provider,
      label: getProviderDisplayName(provider),
      models: models.map(({ id, name }) => ({ id, name })),
    }));
    const reviewerProvider = view.reviewers.find(({ provider, models }) => {
      const catalogProvider = findProviderOption(provider)?.catalogProvider ?? provider;
      const owner = findProviderOptionByActiveProvider(catalogProvider, scope, "reviewer")?.value ?? catalogProvider;
      return owner === provider && models.some(({ id }) => id === reviewerId);
    })?.provider;
    return {
      reviewers,
      reviewer: reviewerId === null ? null : { id: reviewerId, provider: reviewerProvider ?? null },
      defaultModel: state.llm.llm_codename,
      defaultModelAvailable: view.inheritedReviewerAvailable,
      checkers: view.checkers,
      checker: state.config.response_rule_checker_ref ?? null,
    };
  }

  async setDraftingSelection(
    snapshot: DashboardGuildSnapshot,
    selection: { reviewer: { id: number; provider: string } | null } | { checker: ResponseRuleCheckerRef | null },
  ) {
    const state = this.requireDraftingState(snapshot);
    return "reviewer" in selection
      ? responseDraftingOperations.setModel(
          state,
          snapshot.serverDiscordId,
          selection.reviewer?.provider ?? "",
          selection.reviewer?.id ?? null,
        )
      : responseDraftingOperations.setChecker(state, snapshot.serverDiscordId, selection.checker);
  }

  getProviderChoices(): Array<{ name: string; value: string }> {
    return [
      ...getAllProviderChoices().filter((choice) => !isCustomProvider(choice.value)),
      { name: getProviderDisplayName(ELEVENLABS_SERVICE_NAME), value: ELEVENLABS_SERVICE_NAME },
    ];
  }

  getProviderDisplayName(provider: string): string {
    return getProviderDisplayName(provider);
  }

  async loadAllowedChannelIds(serverId: number): Promise<string[]> {
    return (await whitelistRepository.getAllWhitelistChannels(serverId)).map((row) => row.channel_disc_id);
  }

  async loadServerProviderConfigs(serverId: number): Promise<SavedProviderConfigRow[]> {
    return llmProviderRepo.loadSavedProviderConfigs(serverId);
  }

  async loadPersonalProviderConfigs(userId: number): Promise<UserSavedProviderConfigRow[]> {
    return llmProviderRepo.loadUserSavedProviderConfigs(userId);
  }

  async loadServerCustomEndpoints(serverId: number): Promise<CustomEndpointRow[]> {
    return llmProviderRepo.loadCustomEndpointsForServer(serverId);
  }

  async loadPersonalCustomEndpoints(userId: number): Promise<CustomEndpointRow[]> {
    return llmProviderRepo.loadCustomEndpointsForUser(userId);
  }

  async loadServerOpenRouterModels(serverId: number): Promise<RegisteredOpenRouterModelEntry[]> {
    const capabilities = ["text", "embedding", "image", "video", "decision", "transcription"] as const;
    return (
      await Promise.all(
        capabilities.map((capability) =>
          loadRegisteredOpenRouterEntriesForCapability({ kind: "server", ownerId: serverId }, capability),
        ),
      )
    ).flat();
  }

  async loadPersonalOpenRouterModels(userId: number): Promise<RegisteredOpenRouterModelEntry[]> {
    const capabilities = ["text", "embedding", "image", "video", "decision", "transcription"] as const;
    return (
      await Promise.all(
        capabilities.map((capability) =>
          loadRegisteredOpenRouterEntriesForCapability({ kind: "personal", ownerId: userId }, capability),
        ),
      )
    ).flat();
  }

  async saveServerProviderCredential(
    snapshot: DashboardGuildSnapshot,
    actorDiscordId: string,
    provider: string,
    apiKey: string,
  ): Promise<boolean> {
    const state = snapshot.rawPersonas.find((persona) => !persona.is_alter);
    if (!state || state.server_id !== snapshot.serverId) return false;
    const existing = await llmProviderRepo.loadSavedProviderConfig(snapshot.serverId, provider);
    if (existing?.api_key) {
      const result = await providerPanelOperations.editServerProvider({
        scopeKind: "server",
        ownerId: snapshot.serverId,
        state,
        serverDiscId: snapshot.serverDiscordId,
        actorDiscId: actorDiscordId,
        provider,
        apiKey,
        rotationKey: "",
        deleteRotationKeys: false,
      });
      return result.status === "success" || result.status === "unchanged";
    }
    const activeProvider =
      findProviderOptionByActiveProvider(
        state.llm.llm_provider,
        { kind: "server", ownerId: snapshot.serverId, state },
        "text",
      )?.value ?? state.llm.llm_provider.toLowerCase();
    const result = await providerPanelOperations.addServerProvider({
      scopeKind: "server",
      ownerId: snapshot.serverId,
      state,
      serverDiscId: snapshot.serverDiscordId,
      actorDiscId: actorDiscordId,
      provider,
      apiKey,
      activateTextModel: activeProvider === provider.toLowerCase(),
      preserveExistingVoiceSelections: true,
    });
    return result.status === "success";
  }

  async savePersonalProviderCredential(
    snapshot: DashboardGuildSnapshot,
    userId: number,
    userDiscordId: string,
    provider: string,
    apiKey: string,
  ): Promise<boolean> {
    const state = snapshot.rawPersonas.find((persona) => !persona.is_alter) ?? snapshot.rawPersonas[0] ?? null;
    const existing = await llmProviderRepo.loadUserSavedProviderConfig(userId, provider);
    if (existing?.api_key) {
      const result = await providerPanelOperations.editServerProvider({
        scopeKind: "personal",
        ownerId: userId,
        state,
        serverDiscId: snapshot.serverDiscordId,
        actorDiscId: userDiscordId,
        provider,
        apiKey,
        rotationKey: "",
        deleteRotationKeys: false,
      });
      if (result.status !== "success" && result.status !== "unchanged") return false;
      invalidateUserCache(userDiscordId);
      return true;
    }
    const rows = await llmProviderRepo.loadUserSavedProviderConfigs(userId);
    const activeProvider = getActivePersonalProviderForCapability(rows, "text")?.provider.toLowerCase();
    const result = await providerPanelOperations.addServerProvider({
      scopeKind: "personal",
      ownerId: userId,
      state,
      serverDiscId: snapshot.serverDiscordId,
      actorDiscId: userDiscordId,
      provider,
      apiKey,
      activateTextModel: activeProvider === provider.toLowerCase(),
      preserveExistingVoiceSelections: true,
    });
    if (result.status !== "success") return false;
    invalidateUserCache(userDiscordId);
    return true;
  }

  async setPersonalProviderCapability(
    userId: number,
    userDiscordId: string,
    provider: string,
    capability: PersonalProviderCapability,
    enabled: boolean,
  ): Promise<boolean> {
    const row = await llmProviderRepo.loadUserSavedProviderConfig(userId, provider);
    if (!row || (enabled && !hasConfiguredPersonalModel(row, capability))) return false;

    const saved = enabled
      ? capability === "text" && row.llm_id
        ? await setPersonalTextPrimary(
            userId,
            provider,
            row.llm_id,
            await llmProviderRepo.loadCustomEndpointsForUser(userId),
          )
        : await assignPersonalCapabilityToProvider(userId, provider, capability, (current) => current)
      : await llmProviderRepo.upsertUserSavedProviderConfig(userId, withCapabilityEnabled(row, capability, false));
    if (saved) invalidateUserCache(userDiscordId);
    return saved;
  }

  async removePersonalProvider(userId: number, userDiscordId: string, provider: string): Promise<boolean> {
    if (isCustomProvider(provider)) return false;
    const removed = await llmProviderRepo.deleteUserSavedProviderConfig(userId, provider);
    if (removed) invalidateUserCache(userDiscordId);
    return removed;
  }

  async validateCustomEndpoint(
    input: DashboardCustomEndpointInput,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    return validateCustomEndpointReachability({
      apiStyle: input.apiStyle,
      endpointUrl: input.endpointUrl,
      apiKey: input.authToken,
    });
  }

  async registerDashboardCustomEndpoint(
    scope: DashboardProviderScope,
    input: DashboardCustomEndpointInput,
    actorDiscordId: string,
  ) {
    const result = await registerCustomEndpoint({
      scope:
        scope.kind === "server"
          ? {
              kind: "server",
              ownerId: scope.snapshot.serverId,
              baseConfig: scope.snapshot.config,
              serverDiscId: scope.snapshot.serverDiscordId,
            }
          : {
              kind: "personal",
              ownerId: scope.userId,
              baseConfig: scope.snapshot.config,
            },
      ...input,
      actorDiscId: actorDiscordId,
    });
    if (result && scope.kind === "personal") invalidateUserCache(scope.userDiscordId);
    return result;
  }

  async removeDashboardCustomEndpoint(
    scope: DashboardProviderScope,
    endpoint: Pick<CustomEndpointRow, "custom_endpoint_id" | "connection_id">,
  ): Promise<boolean> {
    if (!endpoint.custom_endpoint_id) return false;
    const panel =
      scope.kind === "server"
        ? await providerPanelOperations.loadServerProviderPanelScope(scope.snapshot.serverDiscordId)
        : await providerPanelOperations.loadPersonalProviderPanelScope(
            scope.userDiscordId,
            scope.snapshot.serverDiscordId,
          );
    const entry = panel?.data.entries.find(
      (entry) => entry.kind === "endpoint" && entry.connectionIds.includes(endpoint.connection_id),
    );
    if (!panel || !entry) return false;
    const result = await providerPanelOperations.removeServerProviderEntry({
      ...panel,
      serverDiscId: scope.snapshot.serverDiscordId,
      entry,
    });
    if (result.status === "active") {
      throw new DashboardServiceError(
        "provider_active",
        409,
        localizer(dashboardLocale(), "general.dashboard.message_select_a_different_text_provider_before_removing"),
      );
    }
    const removed = result.status === "success";
    if (removed && scope.kind === "personal") invalidateUserCache(scope.userDiscordId);
    return removed;
  }

  async registerDashboardOpenRouterModel(
    scope: DashboardProviderScope,
    capability: OpenRouterModelCapability | "transcription",
    modelName: string,
  ) {
    const owner =
      scope.kind === "server"
        ? { kind: "server" as const, ownerId: scope.snapshot.serverId }
        : { kind: "personal" as const, ownerId: scope.userId };
    if (capability === "transcription") {
      const saved =
        scope.kind === "server"
          ? await llmProviderRepo.loadSavedProviderConfig(owner.ownerId, "openrouter")
          : await llmProviderRepo.loadUserSavedProviderConfig(owner.ownerId, "openrouter");
      if (!saved?.api_key) return { status: "missing_credential" as const };
    }
    const result =
      capability === "transcription"
        ? await registerHostedTranscriptionModelForScope(owner, "openrouter", modelName)
        : await registerOpenRouterModelForScope(owner, capability, modelName);
    if (result.status === "registered") {
      if (scope.kind === "personal") invalidateUserCache(scope.userDiscordId);
      else invalidateTomoriStateCache(scope.snapshot.serverDiscordId);
    }
    return result;
  }

  async removeDashboardOpenRouterModel(
    scope: DashboardProviderScope,
    capability: OpenRouterModelCapability,
    modelName: string,
  ) {
    const models = await loadRegisteredOpenRouterEntriesForCapability(
      scope.kind === "server"
        ? { kind: "server", ownerId: scope.snapshot.serverId }
        : { kind: "personal", ownerId: scope.userId },
      capability,
    );
    const model = models.find((entry) => entry.codename.toLowerCase() === modelName.trim().toLowerCase());
    if (!model) return { status: "not_found" as const };
    const removed = await removeScopedRegistration(
      scope.kind === "server" ? { serverId: scope.snapshot.serverId } : { userId: scope.userId },
      capability,
      model.modelId,
    );
    if (!removed) return { status: "write_failed" as const };
    if (scope.kind === "personal") invalidateUserCache(scope.userDiscordId);
    else invalidateTomoriStateCache(scope.snapshot.serverDiscordId);
    return { status: "removed" as const };
  }

  async loadServerFallbackOptions(snapshot: DashboardGuildSnapshot) {
    const configs = await llmProviderRepo.loadSavedProviderConfigs(snapshot.serverId);
    const providerNames = Array.from(new Set(configs.map((config) => config.provider.toLowerCase())));
    const modelGroups = await Promise.all(
      providerNames.map((provider) =>
        llmModelRepo.loadAvailableModelsForProvider(provider, false, {
          kind: "server",
          ownerId: snapshot.serverId,
        }),
      ),
    );
    const models = modelGroups
      .flatMap((group) => group ?? [])
      .filter((model) => typeof model.llm_id === "number")
      .map((model) => ({
        ref: { type: "llm" as const, id: model.llm_id as number },
        label: `${getProviderDisplayName(model.llm_provider)} / ${model.llm_codename}`,
      }));
    const endpoints = (await llmProviderRepo.loadCustomEndpointsForServer(snapshot.serverId))
      .filter((endpoint) => endpoint.capability === "text" && endpoint.custom_endpoint_id)
      .map((endpoint) => ({
        ref: { type: "custom_endpoint" as const, id: endpoint.custom_endpoint_id as number },
        label: `${endpoint.label} / ${endpoint.model_name || endpoint.label}`,
      }));
    return [...models, ...endpoints];
  }

  async setServerFallbacks(snapshot: DashboardGuildSnapshot, refs: FallbackModelRef[]): Promise<boolean> {
    return configRepository.setFallbackModelRefs(snapshot.serverId, refs, snapshot.serverDiscordId);
  }

  async loadPersonalFallbackWorkspace(userId: number) {
    const [eligible, providers, endpoints, settings] = await Promise.all([
      loadUserSavedProvidersForCapability(userId, "text"),
      llmProviderRepo.loadUserSavedProviderConfigs(userId),
      llmProviderRepo.loadCustomEndpointsForUser(userId),
      llmProviderRepo.loadPersonalFallbackSettings(userId),
    ]);
    const primaryId = (
      getActivePersonalProviderForCapability(providers, "text") ??
      getStoredPersonalProviderForCapability(providers, "text")
    )?.llm_id;
    const primaryKeys = getPrimaryFallbackRefKeys(primaryId, endpoints);
    const options: Array<{ ref: FallbackModelRef; label: string }> = [];
    for (const { provider } of eligible) {
      const custom = parseCustomProvider(provider);
      if (custom) {
        for (const endpoint of endpoints) {
          if (
            endpoint.connection_id !== custom.connectionId ||
            endpoint.capability !== "text" ||
            !endpoint.custom_endpoint_id
          )
            continue;
          options.push({
            ref: { type: "custom_endpoint", id: endpoint.custom_endpoint_id },
            label: `${endpoint.label} / ${endpoint.model_name || endpoint.label}`,
          });
        }
      } else {
        const models = await llmModelRepo.loadAvailableModelsForProvider(provider, false, {
          kind: "personal",
          ownerId: userId,
        });
        for (const model of models ?? []) {
          if (!model.llm_id || model.llm_codename === "other-model") continue;
          options.push({
            ref: { type: "llm", id: model.llm_id },
            label: `${getProviderDisplayName(provider)} / ${model.llm_codename}`,
          });
        }
      }
    }
    return {
      fallbackOptions: options.filter((option) => !primaryKeys.has(getFallbackModelRefKey(option.ref))),
      fallbackRefs: settings.fallback_model_refs,
      randomizerEnabled: settings.model_randomizer_enabled,
    };
  }

  async loadPersonalModelWorkspace(userId: number) {
    const rows = await llmProviderRepo.loadUserSavedProviderConfigs(userId);
    const imageOptions = await loadImageModelOptions({ kind: "personal", ownerId: userId });
    const entries = await Promise.all(
      PERSONAL_MODEL_KINDS.map(async (capability) => {
        if (capability === "image" || capability === "image_nai") {
          const kind = capability === "image" ? "image" : "image-nai";
          const options = imageOptions
            .filter((model) => model.kind === kind && model.enabled)
            .map((model) => ({
              id: model.modelId,
              provider: model.provider,
              label: `${model.providerLabel} / ${model.name}`,
            }));
          const selected = imageOptions.find((model) => model.kind === kind && model.enabled && model.isDefault);
          return [
            capability,
            {
              options,
              selected: selected ? { id: selected.modelId, provider: selected.provider } : null,
              enabled: selected !== undefined,
            },
          ] as const;
        }
        const eligible = await loadUserSavedProvidersForCapability(userId, capability);
        const options = (
          await Promise.all(
            eligible.map(async ({ provider }) =>
              (
                await loadAvailableModelsForCapability(userId, provider, capability)
              ).map((model) => ({
                id: model.id,
                provider,
                label: `${getProviderDisplayName(provider)} / ${model.name}`,
              })),
            ),
          )
        )
          .flat()
          .sort((a, b) => a.label.localeCompare(b.label));
        const row =
          getActivePersonalProviderForCapability(rows, capability) ??
          getStoredPersonalProviderForCapability(rows, capability);
        const id = !row
          ? null
          : capability === "text"
            ? row.llm_id
            : capability === "vision"
              ? row.vision_llm_id
              : capability === "embedding"
                ? row.embedding_model_id
                : capability === "video"
                  ? row.video_model_id
                  : capability === "speech_design"
                    ? row.speech_design_model_id
                    : capability === "speech_clone"
                      ? row.speech_clone_model_id
                      : row.transcription_model_id;
        return [
          capability,
          {
            options,
            selected: row && id != null ? { id, provider: row.provider } : null,
            enabled: Boolean(getActivePersonalProviderForCapability(rows, capability)),
          },
        ] as const;
      }),
    );
    return Object.fromEntries(entries) as Record<
      DashboardPersonalModelKind,
      {
        options: DashboardServerModelOption[];
        selected: { id: number; provider: string } | null;
        enabled: boolean;
      }
    >;
  }

  async setPersonalPrimaryModel(
    userId: number,
    userDiscordId: string,
    capability: DashboardPersonalModelKind,
    provider: string,
    modelId: number,
  ): Promise<boolean> {
    if (capability === "image" || capability === "image_nai") {
      const kind = capability === "image" ? "image" : "image-nai";
      const options = await loadImageModelOptions({ kind: "personal", ownerId: userId });
      if (
        !options.some(
          (model) => model.kind === kind && model.provider === provider && model.modelId === modelId && model.enabled,
        )
      )
        return false;
      const preferences = await imageModelRepo.list({ kind: "personal", ownerId: userId });
      const saved = await imageModelRepo.setDefault(
        { kind: "personal", ownerId: userId },
        { provider, modelId },
        preferences.map((model) => ({
          provider: model.provider,
          modelId: model.modelId,
          enabled: model.enabled,
          isExplicitDefault: model.isExplicitDefault,
        })),
      );
      if (saved) invalidateUserCache(userDiscordId);
      return saved;
    }
    const result = await personalConfigOperations.setCapabilityModel({
      userId,
      userDiscId: userDiscordId,
      capability,
      provider,
      modelId,
    });
    if (result.status === "success") invalidateUserCache(userDiscordId);
    return result.status === "success" || result.status === "no-changes";
  }

  async loadPersonalProviderParameters(userId: number) {
    return (await loadUserSavedProvidersForCapability(userId, "text")).map(serializeProviderParameters);
  }

  async loadServerProviderParameters(serverId: number) {
    return (await loadSavedProvidersForCapability(serverId, "text")).map(serializeProviderParameters);
  }

  async setServerProviderParameters(
    snapshot: DashboardGuildSnapshot,
    provider: string,
    patch: Parameters<typeof configModelOperations.setProviderParameters>[0]["patch"],
  ) {
    const tomoriState = await personaRepository.loadState(snapshot.serverDiscordId);
    if (!tomoriState) return { status: "not-found" as const };
    return configModelOperations.setProviderParameters({
      tomoriState,
      serverDiscId: snapshot.serverDiscordId,
      provider,
      patch,
    });
  }

  async setPersonalProviderParameters(
    userId: number,
    userDiscordId: string,
    provider: string,
    patch: Parameters<typeof personalConfigOperations.setParameters>[0]["patch"],
  ) {
    const result = await personalConfigOperations.setParameters({ userId, userDiscId: userDiscordId, provider, patch });
    if (result.status === "success") invalidateUserCache(userDiscordId);
    return result;
  }

  async setPersonalFallbacks(userId: number, userDiscordId: string, refs: FallbackModelRef[]): Promise<boolean> {
    const saved = await llmProviderRepo.updatePersonalFallbackModelRefs(userId, refs);
    if (saved) invalidateUserCache(userDiscordId);
    return saved;
  }

  async loadServerModelWorkspace(snapshot: DashboardGuildSnapshot): Promise<DashboardServerModelWorkspace> {
    const options: DashboardServerModelWorkspace["options"] = {
      text: [],
      vision: [],
      embedding: [],
      image: [],
      imageNai: [],
      video: [],
    };
    for (const kind of Object.keys(options) as DashboardServerModelKind[]) {
      const capability = kind === "imageNai" ? "nai-image" : kind;
      for (const provider of await loadConfigModelProviders(snapshot.serverId, capability)) {
        for (const model of await loadConfigModelChoices(snapshot.serverId, capability, provider, dashboardLocale())) {
          if (options[kind].some((entry) => entry.id === model.id)) continue;
          options[kind].push({ id: model.id, provider, label: `${getProviderDisplayName(provider)} / ${model.name}` });
        }
      }
    }

    for (const entries of Object.values(options)) {
      entries.sort((left, right) => left.label.localeCompare(right.label));
    }

    return {
      options,
      transcription: await this.loadServerTranscriptionWorkspace(snapshot),
      selected: {
        text: snapshot.config.llm_id ?? null,
        vision: snapshot.config.vision_llm_id ?? null,
        embedding: snapshot.config.embedding_model_id ?? null,
        image: snapshot.config.diffusion_model_id ?? null,
        imageNai: snapshot.config.nai_diffusion_model_id ?? null,
        video: snapshot.config.video_model_id ?? null,
      },
    };
  }

  private async loadServerTranscriptionWorkspace(snapshot: DashboardGuildSnapshot) {
    const { serverId, config } = snapshot;
    const providers = await loadConfigModelProviders(serverId, "stt");
    const options = (
      await Promise.all(
        providers.map(async (provider) =>
          (
            await loadConfigModelChoices(serverId, "stt", provider)
          ).map((model) => ({
            id: model.id,
            provider,
            label: isCustomProvider(provider) ? model.name : `${getProviderDisplayName(provider)} / ${model.name}`,
          })),
        ),
      )
    )
      .flat()
      .sort((left, right) => left.label.localeCompare(right.label));

    if (config.transcription_model_id != null) {
      const model = await llmModelRepo.loadTranscriptionModelById(config.transcription_model_id);
      return {
        options,
        selected: model ? { provider: model.provider, modelId: model.transcription_model_id } : null,
      };
    }
    const endpoint = (await this.loadServerCustomEndpoints(serverId)).find(
      (row) => row.capability === "transcription" && row.is_default,
    );
    return {
      options,
      selected: endpoint?.custom_endpoint_id
        ? { provider: buildCustomProviderName(endpoint.connection_id), modelId: endpoint.custom_endpoint_id }
        : null,
    };
  }

  async setServerTranscription(snapshot: DashboardGuildSnapshot, selection: DashboardTranscriptionSelection | null) {
    const tomoriState = await personaRepository.loadState(snapshot.serverDiscordId);
    if (!tomoriState) return false;
    const input = { tomoriState, serverDiscId: snapshot.serverDiscordId, capability: "stt" } as const;
    if (!selection) {
      const result = await configModelOperations.clearCapabilityModel(input);
      return result.status === "success" || result.status === "already-clear";
    }
    const result = await configModelOperations.setCapabilityModel({ ...input, ...selection });
    return result.status === "success" || result.status === "already-selected";
  }

  async loadPersonaTextModelWorkspace(snapshot: DashboardGuildSnapshot, personaId: number) {
    if (!this.hasPersona(snapshot, personaId)) return null;
    const providers = await loadSavedProvidersForCapability(snapshot.serverId, "text");
    const options = (
      await Promise.all(
        providers.map(async ({ provider }) =>
          (
            (await llmModelRepo.loadAvailableModelsForProvider(provider, false, {
              kind: "server",
              ownerId: snapshot.serverId,
            })) ?? []
          )
            .filter((model) => model.llm_id != null && model.llm_codename !== "other-model")
            .map((model) => ({
              id: model.llm_id as number,
              provider,
              label: `${getProviderDisplayName(provider)} / ${model.llm_codename}`,
            })),
        ),
      )
    )
      .flat()
      .sort((a, b) => a.label.localeCompare(b.label));
    const overrides = await llmOverrideRepo.loadPersonaLlmOverridesForServer(snapshot.serverId);
    return { options, selected: overrides.find((override) => override.persona_id === personaId)?.llm_id ?? null };
  }

  async setPersonaTextModelOverride(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    modelId: number | null,
  ): Promise<boolean> {
    const workspace = await this.loadPersonaTextModelWorkspace(snapshot, personaId);
    if (!workspace || (modelId !== null && !workspace.options.some((option) => option.id === modelId))) return false;
    const result = await configPersonaOperations.setTextModelOverride({
      scope: "persona",
      personaId,
      llmId: modelId,
      serverDiscId: snapshot.serverDiscordId,
    });
    return result.status === "success";
  }

  async setServerPrimaryModel(
    snapshot: DashboardGuildSnapshot,
    kind: DashboardServerModelKind,
    modelId: number | null,
  ): Promise<boolean> {
    const tomoriState = await personaRepository.loadState(snapshot.serverDiscordId);
    if (!tomoriState) return false;
    const capability = kind === "imageNai" ? "nai-image" : kind;
    const input = { tomoriState, serverDiscId: snapshot.serverDiscordId, capability } as const;
    if (modelId === null) {
      const result = await configModelOperations.clearCapabilityModel(input);
      return result.status === "success" || result.status === "already-clear";
    }
    const workspace = await this.loadServerModelWorkspace(snapshot);
    const option = workspace.options[kind].find((entry) => entry.id === modelId);
    if (!option) return false;
    const result = await configModelOperations.setCapabilityModel({ ...input, provider: option.provider, modelId });
    return result.status === "success" || result.status === "already-selected";
  }

  async loadServerStats(
    snapshot: DashboardGuildSnapshot,
    timeframe: DashboardStatsTimeframe,
    range?: { from: string; through: string },
  ): Promise<DashboardServerStats> {
    await statRepository.flush();
    const from = range?.from ?? resolveStatsWindow(timeframe);
    const through = range?.through;
    const scope = { serverId: snapshot.serverId, from, through };
    const [
      messages,
      commands,
      tokens,
      estimatedCost,
      generations,
      personas,
      models,
      tools,
      topCommands,
      dailyUsage,
      dailyModels,
    ] = await Promise.all([
      statRepository.getMetricTotal({ metric: "message_sent", ...scope }),
      statRepository.getMetricTotal({ metric: "command_used", ...scope }),
      statRepository.getTokenTotals(scope),
      statRepository.getEstimatedCost(scope),
      statRepository.getGenerationTotals(scope),
      statRepository.getServerPersonaMessages({ ...scope, limit: 5 }),
      statRepository.getModelCostBreakdown({ ...scope, limit: 5 }),
      statRepository.getMetricKeyBreakdown({ metric: "tool_used", ...scope, limit: 5 }),
      statRepository.getMetricKeyBreakdown({ metric: "command_used", ...scope, limit: 5 }),
      statRepository.getServerDailyTokenUsage(scope),
      statRepository.getServerDailyModelTokenUsage(scope),
    ]);
    const personaNames = new Map(snapshot.personas.map((persona) => [persona.lineageId, persona.nickname]));

    return {
      timeframe,
      history:
        dailyUsage === null
          ? null
          : {
              from: from ?? dailyUsage[0]?.date ?? new Date().toISOString().split("T")[0],
              through: through ?? new Date().toISOString().split("T")[0],
              days: dailyUsage,
              models: dailyModels,
            },
      totals: {
        messages,
        commands,
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens,
        estimatedCost,
        textGenerations: generations.textGenerations,
        imageGenerations: generations.imageGenerations,
        videoGenerations: generations.videoGenerations,
      },
      personas: personas.map((entry) => ({
        lineageId: entry.lineageId,
        name: personaNames.get(entry.lineageId) ?? `Persona #${entry.lineageId}`,
        count: entry.count,
      })),
      models: models.map((entry) => ({
        name: entry.model,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cost: entry.cost,
      })),
      tools: tools.map((entry) => ({ name: entry.key, count: entry.count })),
      topCommands: topCommands.map((entry) => ({ name: entry.key, count: entry.count })),
    };
  }

  async isUserBlacklisted(serverDiscordId: string, userDiscordId: string): Promise<boolean> {
    return userRepository.isBlacklisted(serverDiscordId, userDiscordId);
  }

  async loadGuildSnapshot(serverDiscordId: string): Promise<DashboardGuildSnapshot | null> {
    const rawPersonas = await personaRepository.loadAllForServer(serverDiscordId);
    const first = rawPersonas[0];
    if (!first) return null;

    const personas: DashboardPersona[] = rawPersonas.map((persona) => {
      const personaId = persona.persona_id ?? 0;
      return {
        personaId,
        lineageId: persona.persona_lineage_id ?? 0,
        nickname: persona.persona_nickname,
        isAlter: persona.is_alter,
        isPointer: persona.is_pointer === true,
        avatarUrl: personaId > 0 ? `/settings/api/guilds/${serverDiscordId}/personas/${personaId}/avatar` : null,
        triggerWords: persona.trigger_words ?? [],
        personaPrompt: persona.persona_prompt ?? null,
        attributes:
          persona.persona_attributes?.map((attribute) => ({
            text: attribute.attribute_text,
            isPublic: attribute.is_public,
          })) ?? (persona.attribute_list ?? []).map((text) => ({ text, isPublic: false })),
        sampleDialogues: (persona.sample_dialogues_in ?? []).map((input, index) => ({
          input,
          output: persona.sample_dialogues_out?.[index] ?? "",
        })),
        contextNote: persona.context_note ?? null,
        contextNoteDepth: persona.context_note_depth ?? 0,
        physicalAppearanceTags: persona.physical_appearance_tags ?? [],
        humanizerOverride: persona.humanizer_override,
      };
    });

    const config = await this.serverDefaults(first);
    return {
      serverId: first.server_id,
      serverDiscordId,
      config,
      personas,
      rawPersonas,
    };
  }

  private async serverDefaults(state: TomoriState): Promise<AssembledServerConfig> {
    if (!state.humanizer_override) return state.config;
    const chat = await configRepository.getChatConfig(state.server_id);
    return chat ? { ...state.config, ...pickHumanizerSettings(chat) } : state.config;
  }

  async loadPersonaAvatar(serverDiscordId: string, personaId: number): Promise<Buffer | null> {
    const snapshot = await this.loadGuildSnapshot(serverDiscordId);
    const persona = snapshot?.rawPersonas.find((entry) => entry.persona_id === personaId);
    if (!persona?.webhook_avatar_url) return null;
    return loadStoredPersonaAvatarBuffer(persona.webhook_avatar_url);
  }

  async listPersonalMemories(userId: number, lineageId: number): Promise<PersonalMemoryRow[]> {
    return personalMemoryRepository.loadForUserLineage(userId, lineageId, false);
  }

  async addPersonalMemory(
    userId: number,
    lineageId: number,
    content: string,
    tags: string[],
    userDiscordId: string,
  ): Promise<PersonalMemoryRow | null> {
    const created = await personalMemoryRepository.add(userId, lineageId, content, tags, { manuallyWritten: true });
    if (created) invalidateUserCache(userDiscordId);
    return created;
  }

  async updatePersonalMemory(
    memoryId: number,
    userId: number,
    lineageId: number,
    content: string,
    tags: string[],
    userDiscordId: string,
  ): Promise<PersonalMemoryRow | null> {
    const updated = await personalMemoryRepository.updateOwned(memoryId, userId, lineageId, content, tags);
    if (updated) invalidateUserCache(userDiscordId);
    return updated;
  }

  async removePersonalMemory(
    memoryId: number,
    userId: number,
    lineageId: number,
    userDiscordId: string,
  ): Promise<boolean> {
    const removed = await personalMemoryRepository.removeOwned(memoryId, userId, lineageId);
    if (removed) invalidateUserCache(userDiscordId);
    return removed;
  }

  async listServerMemories(serverId: number, lineageId: number, taughtByUserId?: number): Promise<ServerMemoryRow[]> {
    return serverMemoryRepository.loadServerMemoriesScoped(serverId, lineageId, taughtByUserId);
  }

  async listServerMemoryContents(serverId: number, lineageId: number): Promise<string[]> {
    return serverMemoryRepository.loadServerMemoryContents(serverId, lineageId);
  }

  async addServerMemory(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    lineageId: number,
    taughtByUserId: number,
    content: string,
    channelDiscIds: string[],
  ): Promise<ServerMemoryRow | null> {
    return serverMemoryRepository.add(
      snapshot.serverId,
      personaId,
      lineageId,
      taughtByUserId,
      content,
      snapshot.serverDiscordId,
      channelDiscIds,
      { manuallyWritten: true },
    );
  }

  async updateServerMemory(
    snapshot: DashboardGuildSnapshot,
    memoryId: number,
    lineageId: number,
    content: string,
    taughtByUserId?: number,
  ): Promise<ServerMemoryRow | null> {
    const updated = await serverMemoryRepository.updateScoped(
      memoryId,
      snapshot.serverId,
      lineageId,
      content,
      taughtByUserId,
    );
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async removeServerMemory(
    snapshot: DashboardGuildSnapshot,
    memoryId: number,
    lineageId: number,
    taughtByUserId?: number,
  ): Promise<boolean> {
    const removed = await serverMemoryRepository.removeScoped(memoryId, snapshot.serverId, lineageId, taughtByUserId);
    if (removed) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return removed;
  }

  async loadStmSettings(serverId: number) {
    const row =
      (await shortTermMemoryRepository.getStmConfig(serverId)) ?? serverStmConfigSchema.parse({ server_id: serverId });
    return {
      refresh_cadence: row.refresh_cadence,
      render_mode: row.render_mode,
      crude_message_count: row.crude_message_count,
      content_injection_depth: row.content_injection_depth,
      summarizer_instructions_override: row.summarizer_instructions_override ?? null,
    };
  }

  async loadStmCategories(serverId: number) {
    return (await shortTermMemoryRepository.getStmCategories(serverId)).map(({ label, description }) => ({
      label,
      description,
    }));
  }

  async updateStmCategories(serverId: number, categories: Array<{ label: string; description: string }>) {
    return shortTermMemoryRepository.upsertStmCategories(
      serverId,
      categories.map((category, position) => ({ ...category, position })),
    );
  }

  async loadPersonaNaming(userId: number, snapshot: DashboardGuildSnapshot) {
    const preferences = await userNamingRepository.loadPreferences(
      snapshot.personas.map((persona) => ({ userId, personaLineageId: persona.lineageId })),
    );
    return Object.fromEntries(
      snapshot.personas.map((persona) => {
        const preference = preferences.get(userPersonaNamingPairKey(userId, persona.lineageId));
        return [
          persona.personaId,
          {
            nickname: preference?.nickname_override ?? null,
            prefix: preference?.prefix_override ?? null,
            suffix: preference?.suffix_override ?? null,
          },
        ];
      }),
    );
  }

  async updatePersonaNaming(input: Parameters<typeof personalConfigOperations.setPersonaNaming>[0]) {
    const result = await personalConfigOperations.setPersonaNaming(input);
    return result.status === "success";
  }

  async updateSettings(
    snapshot: DashboardGuildSnapshot,
    sectionId: SettingsSectionId,
    patch: Record<string, unknown>,
  ): Promise<AssembledServerConfig | null> {
    const remaining = { ...patch };
    if (sectionId === "sampling" || sectionId === "modelBehavior") {
      const keys = {
        llm_temperature: "temperature",
        thinking_level: "thinking_level",
        llm_top_p: "top_p",
        llm_top_k: "top_k",
        llm_frequency_penalty: "frequency_penalty",
        llm_presence_penalty: "presence_penalty",
        llm_min_p: "min_p",
        llm_max_output_tokens: "max_output_tokens",
      } as const;
      const parameters: Record<string, unknown> = {};
      for (const [key, parameter] of Object.entries(keys)) {
        if (key in remaining) {
          parameters[parameter] = remaining[key];
          delete remaining[key];
        }
      }
      if (Object.keys(parameters).length) {
        const state = await personaRepository.loadState(snapshot.serverDiscordId);
        if (!state) return null;
        const result = await configModelOperations.setProviderParameters({
          tomoriState: state,
          serverDiscId: snapshot.serverDiscordId,
          provider: state.llm.llm_provider,
          patch: parameters,
        });
        if (result.status !== "success" && result.status !== "no-changes") return null;
      }
    }
    if (sectionId === "novelai" && "nai_preset_name" in remaining) {
      const state = await personaRepository.loadState(snapshot.serverDiscordId);
      if (!state) return null;
      if (remaining.nai_preset_name === state.config.nai_preset_name) {
        delete remaining.nai_preset_name;
      } else if (typeof remaining.nai_preset_name === "string") {
        const target = resolveNaiPresetTarget(state);
        if (!target) return null;
        const preset = (await configRepository.loadNaiPresets(target)).find(
          (entry) => entry.preset_name === remaining.nai_preset_name,
        );
        if (!preset) return null;
        const result = await configModelOperations.applyNaiPreset({
          tomoriState: state,
          serverDiscId: snapshot.serverDiscordId,
          preset,
        });
        if (result.status !== "success") return null;
        delete remaining.nai_preset_name;
      }
    }
    const sectionPatch = sectionId === "sampling" || sectionId === "modelBehavior" ? patch : remaining;
    if (sectionId === "autochat" && Array.isArray(sectionPatch.autoch_disc_ids)) {
      const selected = new Set(sectionPatch.autoch_disc_ids);
      sectionPatch.autoch_persona_overrides = (snapshot.config.autoch_persona_overrides ?? []).filter((entry) =>
        selected.has(entry.channel_disc_id),
      );
    }
    const updated =
      Object.keys(sectionPatch).length === 0 ||
      (await this.writeSettingsSection(snapshot.serverId, sectionId, sectionPatch));
    if (!updated) return null;

    invalidateTomoriStateCache(snapshot.serverDiscordId);
    const state = await personaRepository.loadState(snapshot.serverDiscordId);
    return state ? { ...(await this.serverDefaults(state)), ...(await this.loadStmSettings(snapshot.serverId)) } : null;
  }

  async updatePersonaHumanizer(snapshot: DashboardGuildSnapshot, personaId: number, value: HumanizerSettings | null) {
    const persona = snapshot.rawPersonas.find((entry) => entry.persona_id === personaId);
    if (!persona) return { status: "not-found" as const };
    return configPersonaOperations.setHumanizerOverride({ persona, serverDiscId: snapshot.serverDiscordId, value });
  }

  async updatePersonaIdentity(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    patch: PersonaIdentityPatch,
  ): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return false;
    const updated = await personaRepository.renamePersona(personaId, patch.nickname);
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async hasPersonaNicknameConflict(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    nickname: string,
  ): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return true;
    return personaRepository.hasNicknameConflict(snapshot.serverId, personaId, nickname);
  }

  async updatePersonaPrompt(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    patch: PersonaPromptPatch,
  ): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return false;
    const updated = await personaRepository.updatePersonaPrompt(personaId, patch);
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async addPersonaNicknameTrigger(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    nickname: string,
    maxWords: number,
  ) {
    if (!this.hasPersona(snapshot, personaId)) return false;
    const updated = await personaRepository.addTrigger(personaId, [nickname], maxWords);
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async updatePersonaContext(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    patch: PersonaContextPatch,
  ): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return false;
    const updated = await personaRepository.setContextNote(personaId, patch.contextNote, patch.contextNoteDepth);
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async updatePersonaAppearance(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    patch: PersonaAppearancePatch,
  ): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return false;
    const updated = await personaRepository.setPhysicalAppearanceTags(
      personaId,
      patch.physicalAppearanceTags,
      patch.expectedPhysicalAppearanceTags,
    );
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async updatePersonaAttributes(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    attributes: string[],
    publicFlags: boolean[],
    expected: { text: string; isPublic: boolean }[],
  ): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return false;
    const updated = await personaRepository.replaceAttributes(personaId, attributes, publicFlags, expected);
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async addPersonaSampleDialogue(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    input: string,
    output: string,
  ): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return false;
    const updated = await personaRepository.addSampleDialoguePair(personaId, [input], [output]);
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async updatePersonaSampleDialogue(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    index: number,
    input: string,
    output: string,
  ): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return false;
    const updated = await personaRepository.editSampleDialoguePairAt(personaId, index + 1, input, output);
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async removePersonaSampleDialogue(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    index: number,
  ): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return false;
    const updated = await personaRepository.removeSampleDialoguePairAt(personaId, index + 1);
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async materializePersona(snapshot: DashboardGuildSnapshot, personaId: number): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return false;
    return personaRepository.materializeIfPointer(personaId);
  }

  async setPersonaAvatarReference(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    avatarUrl: string | null,
  ): Promise<boolean> {
    if (!this.hasPersona(snapshot, personaId)) return false;
    const updated = await personaRepository.setAvatar(personaId, avatarUrl);
    if (updated) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return updated;
  }

  async removePersona(snapshot: DashboardGuildSnapshot, personaId: number): Promise<boolean> {
    const persona = snapshot.rawPersonas.find((entry) => entry.persona_id === personaId);
    if (!persona?.is_alter) return false;
    const removed = await personaRepository.removePersona(personaId);
    if (removed) invalidateTomoriStateCache(snapshot.serverDiscordId);
    return removed;
  }

  private hasPersona(snapshot: DashboardGuildSnapshot, personaId: number): boolean {
    return snapshot.personas.some((persona) => persona.personaId === personaId);
  }

  private async writeSettingsSection(
    serverId: number,
    sectionId: SettingsSectionId,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    switch (sectionId) {
      case "modelBehavior":
        return configRepository.updateModelConfig(serverId, patch as Partial<ServerModelConfigRow>);
      case "chat":
        return configRepository.updateChatConfig(serverId, patch as Partial<ServerChatConfigRow>);
      case "sampling":
        return configRepository.updateChatConfig(serverId, patch as Partial<ServerChatConfigRow>);
      case "triggers":
        return configRepository.updateTriggerBehaviorConfig(serverId, patch as Partial<ServerTriggerBehaviorConfigRow>);
      case "motionViewer":
      case "capabilities":
        return configRepository.updateCapabilitiesConfig(serverId, patch as Partial<ServerCapabilitiesConfigRow>);
      case "memberPermissions":
        return configRepository.updateMemberPermissionsConfig(
          serverId,
          patch as Partial<ServerMemberPermissionsConfigRow>,
        );
      case "notices":
        return configRepository.updateNoticeEmbedsConfig(serverId, patch as Partial<ServerNoticeEmbedsConfigRow>);
      case "memory":
        return configRepository.updateMemoryConfig(serverId, patch as Partial<ServerMemoryConfigRow>);
      case "stm":
        return shortTermMemoryRepository.upsertStmConfig(serverId, patch as Partial<ServerStmConfigRow>);
      case "channelScope":
        return configRepository.updateChannelScopeConfig(serverId, patch as Partial<ServerChannelScopeConfigRow>);
      case "autochat":
        return configRepository.updateAutoTriggerConfig(serverId, patch as Partial<ServerAutoTriggerConfigRow>);
      case "speech":
        return configRepository.updateSpeechConfig(serverId, patch as Partial<ServerSpeechConfigRow>);
      case "novelai":
        return configRepository.updateNovelaiImagegenConfig(serverId, patch as Partial<ServerNovelaiImagegenConfigRow>);
      case "byok":
        return configRepository.updateByokConfig(serverId, patch as Partial<ServerByokConfigRow>);
      case "welcome":
        return configRepository.updateWelcomeConfig(
          serverId,
          patch as Partial<{
            welcome_channel_disc_id: string | null;
            welcome_prompt: string | null;
            welcome_persona_id: number | null;
          }>,
        );
      case "nsfw":
        return configRepository.updateNsfwConfig(serverId, patch as Partial<ServerNsfwConfigRow>);
    }
  }
}
