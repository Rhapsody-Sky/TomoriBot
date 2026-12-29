import { checkDashboardWork } from "./cluster";
import { dashboardLocale } from "./locale";
import type { Guild } from "discord.js";
import { z } from "zod";
import { SETUP_FEATURES } from "@/types/db/schema";
import {
  SETUP_DRAFT_SCHEMA_VERSION,
  setupDraftStartingSettingsSchema,
  type SetupDraftProviderAccess,
  type SetupDraftRecord,
} from "@/types/discord/setupWizard";
import { invalidateUserCache } from "@/utils/cache/userCache";
import { configRepository, llmModelRepo } from "@/utils/db/repositories";
import {
  applyWorkspaceSetupEffects,
  commitWorkspaceSetup,
  readSetupHealth,
  revalidateSetupCommit,
} from "@/utils/discord/interactions/setupRoutes";
import {
  getSetupCatalogProviderChoices,
  isSetupStartingSettingsResolvable,
  SETUP_ENDPOINT_API_STYLES,
  SETUP_ENDPOINT_CAPABILITY_KEYS,
  SETUP_ENDPOINT_TEXT_CAPABILITIES,
  SETUP_POLICY_CHOICE_VALUES,
  toSetupSettingsCatalogs,
} from "@/utils/discord/ui/setupPanel";
import { getCachedPresetAvatar } from "@/utils/image/avatarHelper";
import { buildLegalDocUrl } from "@/utils/misc/docsUrl";
import { isHostedPolicyEnvironment } from "@/utils/misc/hostedPolicy";
import { log } from "@/utils/misc/logger";
import {
  normalizeCustomEndpointUrlForStorage,
  registerCustomEndpoint,
  validateCustomEndpointReachability,
} from "@/utils/provider/customEndpointService";
import { getLlmDisplayName } from "@/utils/provider/modelDisplay";
import { ProviderFactory } from "@/utils/provider/providerFactory";
import { providerPanelOperations, rejectedKeyStatus } from "@/utils/provider/providerPanelOperations";
import { encryptApiKey } from "@/utils/security/crypto";
import { recordPanelActionStat } from "@/utils/stats/panelActionMetrics";
import { localizer } from "@/utils/text/localizer";
import type { TomoriDashboardCore } from "./core";
import { DashboardServiceError } from "./errors";
import type { SetupTarget } from "./setupLinks";
import type { DashboardActor, DashboardGuildSnapshot } from "./types";

export interface DashboardSetupContext {
  target: SetupTarget;
  workspaceKey: string;
  name: string;
  locale: string;
  actor: DashboardActor;
  guild: Guild | null;
  snapshot: DashboardGuildSnapshot | null;
}

const connectionSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("catalog"),
    provider: z.string().min(1).max(40),
    apiKey: z.string().trim().min(10).max(4_000),
  }),
  z.strictObject({ mode: z.literal("user-byok") }),
  z.strictObject({
    mode: z.literal("custom-endpoint"),
    label: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[a-zA-Z0-9_-]+$/),
    apiStyle: z.enum(SETUP_ENDPOINT_API_STYLES),
    endpointUrl: z.string().trim().url().max(2_048),
    authToken: z.string().trim().max(4_000),
    modelCode: z.string().trim().min(1).max(180),
    numCtx: z.number().int().min(512).max(2_000_000).nullable(),
    capabilities: z.array(z.enum(SETUP_ENDPOINT_TEXT_CAPABILITIES)).max(SETUP_ENDPOINT_TEXT_CAPABILITIES.length),
  }),
]);

const setupSubmission = z.strictObject({
  connection: connectionSchema,
  modelId: z.number().int().positive().optional(),
  settings: setupDraftStartingSettingsSchema.optional(),
  policies: z.array(z.enum(SETUP_POLICY_CHOICE_VALUES)).max(SETUP_POLICY_CHOICE_VALUES.length).optional(),
});

const setupKey = "commands.setup.wizard.";

export function initialSetup(target: SetupTarget): boolean {
  return target.kind === "server" || target.kind === "dm";
}

export function setupDestination(target: SetupTarget, workspaceKey: string, hasWorkspace: boolean): string {
  if (target.kind === "personal" && !hasWorkspace) return "/settings#personal-providers";
  const query = new URLSearchParams({ guild: workspaceKey });
  return `/settings?${query}#${target.kind === "personal" ? "personal-providers" : "overview"}`;
}

function setupError(
  code: string,
  status: DashboardServiceError["status"] = 422,
  key = `general.dashboard.setup_${code}`,
) {
  return new DashboardServiceError(code, status, localizer(dashboardLocale(), key));
}

export async function loadDashboardSetupOptions(context: DashboardSetupContext) {
  const { target, locale, name, actor, snapshot } = context;
  const firstSetup = initialSetup(target);
  const providerChoices = getSetupCatalogProviderChoices();
  const policyChoices = firstSetup && isHostedPolicyEnvironment() ? SETUP_POLICY_CHOICE_VALUES : [];
  const presets = firstSetup ? await configRepository.loadPresetRowsByLocale(locale, { nsfw: false }) : [];
  const prompts = firstSetup ? await configRepository.loadSystemPromptPresets() : [];
  const catalogs = toSetupSettingsCatalogs(presets, prompts, locale);
  if (!catalogs || (firstSetup && !catalogs.personas.length))
    throw setupError("unavailable", 503, `${setupKey}settings_unavailable`);
  const models = firstSetup
    ? {}
    : Object.fromEntries(
        await Promise.all(
          providerChoices.map(async ({ value }) => [
            value,
            await loadTextModels(value, target.kind === "personal", actor.user.user_id, snapshot),
          ]),
        ),
      );

  return {
    kind: target.kind,
    scopeName: name,
    providerChoices,
    models,
    personas: catalogs.personas.map((persona) => ({ ...persona, avatar: getCachedPresetAvatar(persona.id) })),
    prompts: catalogs.prompts,
    policies: policyChoices,
    policyLinks: {
      tos: buildLegalDocUrl(dashboardLocale(), "terms-of-service"),
      privacy: buildLegalDocUrl(dashboardLocale(), "privacy-policy"),
    },
    features: SETUP_FEATURES.map((feature) => ({
      value: feature,
      name: localizer(dashboardLocale(), `${setupKey}settings_features.${feature}.label`),
      checked: target.kind !== "dm" || feature !== "short_term_memory",
    })),
    endpointFeatures: SETUP_ENDPOINT_TEXT_CAPABILITIES.map((value) => ({
      value,
      name: localizer(dashboardLocale(), SETUP_ENDPOINT_CAPABILITY_KEYS[value].label),
    })),
    humanizers: ["none", "light", "default", "heavy"].map((name, value) => ({
      value,
      name: localizer(dashboardLocale(), `commands.setup.humanizer_option_${name}_label`),
    })),
  };
}

async function loadTextModels(
  provider: string,
  personal: boolean,
  userId: number,
  snapshot: DashboardGuildSnapshot | null,
) {
  const scope = personal
    ? { kind: "personal" as const, ownerId: userId }
    : snapshot && { kind: "server" as const, ownerId: snapshot.serverId };
  const models = await llmModelRepo.loadAvailableModelsForProvider(provider, false, scope ?? undefined);
  return (models ?? [])
    .flatMap((model) =>
      model.llm_id ? [{ id: model.llm_id, name: getLlmDisplayName(model), default: model.is_default }] : [],
    )
    .sort((a, b) => Number(b.default) - Number(a.default));
}

type Connection = z.infer<typeof connectionSchema>;
type CustomConnection = Extract<Connection, { mode: "custom-endpoint" }>;

async function probeCustomConnection(connection: CustomConnection) {
  const endpointUrl = normalizeCustomEndpointUrlForStorage(connection.apiStyle, connection.endpointUrl);
  const probe = await validateCustomEndpointReachability({
    apiStyle: connection.apiStyle,
    endpointUrl,
    apiKey: connection.authToken || null,
  });
  if (!probe.ok) throw setupError("endpoint_failed");
  return endpointUrl;
}

async function buildInitialProviderAccess(
  connection: Connection,
  context: DashboardSetupContext,
): Promise<SetupDraftProviderAccess> {
  const { workspaceKey, target } = context;
  if (connection.mode === "user-byok") {
    if (target.kind === "dm") throw setupError("invalid", 422, `${setupKey}provider_byok_guild_only`);
    return { mode: "user-byok" };
  }
  if (connection.mode === "catalog") {
    const provider = await ProviderFactory.getProviderByName(connection.provider);
    const validation = await provider.validateApiKey(connection.apiKey, workspaceKey);
    if (!validation.valid) {
      const status = rejectedKeyStatus(validation);
      const key =
        status === "host-restricted" || status === "vertex-config-invalid"
          ? `commands.providers.${status.replaceAll("-", "_")}`
          : "general.dashboard.setup_key_failed";
      throw setupError("key_failed", 422, key);
    }
    const encrypted = await encryptApiKey(connection.apiKey);
    return {
      mode: "catalog",
      provider: connection.provider,
      encryptedApiKey: encrypted.encrypted,
      keyVersion: encrypted.version,
    };
  }
  const endpointUrl = await probeCustomConnection(connection);
  const token = connection.authToken ? await encryptApiKey(connection.authToken) : null;
  return {
    mode: "custom-endpoint",
    connection: {
      label: connection.label,
      apiStyle: connection.apiStyle,
      endpointUrl,
      encryptedAuthToken: token?.encrypted ?? null,
      keyVersion: token?.version ?? 1,
    },
    textModel: {
      modelCode: connection.modelCode,
      numCtx: connection.numCtx,
      capabilities: connection.capabilities,
    },
  };
}

async function finishInitialSetup(context: DashboardSetupContext, input: z.infer<typeof setupSubmission>) {
  const { target, locale, workspaceKey, actor, guild } = context;
  const requiresPolicies = isHostedPolicyEnvironment();
  const policiesAccepted = SETUP_POLICY_CHOICE_VALUES.every((policy) => input.policies?.includes(policy));
  if (requiresPolicies && !policiesAccepted) throw setupError("policies_required", 422, `${setupKey}policies_required`);
  if (!input.settings) throw setupError("invalid");
  const [presets, prompts] = await Promise.all([
    configRepository.loadPresetRowsByLocale(locale, { nsfw: false }),
    configRepository.loadSystemPromptPresets(),
  ]);
  const catalogs = toSetupSettingsCatalogs(presets, prompts, locale);
  const preset = presets?.find((item) => item.persona_preset_id === input.settings?.presetId);
  if (!catalogs || !preset || !isSetupStartingSettingsResolvable(input.settings, catalogs))
    throw setupError("invalid", 422, `${setupKey}settings_persona_stale`);
  const draft: SetupDraftRecord = {
    schemaVersion: SETUP_DRAFT_SCHEMA_VERSION,
    context: target.kind === "dm" ? "dm" : "guild",
    actorDiscId: actor.discordId,
    workspaceKey,
    requiresPolicies,
    policiesAccepted,
    startingSettings: input.settings,
    providerAccess: await buildInitialProviderAccess(input.connection, context),
  };
  const drift = await revalidateSetupCommit(draft, locale);
  if (drift) throw new DashboardServiceError("setup_changed", 409, drift.notice);
  checkDashboardWork();
  const result = await commitWorkspaceSetup(guild, draft, locale, catalogs);
  await applyWorkspaceSetupEffects({
    guild,
    workspaceKey,
    presetRow: preset,
    presetId: preset.persona_preset_id,
    presetName: preset.persona_preset_name,
    provider: input.connection.mode === "catalog" ? input.connection.provider : null,
    serverId: result.server.server_id ?? null,
  });
  if (result.server.server_id) {
    void recordPanelActionStat({
      action: "setup.workspace.setup.complete",
      serverId: result.server.server_id,
      userDiscId: actor.discordId,
    }).catch((error) => log.warn("Failed to record dashboard setup completion", error));
  }
}

async function finishProviderSetup(
  context: DashboardSetupContext,
  core: TomoriDashboardCore,
  input: z.infer<typeof setupSubmission>,
) {
  const { target, actor, workspaceKey, snapshot } = context;
  const personal = target.kind === "personal";
  const state = snapshot?.rawPersonas.find((persona) => !persona.is_alter) ?? null;
  const ownerId = actor.user.user_id;
  const registration = personal ? { scopeKind: "personal" as const, ownerId, state } : state && { state };
  if (!registration || (!personal && !snapshot)) throw setupError("unavailable", 409);
  const { connection } = input;
  if (connection.mode === "user-byok") throw setupError("invalid");
  let provider: string;
  let modelId: number;
  if (connection.mode === "catalog") {
    const model = (await loadTextModels(connection.provider, personal, ownerId, snapshot)).find(
      ({ id }) => id === input.modelId,
    );
    if (!model) throw setupError("model_failed");
    checkDashboardWork();
    const result = await providerPanelOperations.addServerProvider({
      ...registration,
      serverDiscId: workspaceKey,
      actorDiscId: actor.discordId,
      provider: connection.provider,
      apiKey: connection.apiKey,
      preserveExistingVoiceSelections: true,
    });
    if (result.status !== "success") {
      const key =
        result.status === "novelai-unavailable"
          ? result.descriptionKey
          : result.status === "host-restricted" || result.status === "vertex-config-invalid"
            ? `commands.providers.${result.status.replaceAll("-", "_")}`
            : undefined;
      throw setupError("key_failed", 422, key);
    }
    provider = connection.provider;
    modelId = model.id;
  } else {
    const endpointUrl = await probeCustomConnection(connection);
    checkDashboardWork();
    const result = await registerCustomEndpoint({
      scope:
        !personal && snapshot
          ? { kind: "server", ownerId: snapshot.serverId, serverDiscId: workspaceKey, baseConfig: snapshot.config }
          : { kind: "personal", ownerId, baseConfig: snapshot?.config },
      actorDiscId: actor.discordId,
      label: connection.label,
      apiStyle: connection.apiStyle,
      endpointUrl,
      authToken: connection.authToken || null,
      modelName: connection.modelCode,
      numCtx: connection.numCtx,
      capability: "text",
      hasTools: connection.capabilities.includes("tools"),
      seesImages: connection.capabilities.includes("vision"),
      supportsStructOutput: connection.capabilities.includes("structured_output"),
      strictRoleAlternation: connection.capabilities.includes("strict_role_alternation"),
      supportsPrefixCompletion: connection.capabilities.includes("prefix_completion"),
      supportsAssistantPrefill: connection.capabilities.includes("assistant_prefill"),
      verbatimToolCalling: connection.capabilities.includes("verbatim_tool_calling"),
    });
    if (!result?.modelId) throw setupError("endpoint_failed");
    if (personal) invalidateUserCache(actor.discordId);
    return;
  }
  checkDashboardWork();
  if (personal) {
    invalidateUserCache(actor.discordId);
    if (await core.setPersonalPrimaryModel(ownerId, actor.discordId, "text", provider, modelId)) return;
  } else if (snapshot && (await core.setServerPrimaryModel(snapshot, "text", modelId))) return;
  throw setupError("model_failed");
}

export async function finishDashboardSetup(context: DashboardSetupContext, core: TomoriDashboardCore, value: unknown) {
  const { target, workspaceKey, snapshot } = context;
  const parsed = setupSubmission.safeParse(value);
  if (!parsed.success) throw setupError("invalid");
  if (parsed.data.connection.mode === "catalog") {
    const { provider } = parsed.data.connection;
    if (!getSetupCatalogProviderChoices().some(({ value }) => value === provider))
      throw setupError("invalid", 422, `${setupKey}provider_invalid`);
  }
  if (initialSetup(target)) {
    const health = await readSetupHealth(workspaceKey);
    if (health === "already-setup") return setupDestination(target, workspaceKey, true);
    if (health !== "ready") throw setupError("unavailable", 409);
    await finishInitialSetup(context, parsed.data);
  } else {
    await finishProviderSetup(context, core, parsed.data);
  }
  return setupDestination(target, workspaceKey, snapshot !== null || initialSetup(target));
}
