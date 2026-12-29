import { checkDashboardWork } from "./cluster";
import { dashboardLocale } from "./locale";
import { createHash } from "node:crypto";
import type { Client, Guild } from "discord.js";
import { z } from "zod";
import { isZonosDefaultSpeaker } from "@/utils/speech/voiceSourceCapabilities";
import { savedVoiceDesignPrompt } from "@/utils/speech/voiceSourceResolution";
import { MAX_VOICE_DESIGN_PROMPT_LENGTH, VOICE_NAME_MAX_LENGTH } from "@/constants/speech";
import type { TomoriPresetRow } from "@/types/db/schema";
import {
  resolveAvailablePersonaName,
  resolvePresetAlterIdentity,
  resolvePresetLineageId,
  resolvePresetTriggerWords,
} from "@/commands/persona/default";
import { lorebookRepository } from "@/modules/lorebooks/db/repositories";
import { naturalNudgePanelDependencies } from "@/modules/natural-nudges/discord/operations";
import {
  IMPORT_LIMITS,
  MEDIA_LIMITS,
  PERSONA_LIMITS,
  memoryGuard,
  reserveAvatarQuota,
  reserveImportQuota,
  reservePersonaQuota,
} from "@/utils/security/rateLimiter";
import { convertToPNG } from "@/utils/image/imageProcessor";
import {
  embedMetadataInPNG,
  extractMetadataFromPNG,
  extractSillyTavernMetadataFromPNG,
} from "@/utils/image/pngMetadata";
import {
  getCachedPresetAvatar,
  getPresetAvatarBuffer,
  getServerAvatar,
  validatePNGBuffer,
} from "@/utils/image/avatarHelper";
import { getMemoryLimits, validateAttribute, validateSampleDialogue } from "@/utils/misc/memoryLimits";
import { importAlterPreset } from "@/utils/persona/importAlterPreset";
import { replacePersonaCharacter, type PersonaReplacementSource } from "@/utils/persona/replacePersonaCharacter";
import {
  cleanupMainPersonaSpritesAfterImport,
  snapshotMainPersonaSprites,
} from "@/utils/persona/mainImportSpriteCleanup";
import { presetRepository } from "@/utils/db/repositories/PresetRepository";
import {
  deletePersonaAvatarFromStorage,
  isSharedPresetAssetReference,
  loadStoredPersonaAvatarBuffer,
  uploadPersonaAvatarToStorage,
} from "@/utils/storage/avatarStorage";
import { sanitizeAttachmentFilenamePart } from "@/utils/discord/attachmentFilename";
import { dedupeTriggerWords } from "@/utils/text/triggerWords";
import { addressingStyleSchema, PERSONA_NAMING_VALUE_MAX_LENGTH } from "@/types/personaNaming";
import { conditioningMemoryRepository } from "@/utils/db/repositories/ConditioningMemoryRepository";
import { computeConditioningRemoveFingerprint } from "@/utils/discord/configPanelCatalog";
import { configPersonaOperations } from "@/utils/discord/interactions/configPersonaOperations";
import {
  type ConfigPersonaVoiceView,
  loadConfigPersonaVoiceView,
  resolveLivePresetName,
} from "@/utils/discord/interactions/configPersonaVoiceLoader";
import {
  resolveRegisteredElevenLabsTarget,
  speechTargetFingerprint,
  type ElevenLabsSpeechTarget,
} from "@/utils/provider/speechEndpointResolver";
import { fetchElevenLabsVoiceCatalog } from "@/utils/audio/elevenLabsVoiceCatalog";
import { loadVoiceSamples } from "@/utils/db/repositories/SpeechRepository";
import {
  PersonaCapacityError,
  PersonaEditConflictError,
  personaRepository,
} from "@/utils/db/repositories/PersonaRepository";
import { configRepository } from "@/utils/db/repositories/ConfigRepository";
import { personaSpriteRepository } from "@/utils/db/repositories/PersonaSpriteRepository";
import { setGuildBotAvatar, setGuildBotNickname } from "@/utils/discord/guildIdentity";
import { invalidateTomoriStateCache } from "@/utils/cache/tomoriStateCache";
import { replaceStoredCharReference } from "@/utils/storage/charRefOperations";
import { deleteCharRef, loadCharRefAsBase64 } from "@/utils/storage/charrefStorage";
import { log } from "@/utils/misc/logger";
import { getDefaultBotName, localizer } from "@/utils/text/localizer";
import { PRESET_MAX_ATTRIBUTES, presetExportDataSchema, type PresetExportData } from "@/types/preset/presetExport";
import type { TomoriDashboardCore } from "./core";
import { DashboardServiceError } from "./errors";
import type { DashboardGuildSnapshot } from "./types";

const limits = getMemoryLimits();
const MAX_IMPORT_BYTES = IMPORT_LIMITS.MAX_PERSONA_IMPORT_SIZE_MB * 1024 * 1024;
const MAX_AVATAR_BYTES = PERSONA_LIMITS.MAX_AVATAR_SIZE_MB * 1024 * 1024;
export const PERSONA_REFERENCE_MAX_BYTES = MEDIA_LIMITS.MAX_MEDIA_SIZE_MB * 1024 * 1024;
export const PERSONA_IMPORT_MAX_BYTES = MAX_IMPORT_BYTES;
export const PERSONA_ATTG_MAX_LENGTH = 256;

const attgText = z
  .string()
  .max(PERSONA_ATTG_MAX_LENGTH)
  .trim()
  .transform((value) => value || null);
const attgSchema = z.strictObject({
  nai_attg_author: attgText,
  nai_attg_title: attgText,
  nai_attg_tags: attgText,
  nai_attg_genre: attgText,
  nai_attg_stars: z.number().int().min(1).max(5).nullable(),
});

function voiceAssignmentMode(view: ConfigPersonaVoiceView) {
  if (view.capability.apiStyle === "openai-compatible-tts" && !view.zonos) return "named";
  return view.elevenLabsAvailable && !view.zonos ? "elevenlabs" : "sample";
}

const voiceName = z.string().trim().max(VOICE_NAME_MAX_LENGTH);
const voiceSchema = z
  .strictObject({
    priority: z.enum(["design", "clone"]).optional(),
    designPrompt: z.string().max(MAX_VOICE_DESIGN_PROMPT_LENGTH).trim().optional(),
    assignment: z
      .discriminatedUnion("mode", [
        z.strictObject({ mode: z.literal("sample"), id: z.number().int().positive().nullable() }),
        z.strictObject({ mode: z.literal("named"), id: voiceName.min(1).nullable() }),
        z.strictObject({ mode: z.literal("elevenlabs"), id: z.string().min(1).max(128).nullable() }),
      ])
      .optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0)
  .or(z.strictObject({ liveVoiceName: voiceName }));

const presetResyncSchema = z.strictObject({ revision: z.string().regex(/^[a-f0-9]{64}$/) });

const mainReplacementSchema = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("preset"), presetId: z.string().regex(/^[1-9]\d{0,14}$/) }),
  z.strictObject({ source: z.literal("card"), file: z.instanceof(File), identityMode: z.enum(["preserve", "fork"]) }),
]);

const characterReplacementSchema = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("preset"),
    presetId: z.string().regex(/^[1-9]\d{0,14}$/),
    lorebookMode: z.enum(["preserve", "clear"]).default("preserve"),
  }),
  z.strictObject({
    source: z.literal("card"),
    file: z.instanceof(File),
    lorebookMode: z.enum(["preserve", "import", "clear"]).default("preserve"),
  }),
]);

type MainReplacement =
  | {
      source: "preset";
      preset: TomoriPresetRow;
      targetLineageId: number;
      nickname: string;
      defaultName: string;
      triggers: string[];
    }
  | {
      source: "card";
      presetData: PresetExportData;
      avatar: Buffer | null;
      identityMode: "preserve" | "fork";
      nickname: string;
      targetLineageId: number | null;
      cardHash: string;
      official: TomoriPresetRow | null;
    };

const createPersonaSchema = z
  .object({
    nickname: z.string().trim().min(1).max(100),
    description: z.string().trim().min(1).max(limits.maxAttributeLength),
    triggerWords: presetExportDataSchema.shape.trigger_words,
    personaPrompt: z.string().trim().max(8_000).nullable().default(null),
    sampleInput: z.string().trim().max(limits.maxSampleDialogueLength).nullable().default(null),
    sampleOutput: z.string().trim().max(limits.maxSampleDialogueLength).nullable().default(null),
  })
  .strict()
  .refine((value) => Boolean(value.sampleInput) === Boolean(value.sampleOutput), {
    error: () => localizer(dashboardLocale(), "general.dashboard.message_both_sides_of_the_sample_dialogue_are"),
  });

const attributesSchema = z
  .object({
    attributes: z
      .array(
        z
          .object({
            text: presetExportDataSchema.shape.attribute_list.element.trim().min(1),
            isPublic: z.boolean().default(false),
          })
          .strict(),
      )
      .max(PRESET_MAX_ATTRIBUTES),
    expectedAttributes: z.array(z.strictObject({ text: z.string(), isPublic: z.boolean() })).max(PRESET_MAX_ATTRIBUTES),
  })
  .strict();

const dialogueSchema = z
  .object({
    input: presetExportDataSchema.shape.sample_dialogues_in.element.trim().min(1),
    output: presetExportDataSchema.shape.sample_dialogues_out.element.trim().min(1),
  })
  .strict();

const namingHabitValue = z.string().trim().max(PERSONA_NAMING_VALUE_MAX_LENGTH);
const namingHabitsSchema = z.strictObject({
  style: addressingStyleSchema,
  prefix: namingHabitValue,
  suffix: namingHabitValue,
  addressTerm: namingHabitValue,
});

function personaSettingsError(code: string, status: DashboardServiceError["status"]) {
  return new DashboardServiceError(code, status, localizer(dashboardLocale(), `general.dashboard.${code}`));
}

function parseJsonFile(buffer: Buffer): unknown {
  return JSON.parse(
    buffer
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .trim(),
  );
}

function validatePresetUpload(file: File) {
  if (file.size <= 0 || file.size > MAX_IMPORT_BYTES) {
    throw new DashboardServiceError(
      "invalid_persona_file",
      422,
      localizer(dashboardLocale(), "general.dashboard.message_the_persona_file_is_empty_or_too"),
    );
  }
  if (!/\.(png|json)$/i.test(file.name)) {
    throw new DashboardServiceError(
      "invalid_persona_file",
      422,
      localizer(dashboardLocale(), "general.dashboard.message_use_a_tomori_or_sillytavern_png_json"),
    );
  }
}

function parsePresetImport(file: File, buffer: Buffer): { presetData: PresetExportData; avatar: Buffer | null } {
  const filename = file.name.toLowerCase();
  const isPng = file.type === "image/png" || filename.endsWith(".png");
  const isJson = file.type === "application/json" || filename.endsWith(".json");
  if (!isPng && !isJson) {
    throw new DashboardServiceError(
      "invalid_persona_file",
      422,
      localizer(dashboardLocale(), "general.dashboard.message_use_a_tomori_or_sillytavern_png_json"),
    );
  }

  if (isPng) {
    const validation = validatePNGBuffer(buffer, MAX_IMPORT_BYTES);
    if (!validation.isValid) {
      throw new DashboardServiceError(
        "invalid_persona_file",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_the_uploaded_png_is_invalid_or_too"),
      );
    }

    const metadata = extractMetadataFromPNG(buffer);
    if (metadata) {
      const result = presetRepository.validatePresetFile(metadata);
      if (result.valid && result.data) return { presetData: result.data, avatar: buffer };
      throw new DashboardServiceError(
        "invalid_persona_file",
        422,
        result.error || localizer(dashboardLocale(), "general.dashboard.message_invalid_tomori_persona_data"),
      );
    }

    const sillyTavern = extractSillyTavernMetadataFromPNG(buffer);
    if (!sillyTavern) {
      throw new DashboardServiceError(
        "invalid_persona_file",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_no_persona_metadata_was_found_in_this"),
      );
    }
    const converted = presetRepository.convertSillyTavernMetadataToPresetData(sillyTavern);
    if (!converted.success) {
      throw new DashboardServiceError("invalid_persona_file", 422, converted.error);
    }
    return { presetData: converted.data, avatar: buffer };
  }

  let parsed: unknown;
  try {
    parsed = parseJsonFile(buffer);
  } catch {
    throw new DashboardServiceError(
      "invalid_persona_file",
      422,
      localizer(dashboardLocale(), "general.dashboard.message_the_uploaded_json_could_not_be_parsed"),
    );
  }

  const tomori = presetRepository.validatePresetFile(parsed);
  if (tomori.valid && tomori.data) return { presetData: tomori.data, avatar: null };
  if (presetRepository.looksLikeSillyTavernCardJson(parsed)) {
    const converted = presetRepository.convertSillyTavernJsonToPresetData(parsed);
    if (converted.success) return { presetData: converted.data, avatar: null };
    throw new DashboardServiceError("invalid_persona_file", 422, converted.error);
  }
  throw new DashboardServiceError(
    "invalid_persona_file",
    422,
    tomori.error || localizer(dashboardLocale(), "general.dashboard.message_invalid_persona_data"),
  );
}

function getPersona(snapshot: DashboardGuildSnapshot, personaId: number) {
  const persona = snapshot.rawPersonas.find((entry) => entry.persona_id === personaId);
  if (!persona)
    throw new DashboardServiceError(
      "persona_not_found",
      404,
      localizer(dashboardLocale(), "general.dashboard.message_persona_not_found"),
    );
  return persona;
}

export class DashboardPersonaService {
  private readonly personaReplacements = new Set<string>();

  constructor(
    private readonly core: TomoriDashboardCore,
    private readonly client: Client,
  ) {}

  async exportCard(snapshot: DashboardGuildSnapshot, personaId: number, format: "json" | "png") {
    const persona = getPersona(snapshot, personaId);
    const preset = await presetRepository.exportPresetData(snapshot.serverDiscordId, personaId);
    if (!preset.success) {
      throw new DashboardServiceError("persona_export_failed", 500, localizer(dashboardLocale(), preset.error));
    }

    const name = sanitizeAttachmentFilenamePart(preset.data.data.tomori_nickname, {
      fallback: "persona",
      maxLength: 50,
    });
    const filename = `tomori-preset-${name}-${Date.now()}.${format}`;
    if (format === "json") {
      return {
        filename,
        contentType: "application/json",
        buffer: Buffer.from(`${JSON.stringify(preset.data, null, 2)}\n`, "utf8"),
      };
    }

    let avatar: Buffer | null = null;
    if (persona.is_alter && persona.webhook_avatar_url) {
      const stored = await loadStoredPersonaAvatarBuffer(persona.webhook_avatar_url);
      if (stored) {
        try {
          avatar = await convertToPNG(stored);
        } catch (error) {
          log.warn("Dashboard persona export could not convert the alter avatar.", error);
        }
      }
    }
    try {
      avatar ??= await getServerAvatar(this.client.guilds.cache.get(snapshot.serverDiscordId) ?? null, this.client);
    } catch {
      throw new DashboardServiceError(
        "persona_export_avatar_failed",
        502,
        localizer(dashboardLocale(), "commands.persona.export.avatar_failed_description"),
      );
    }
    return { filename, contentType: "image/png", buffer: embedMetadataInPNG(avatar, preset.data) };
  }

  async listOfficialPresets(locale: string) {
    const presets = await configRepository.loadPresetRowsByLocale(locale, { nsfw: false });
    return (presets ?? []).flatMap((preset) =>
      resolvePresetLineageId(preset)
        ? [{ id: String(preset.persona_preset_id), name: preset.persona_preset_name }]
        : [],
    );
  }

  async addOfficialPreset(snapshot: DashboardGuildSnapshot, actorDiscordId: string, locale: string, value: unknown) {
    const input = z.strictObject({ presetId: z.number().int().positive() }).safeParse(value);
    if (!input.success) throw personaSettingsError("persona_preset_unavailable", 422);
    const presets = await configRepository.loadPresetRowsByLocale(locale, { nsfw: false });
    const preset = presets?.find((entry) => entry.persona_preset_id === input.data.presetId);
    const lineageId = preset && resolvePresetLineageId(preset);
    if (!preset || !lineageId) throw personaSettingsError("persona_preset_unavailable", 422);
    const allPersonas = snapshot.rawPersonas;
    const max = getMemoryLimits().maxPersonasPerServer;
    const capacityError = (current: number, maxPersonas: number) =>
      new DashboardServiceError(
        "persona_limit",
        409,
        localizer(dashboardLocale(), "commands.persona.import.alter_limit_description", { current, max: maxPersonas }),
      );
    if (allPersonas.length >= max) throw capacityError(allPersonas.length, max);
    const { nickname } = resolvePresetAlterIdentity(
      getDefaultBotName(locale),
      resolvePresetTriggerWords(preset, locale),
      allPersonas,
    );
    if (!nickname) throw personaSettingsError("persona_preset_name_taken", 409);
    this.assertMemoryAvailable();
    this.assertQuota(reservePersonaQuota(actorDiscordId));
    try {
      checkDashboardWork();
      const added = await personaRepository.createPresetPointerAlterPersona({
        serverId: snapshot.serverId,
        nickname,
        preset,
        personaLineageId: lineageId,
        personaPrompt: preset.persona_preset_desc || null,
      });
      if (!added?.persona_id) throw personaSettingsError("persona_preset_add_failed", 500);
      invalidateTomoriStateCache(snapshot.serverDiscordId);
      return { personaId: added.persona_id };
    } catch (error) {
      if (error instanceof PersonaCapacityError) throw capacityError(error.current, error.max);
      if (
        error instanceof Error &&
        (("errno" in error && error.errno === "23505") || ("code" in error && error.code === "23505"))
      )
        throw personaSettingsError("persona_preset_name_taken", 409);
      throw error;
    }
  }

  private async prepareMainReplacement(snapshot: DashboardGuildSnapshot, locale: string, value: unknown) {
    const parsed = mainReplacementSchema.safeParse(value);
    if (!parsed.success) throw personaSettingsError("persona_main_selection_invalid", 422);
    const [persona, secondMain] = snapshot.rawPersonas.filter((entry) => !entry.is_alter);
    const personaId = persona?.persona_id;
    const currentLineageId = persona?.persona_lineage_id;
    if (!persona || !personaId || !currentLineageId || secondMain) {
      throw personaSettingsError("persona_main_missing", 409);
    }
    const otherPersonas = snapshot.rawPersonas.filter((entry) => entry.persona_id !== personaId);
    const selection = parsed.data;
    let change: MainReplacement;
    if (selection.source === "preset") {
      const presets = await configRepository.loadPresetRowsByLocale(locale, { nsfw: false });
      const preset = presets?.find((entry) => String(entry.persona_preset_id) === selection.presetId);
      const targetLineageId = preset && resolvePresetLineageId(preset);
      if (!preset || !targetLineageId) throw personaSettingsError("persona_main_preset_unavailable", 422);
      const triggers = resolvePresetTriggerWords(preset, locale);
      const defaultName = getDefaultBotName(locale);
      const nickname = resolveAvailablePersonaName(
        defaultName,
        triggers,
        otherPersonas.map((entry) => entry.persona_nickname),
      );
      if (!nickname) throw personaSettingsError("persona_main_name_taken", 409);
      change = { source: "preset", preset, targetLineageId, nickname, defaultName, triggers };
    } else {
      validatePresetUpload(selection.file);
      this.assertMemoryAvailable();
      const file = Buffer.from(await selection.file.arrayBuffer());
      const { presetData, avatar } = parsePresetImport(selection.file, file);
      const official = await presetRepository.findMatchingOfficialPresetForImport(presetData);
      if (presetData.is_nsfw || official?.is_nsfw) throw personaSettingsError("persona_main_nsfw", 422);
      const officialLineageId = official && resolvePresetLineageId(official);
      if (official && !officialLineageId) throw personaSettingsError("persona_main_preset_unavailable", 422);
      const nickname = presetData.tomori_nickname;
      if (
        otherPersonas.some((entry) => entry.persona_nickname.trim().toLowerCase() === nickname.trim().toLowerCase())
      ) {
        throw personaSettingsError("persona_main_name_taken", 409);
      }
      const targetLineageId =
        selection.identityMode === "fork"
          ? null
          : (presetData.persona_lineage_id ?? officialLineageId ?? currentLineageId);
      if (targetLineageId === 0) throw personaSettingsError("persona_main_lineage_invalid", 422);
      change = {
        source: "card",
        presetData,
        avatar,
        identityMode: selection.identityMode,
        nickname,
        targetLineageId,
        cardHash: createHash("sha256").update(file).digest("hex"),
        official,
      };
    }
    const targetLore =
      change.targetLineageId === null
        ? null
        : await lorebookRepository.listScope(snapshot.serverId, change.targetLineageId);
    if (targetLore?.status === "unavailable") throw personaSettingsError("persona_main_lore_unavailable", 503);
    const shared = otherPersonas.filter((entry) => entry.persona_lineage_id === change.targetLineageId);
    const impact = {
      currentName: persona.persona_nickname,
      nextName: change.nickname,
      sourceName: change.source === "preset" ? change.preset.persona_preset_name : change.nickname,
      currentLineageId,
      targetLineageId: change.targetLineageId,
      existingLoreCount: targetLore?.entries.length ?? 0,
      incomingLoreCount: change.source === "card" ? (change.presetData.lorebook_entries?.length ?? null) : null,
      sharedPersonas: shared.map((entry) => entry.persona_nickname),
    };
    const revision = createHash("sha256")
      .update(
        JSON.stringify(
          [
            snapshot.serverDiscordId,
            locale,
            personaId,
            impact,
            persona.is_pointer,
            persona.preset_lineage_id,
            persona.preset_language,
            persona.persona_prompt,
            persona.trigger_words,
            persona.persona_attributes,
            persona.attribute_list,
            persona.sample_dialogues_in,
            persona.sample_dialogues_out,
            persona.webhook_avatar_url,
            persona.char_ref_url,
            change.source === "preset" ? change.preset : [change.cardHash, change.identityMode, change.official],
            targetLore?.entries,
            shared.map((entry) => entry.persona_id),
          ],
          (_key, value) => (typeof value === "bigint" ? String(value) : value),
        ),
      )
      .digest("hex");
    return { change, persona, personaId, review: { ...impact, revision } };
  }

  async previewMainReplacement(snapshot: DashboardGuildSnapshot, locale: string, value: unknown) {
    return (await this.prepareMainReplacement(snapshot, locale, value)).review;
  }

  private async prepareCharacterReplacement(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    locale: string,
    value: unknown,
  ) {
    const parsed = characterReplacementSchema.safeParse(value);
    if (!parsed.success) throw personaSettingsError("persona_replace_selection_invalid", 422);
    const selection = parsed.data;
    const persona = getPersona(snapshot, personaId);
    const lineageId = Number(persona.persona_lineage_id);
    if (!Number.isSafeInteger(lineageId) || lineageId <= 0) {
      throw personaSettingsError("persona_replace_selection_invalid", 422);
    }

    let source: PersonaReplacementSource;
    let replacementName: string;
    let sourceRevision: unknown;
    if (selection.source === "preset") {
      const presets = await configRepository.loadPresetRowsByLocale(locale, { nsfw: false });
      const preset = presets?.find((entry) => String(entry.persona_preset_id) === selection.presetId);
      if (!preset || preset.is_nsfw || !resolvePresetLineageId(preset)) {
        throw personaSettingsError("persona_main_preset_unavailable", 422);
      }
      replacementName = preset.persona_preset_name;
      sourceRevision = preset;
      source = { kind: "preset", preset, avatar: null };
    } else {
      validatePresetUpload(selection.file);
      this.assertMemoryAvailable();
      const bytes = Buffer.from(await selection.file.arrayBuffer());
      const { presetData, avatar } = parsePresetImport(selection.file, bytes);
      const official = await presetRepository.findMatchingOfficialPresetForImport(presetData);
      if (presetData.is_nsfw || official?.is_nsfw) throw personaSettingsError("persona_main_nsfw", 422);
      if (selection.lorebookMode === "import" && presetData.lorebook_entries === undefined) {
        throw personaSettingsError("persona_replace_lore_missing", 422);
      }
      replacementName = presetData.tomori_nickname;
      sourceRevision = createHash("sha256").update(bytes).digest("hex");
      source = { kind: "card", card: presetData, avatar };
    }

    const otherPersonas = snapshot.rawPersonas.filter((entry) => entry.persona_id !== personaId);
    if (
      otherPersonas.some(
        (entry) => entry.persona_nickname.trim().toLowerCase() === replacementName.trim().toLowerCase(),
      )
    ) {
      throw personaSettingsError("persona_replace_name_taken", 409);
    }
    const lorebookEntries =
      selection.lorebookMode === "clear"
        ? []
        : selection.lorebookMode === "import" && source.kind === "card"
          ? source.card.lorebook_entries
          : undefined;
    const book =
      lorebookEntries === undefined ? null : await lorebookRepository.listScope(snapshot.serverId, lineageId);
    if (book && book.status !== "fresh") throw personaSettingsError("persona_main_lore_unavailable", 503);
    const shared = book ? otherPersonas.filter((entry) => Number(entry.persona_lineage_id) === lineageId) : [];
    const impact = {
      currentName: persona.persona_nickname,
      nextName: replacementName,
      currentLineageId: lineageId,
      existingLoreCount: book?.entries.length ?? 0,
      incomingLoreCount: lorebookEntries?.length ?? null,
      sharedPersonas: shared.map((entry) => entry.persona_nickname),
    };
    const revision = createHash("sha256")
      .update(
        JSON.stringify(
          [
            snapshot.serverDiscordId,
            personaId,
            persona.is_alter,
            persona.updated_at,
            persona.webhook_avatar_url,
            persona.is_pointer,
            persona.preset_lineage_id,
            persona.preset_language,
            persona.persona_prompt,
            persona.attribute_list,
            persona.sample_dialogues_in,
            persona.sample_dialogues_out,
            persona.trigger_words,
            persona.persona_attributes,
            persona.char_ref_url,
            locale,
            source.kind,
            sourceRevision,
            selection.lorebookMode,
            impact,
            book?.entries,
            shared.map((entry) => entry.persona_id),
          ],
          (_key, value) => (typeof value === "bigint" ? String(value) : value),
        ),
      )
      .digest("hex");

    return {
      persona,
      source,
      lorebookEntries,
      expectedLorebookEntries: book?.entries,
      review: { ...impact, revision },
    };
  }

  async previewCharacterReplacement(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    locale: string,
    value: unknown,
  ) {
    return (await this.prepareCharacterReplacement(snapshot, personaId, locale, value)).review;
  }

  async replaceCharacter(
    guildId: string,
    personaId: number,
    actorDiscordId: string,
    locale: string,
    value: unknown,
    revision: unknown,
  ) {
    if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) || this.personaReplacements.has(guildId)) {
      throw personaSettingsError("persona_replace_review_changed", 409);
    }
    this.personaReplacements.add(guildId);
    try {
      const snapshot = await this.core.loadGuildSnapshot(guildId);
      if (!snapshot) throw personaSettingsError("persona_replace_review_changed", 409);
      const prepared = await this.prepareCharacterReplacement(snapshot, personaId, locale, value);
      if (revision !== prepared.review.revision) throw personaSettingsError("persona_replace_review_changed", 409);
      const { persona, source, lorebookEntries, expectedLorebookEntries } = prepared;
      if (source.kind === "preset") {
        source.avatar = await getPresetAvatarBuffer(source.preset);
        if (!source.avatar && (source.preset.preset_avatar_path?.trim() || source.preset.preset_avatar_shared_url)) {
          throw personaSettingsError("persona_main_avatar_invalid", 422);
        }
      } else {
        this.assertQuota(reserveImportQuota(actorDiscordId));
      }
      checkDashboardWork();
      const result = await replacePersonaCharacter({
        persona,
        source,
        guildId,
        lorebookEntries,
        expectedLorebookEntries,
      });
      if (!result) throw personaSettingsError("persona_replace_failed", 409);
      return {
        personaId: result.personaId,
        synchronized:
          !result.identitySync || (result.identitySync.nicknameUpdated && result.identitySync.avatarUpdated),
      };
    } finally {
      this.personaReplacements.delete(guildId);
    }
  }

  async replaceMainPersona(
    serverDiscId: string,
    isDirectMessage: boolean,
    actorDiscordId: string,
    locale: string,
    value: unknown,
    revision: unknown,
  ) {
    if (
      typeof revision !== "string" ||
      !/^[a-f0-9]{64}$/.test(revision) ||
      this.personaReplacements.has(serverDiscId)
    ) {
      throw personaSettingsError("persona_main_review_changed", 409);
    }
    this.personaReplacements.add(serverDiscId);
    try {
      const snapshot = await this.core.loadGuildSnapshot(serverDiscId);
      if (!snapshot) throw personaSettingsError("persona_main_missing", 409);
      const { change, persona, personaId, review } = await this.prepareMainReplacement(snapshot, locale, value);
      if (revision !== review.revision) throw personaSettingsError("persona_main_review_changed", 409);
      const spritesBeforeImport = await snapshotMainPersonaSprites(personaId);
      let importedAsPointer = true;
      let avatar: Buffer | null = null;
      if (change.source === "preset") {
        const applied = await personaRepository.applyPresetPointerToPersona({
          personaId,
          nickname: change.nickname,
          preset: change.preset,
          personaLineageId: change.targetLineageId,
          triggerWords: change.triggers,
          personaPrompt: change.preset.persona_preset_desc || null,
        });
        if (!applied) throw personaSettingsError("persona_main_apply_failed", 500);
      } else {
        this.assertQuota(reserveImportQuota(actorDiscordId));
        if (change.avatar) {
          avatar = await convertToPNG(change.avatar).catch(() => null);
          if (!avatar) throw personaSettingsError("persona_main_avatar_invalid", 422);
        }
        const imported = await presetRepository.importPresetData(serverDiscId, change.presetData, change.identityMode);
        if (!imported.success) throw personaSettingsError("persona_main_apply_failed", 500);
        importedAsPointer = imported.mainPersonaIsPointer === true;
      }
      invalidateTomoriStateCache(serverDiscId);

      const finish = async (step: string, action: () => Promise<boolean>) => {
        try {
          return await action();
        } catch (error) {
          log.warn(`Dashboard main persona changed, but ${step} failed.`, error);
          return false;
        }
      };
      const spritesCleaned = await finish(
        "sprite cleanup",
        async () =>
          (await cleanupMainPersonaSpritesAfterImport({
            personaId,
            serverDiscId,
            importedAsPointer,
            spritesBeforeImport,
          })) === 0,
      );
      const oldAvatar = persona.webhook_avatar_url;
      let mediaSaved = true;
      if (change.source === "preset") {
        const oldAvatarDeleted = await finish("avatar cleanup", async () =>
          oldAvatar && !isSharedPresetAssetReference(oldAvatar)
            ? await deletePersonaAvatarFromStorage(oldAvatar)
            : true,
        );
        const referenceDeleted = await finish("character reference cleanup", async () =>
          persona.char_ref_url && !isSharedPresetAssetReference(persona.char_ref_url)
            ? await deleteCharRef(persona.char_ref_url, "personas", personaId)
            : true,
        );
        mediaSaved = oldAvatarDeleted && referenceDeleted;
      } else if (avatar) {
        const avatarBuffer = avatar;
        mediaSaved = await finish("avatar storage", async () => {
          const url = await uploadPersonaAvatarToStorage({
            personaId,
            serverDiscId,
            label: "main import",
            buffer: avatarBuffer,
          });
          if (!url) return false;
          if (!(await personaRepository.setAvatar(personaId, url))) {
            await deletePersonaAvatarFromStorage(url);
            return false;
          }
          invalidateTomoriStateCache(serverDiscId);
          return oldAvatar && oldAvatar !== url && !isSharedPresetAssetReference(oldAvatar)
            ? await deletePersonaAvatarFromStorage(oldAvatar)
            : true;
        });
      }
      let discordSynced = true;
      if (!isDirectMessage) {
        const nickname = change.source === "preset" && change.nickname === change.defaultName ? null : change.nickname;
        const nicknameSynced = await finish("Discord nickname sync", async () => {
          if (nickname !== null) return (await setGuildBotNickname(serverDiscId, nickname)).success;
          const guild = this.client.guilds.cache.get(serverDiscId);
          const member = guild?.members.me ?? (await guild?.members.fetchMe());
          if (!member) return false;
          await member.setNickname(null);
          return true;
        });
        const avatarSynced = await finish("Discord avatar sync", async () => {
          if (change.source === "card" && !avatar) return true;
          const uri = (bytes: Buffer) => `data:image/png;base64,${bytes.toString("base64")}`;
          const cached = change.source === "preset" ? getCachedPresetAvatar(change.preset.persona_preset_id) : null;
          const bytes = change.source === "preset" && !cached ? await getPresetAvatarBuffer(change.preset) : avatar;
          const result = await setGuildBotAvatar(serverDiscId, cached ?? (bytes ? uri(bytes) : null));
          if (result.success && change.source === "preset")
            await personaRepository.markServerMainAvatarSynced(serverDiscId);
          return result.success;
        });
        discordSynced = nicknameSynced && avatarSynced;
      }
      return { personaId, synchronized: spritesCleaned && mediaSaved && discordSynced };
    } finally {
      this.personaReplacements.delete(serverDiscId);
    }
  }

  async loadCharacterReference(snapshot: DashboardGuildSnapshot, personaId: number) {
    const persona = getPersona(snapshot, personaId);
    if (!persona.char_ref_url) return null;
    const encoded = await loadCharRefAsBase64(persona.char_ref_url, "personas", personaId);
    return encoded ? Buffer.from(encoded, "base64") : null;
  }

  async updateCharacterReference(snapshot: DashboardGuildSnapshot, personaId: number, file: File | null) {
    const persona = getPersona(snapshot, personaId);
    if (file === null) {
      const result = await configPersonaOperations.replaceCharacterReference({
        persona,
        serverDiscId: snapshot.serverDiscordId,
        attachment: null,
      });
      if (result.status !== "success") throw personaSettingsError("persona_reference_failed", 500);
      return { hasCharacterReference: false };
    }
    if (!file.type.startsWith("image/") || !file.size || file.size > PERSONA_REFERENCE_MAX_BYTES)
      throw personaSettingsError("persona_reference_invalid", 422);
    this.assertMemoryAvailable();
    this.assertQuota(reserveAvatarQuota(snapshot.serverDiscordId));
    let nextBuffer: Buffer;
    try {
      nextBuffer = await convertToPNG(Buffer.from(await file.arrayBuffer()));
    } catch (error) {
      log.warn("Dashboard persona reference conversion failed", error);
      throw personaSettingsError("persona_reference_invalid", 422);
    }
    const saved = await replaceStoredCharReference({
      entityType: "personas",
      entityId: personaId,
      previousRef: persona.char_ref_url ?? null,
      nextBuffer,
      persistNextRef: (nextRef) => personaRepository.setCharRef(personaId, nextRef),
      onPersistSuccess: () => invalidateTomoriStateCache(snapshot.serverDiscordId),
    });
    if (!saved) throw personaSettingsError("persona_reference_failed", 500);
    return { hasCharacterReference: true };
  }

  async updateAttg(snapshot: DashboardGuildSnapshot, personaId: number, value: unknown) {
    getPersona(snapshot, personaId);
    const parsed = attgSchema.safeParse(value);
    if (!parsed.success) throw personaSettingsError("persona_attg_invalid", 422);
    if (!(await personaRepository.setNaiAttg(personaId, parsed.data)))
      throw personaSettingsError("persona_attg_failed", 500);
    invalidateTomoriStateCache(snapshot.serverDiscordId);
    return { values: parsed.data };
  }

  private async loadElevenLabsVoiceTarget(serverId: number): Promise<ElevenLabsSpeechTarget | null> {
    return resolveRegisteredElevenLabsTarget({ kind: "server", ownerId: serverId });
  }

  async loadVoiceSettings(snapshot: DashboardGuildSnapshot, personaId: number, userId: number) {
    const persona = getPersona(snapshot, personaId);
    const view = await loadConfigPersonaVoiceView(persona, userId);
    const mode = voiceAssignmentMode(view);
    let options =
      mode === "sample" ? view.samples.map((sample) => ({ id: String(sample.sample_id), label: sample.name })) : [];
    let catalogUnavailable = false;
    if (mode === "elevenlabs") {
      const target = await this.loadElevenLabsVoiceTarget(snapshot.serverId);
      const catalog = target ? await fetchElevenLabsVoiceCatalog(target.apiKey) : null;
      catalogUnavailable = !catalog?.success;
      options = (catalog?.voices ?? []).map((voice) => ({ id: voice.voiceId, label: voice.name }));
      options.sort((left, right) => left.label.localeCompare(right.label));
    }
    return {
      priority: persona.voice_source_priority,
      designPrompt: savedVoiceDesignPrompt(persona) ?? "",
      inheritedDesignPrompt: persona.speech_voice_design_is_inherited ? persona.speech_voice_design_prompt : null,
      liveVoiceAvailable: view.liveVoiceAvailable === true,
      liveVoiceName: persona.gemini_live_voice_name ?? "",
      nameLimit: VOICE_NAME_MAX_LENGTH,
      maxLength: MAX_VOICE_DESIGN_PROMPT_LENGTH,
      mode,
      selectedId: (mode === "sample" ? persona.speech_voice_sample_id : persona.speech_voice_id)?.toString() ?? "",
      options,
      catalogUnavailable,
      effectiveSource: view.effectiveSource,
      effectiveTarget: view.effectiveTarget,
    };
  }

  async updateVoiceSettings(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    value: unknown,
    userId: number,
    refresh: () => Promise<DashboardGuildSnapshot>,
  ) {
    let persona = getPersona(snapshot, personaId);
    const parsed = voiceSchema.safeParse(value);
    if (!parsed.success) throw personaSettingsError("persona_voice_invalid", 422);
    if ("liveVoiceName" in parsed.data) {
      const name = parsed.data.liveVoiceName;
      const preset = name ? await resolveLivePresetName(snapshot.serverId, userId, name) : null;
      if (name && !preset)
        throw new DashboardServiceError(
          "persona_live_voice_invalid",
          422,
          localizer(dashboardLocale(), "commands.config.panel.live_voice_invalid"),
        );
      if (name) persona = getPersona(await refresh(), personaId);
      if ((persona.gemini_live_voice_name ?? null) === preset) return;
      checkDashboardWork();
      if (!(await personaRepository.setLiveVoiceName(personaId, preset)))
        throw personaSettingsError("persona_voice_failed", 500);
      invalidateTomoriStateCache(snapshot.serverDiscordId);
      return;
    }
    const { priority, designPrompt, assignment } = parsed.data;
    let assignedName: string | null = null;
    let resetSpeaker = false;
    if (assignment) {
      const view = await loadConfigPersonaVoiceView(persona, userId);
      if (assignment.mode !== voiceAssignmentMode(view)) throw personaSettingsError("persona_voice_changed", 409);
      if (assignment.mode === "elevenlabs") {
        const target = await this.loadElevenLabsVoiceTarget(snapshot.serverId);
        if (!target) throw personaSettingsError("persona_voice_changed", 409);
        if (assignment.id !== null) {
          const catalog = await fetchElevenLabsVoiceCatalog(target.apiKey);
          if (!catalog.success) throw personaSettingsError("persona_voice_catalog_unavailable", 502);
          const chosen = catalog.voices?.find((entry) => entry.voiceId === assignment.id);
          persona = getPersona(await refresh(), personaId);
          const currentTarget = await this.loadElevenLabsVoiceTarget(snapshot.serverId);
          if (
            !chosen ||
            speechTargetFingerprint(currentTarget) !== speechTargetFingerprint(target) ||
            voiceAssignmentMode(await loadConfigPersonaVoiceView(persona, userId)) !== "elevenlabs"
          )
            throw personaSettingsError("persona_voice_changed", 409);
          assignedName = chosen.name;
        }
      } else if (assignment.mode === "named") {
        assignedName = assignment.id;
      } else {
        if (assignment.id !== null) {
          const chosen = (await loadVoiceSamples(snapshot.serverId)).find((entry) => entry.sample_id === assignment.id);
          if (!chosen) throw personaSettingsError("persona_voice_changed", 409);
          assignedName = chosen.name;
        }
        resetSpeaker = view.zonos === true && isZonosDefaultSpeaker(persona.speech_voice_id);
      }
    }
    checkDashboardWork();
    const saved = await personaRepository.setVoiceConfig(personaId, {
      speech_voice_sample_id: assignment?.mode === "sample" ? assignment.id : (persona.speech_voice_sample_id ?? null),
      speech_voice_id:
        assignment && assignment.mode !== "sample"
          ? assignment.id
          : resetSpeaker
            ? null
            : (persona.speech_voice_id ?? null),
      speech_voice_name: assignment ? assignedName : (persona.speech_voice_name ?? null),
      speech_voice_design_prompt: designPrompt === undefined ? savedVoiceDesignPrompt(persona) : designPrompt || null,
      voice_source_priority: priority ?? persona.voice_source_priority,
    });
    if (!saved) throw personaSettingsError("persona_voice_failed", 500);
    invalidateTomoriStateCache(snapshot.serverDiscordId);
  }

  private async loadPresetIdentityState(snapshot: DashboardGuildSnapshot, personaId: number) {
    const persona = getPersona(snapshot, personaId);
    if (!persona.preset_lineage_id || !persona.preset_language) return { persona, preset: null, revision: null };
    const preset = await configRepository.loadPresetByReference(persona.preset_lineage_id, persona.preset_language);
    if (!preset) return { persona, preset, revision: null };
    const nudges = await naturalNudgePanelDependencies.loadPersonaConfig(personaId);
    const sprites = persona.is_pointer ? [] : await personaSpriteRepository.listForPersona(personaId);
    const revision =
      persona.is_pointer && !nudges?.has_override
        ? null
        : createHash("sha256")
            .update(
              JSON.stringify([
                personaId,
                persona.is_pointer,
                persona.preset_lineage_id,
                persona.preset_language,
                persona.persona_prompt,
                persona.persona_attributes,
                persona.attribute_list,
                persona.sample_dialogues_in,
                persona.sample_dialogues_out,
                persona.webhook_avatar_url,
                persona.char_ref_url,
                sprites,
                nudges,
                preset,
              ]),
            )
            .digest("hex");
    return { persona, preset, revision };
  }

  async loadPresetIdentity(snapshot: DashboardGuildSnapshot, personaId: number) {
    const { persona, preset, revision } = await this.loadPresetIdentityState(snapshot, personaId);
    return {
      name: preset?.persona_preset_name ?? null,
      linked: Boolean(persona.is_pointer),
      hasPreset: !!persona.preset_lineage_id,
      revision,
    };
  }

  async resyncPresetIdentity(snapshot: DashboardGuildSnapshot, personaId: number, value: unknown) {
    const parsed = presetResyncSchema.safeParse(value);
    if (!parsed.success) throw personaSettingsError("persona_preset_changed", 409);
    const { persona, preset, revision } = await this.loadPresetIdentityState(snapshot, personaId);
    if (!preset || !revision || parsed.data.revision !== revision)
      throw personaSettingsError("persona_preset_changed", 409);
    if (persona.is_pointer) {
      const status = await naturalNudgePanelDependencies.operations.clearPersonaOverride(personaId);
      if (status === "stale") throw personaSettingsError("persona_preset_changed", 409);
      if (status !== "success") throw personaSettingsError("persona_preset_failed", 500);
      return { avatarSynced: true };
    }
    const guildId = snapshot.serverDiscordId;
    const result = await configPersonaOperations.resyncToPreset({
      persona,
      preset,
      serverDiscId: guildId,
      guildIdentity: {
        setNickname: async (nickname) => (await setGuildBotNickname(guildId, nickname)).success,
        setAvatar: async (uri) => {
          const result = await setGuildBotAvatar(guildId, uri);
          return { ok: result.success, rateLimited: result.error === "rate_limited" };
        },
        currentAvatarReference: async () =>
          this.client.guilds.cache.get(guildId)?.members.me?.displayAvatarURL() ?? null,
      },
    });
    if (result.status === "stale") throw personaSettingsError("persona_preset_changed", 409);
    if (result.status !== "success") throw personaSettingsError("persona_preset_failed", 500);
    return { avatarSynced: result.avatarSynced };
  }

  async updateNamingHabits(snapshot: DashboardGuildSnapshot, personaId: number, value: unknown) {
    const persona = getPersona(snapshot, personaId);
    const parsed = namingHabitsSchema.safeParse(value);
    if (!parsed.success) throw personaSettingsError("persona_habits_invalid", 422);
    const result = await configPersonaOperations.setNamingHabits({
      persona,
      serverDiscId: snapshot.serverDiscordId,
      ...parsed.data,
    });
    if (result.status === "invalid-config") throw personaSettingsError("persona_habits_invalid", 422);
    if (result.status !== "success") throw personaSettingsError("persona_habits_failed", 500);
    return parsed.data;
  }

  private async loadConditioningGroups(snapshot: DashboardGuildSnapshot, personaId: number) {
    const lineageId = getPersona(snapshot, personaId).persona_lineage_id;
    if (!lineageId) throw personaSettingsError("naming_persona_missing", 404);
    const groups = await conditioningMemoryRepository.loadGroupsForPersona(snapshot.serverId, lineageId);
    return { lineageId, groups: groups.filter(({ reasonText }) => reasonText.trim().length > 0) };
  }

  async listConditioning(snapshot: DashboardGuildSnapshot, personaId: number) {
    const { groups } = await this.loadConditioningGroups(snapshot, personaId);
    return groups.map((group) => ({
      id: computeConditioningRemoveFingerprint(personaId, [group]),
      type: group.conditioningType,
      action: group.actionKey,
      reason: group.reasonText,
      count: group.totalCount,
    }));
  }

  async removeConditioning(snapshot: DashboardGuildSnapshot, personaId: number, id: string) {
    const { lineageId, groups } = await this.loadConditioningGroups(snapshot, personaId);
    const group = groups.find((entry) => computeConditioningRemoveFingerprint(personaId, [entry]) === id);
    if (!group) throw personaSettingsError("persona_conditioning_changed", 409);
    const { conditioningType, actionKey, reasonNormalized } = group;
    const result = await configPersonaOperations.removeConditioning({
      serverId: snapshot.serverId,
      personaLineageId: lineageId,
      groups: [{ conditioningType, actionKey, reasonNormalized }],
    });
    if (result.status !== "success") throw personaSettingsError("persona_conditioning_failed", 409);
  }

  async create(snapshot: DashboardGuildSnapshot, guild: Guild, actorDiscordId: string, value: unknown) {
    this.assertMemoryAvailable();
    this.assertQuota(reservePersonaQuota(actorDiscordId));
    const parsed = createPersonaSchema.safeParse(value);
    if (!parsed.success) {
      throw new DashboardServiceError(
        "invalid_persona",
        422,
        parsed.error.issues[0]?.code === "custom"
          ? parsed.error.issues[0].message
          : localizer(dashboardLocale(), "general.dashboard.message_invalid_persona"),
      );
    }
    if (!validateAttribute(parsed.data.description).isValid) {
      throw new DashboardServiceError(
        "invalid_persona",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_the_persona_description_is_invalid"),
      );
    }
    if (parsed.data.sampleInput && !validateSampleDialogue(parsed.data.sampleInput).isValid) {
      throw new DashboardServiceError(
        "invalid_persona",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_the_sample_user_message_is_invalid"),
      );
    }
    if (parsed.data.sampleOutput && !validateSampleDialogue(parsed.data.sampleOutput).isValid) {
      throw new DashboardServiceError(
        "invalid_persona",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_the_sample_persona_reply_is_invalid"),
      );
    }

    const triggerWords = dedupeTriggerWords([parsed.data.nickname, ...parsed.data.triggerWords], { lowercase: false });
    const presetData: PresetExportData = {
      tomori_nickname: parsed.data.nickname,
      attribute_list: [parsed.data.description],
      attribute_public_flags: [false],
      sample_dialogues_in: parsed.data.sampleInput ? [parsed.data.sampleInput] : [],
      sample_dialogues_out: parsed.data.sampleOutput ? [parsed.data.sampleOutput] : [],
      trigger_words: triggerWords,
      persona_prompt: parsed.data.personaPrompt,
    };
    return this.importPreset(snapshot, guild, presetData, null, "fork");
  }

  async import(
    snapshot: DashboardGuildSnapshot,
    guild: Guild,
    actorDiscordId: string,
    file: File,
    identityMode: "preserve" | "fork",
  ) {
    validatePresetUpload(file);
    this.assertMemoryAvailable();
    this.assertQuota(reserveImportQuota(actorDiscordId));
    const buffer = Buffer.from(await file.arrayBuffer());
    const parsed = parsePresetImport(file, buffer);
    return this.importPreset(snapshot, guild, parsed.presetData, parsed.avatar, identityMode);
  }

  async replaceAttributes(snapshot: DashboardGuildSnapshot, personaId: number, value: unknown): Promise<void> {
    const parsed = attributesSchema.safeParse(value);
    if (!parsed.success) {
      throw new DashboardServiceError(
        "invalid_attributes",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_one_or_more_persona_attributes_are_invalid"),
      );
    }
    const texts = parsed.data.attributes.map((attribute) => attribute.text);
    try {
      if (
        !(await this.core.updatePersonaAttributes(
          snapshot,
          personaId,
          texts,
          parsed.data.attributes.map((attribute) => attribute.isPublic),
          parsed.data.expectedAttributes,
        ))
      )
        throw new DashboardServiceError(
          "persona_update_failed",
          500,
          localizer(dashboardLocale(), "general.dashboard.message_persona_attributes_could_not_be_saved"),
        );
    } catch (error) {
      if (error instanceof PersonaEditConflictError)
        throw new DashboardServiceError(
          "persona_edit_conflict",
          409,
          localizer(dashboardLocale(), "general.dashboard.persona_edit_conflict"),
        );
      throw error;
    }
  }

  async addDialogue(snapshot: DashboardGuildSnapshot, personaId: number, value: unknown): Promise<void> {
    const parsed = this.parseDialogue(value);
    const persona = getPersona(snapshot, personaId);
    if (
      !presetExportDataSchema.shape.sample_dialogues_in.safeParse([
        ...(persona.sample_dialogues_in ?? []),
        parsed.input,
      ]).success ||
      !presetExportDataSchema.shape.sample_dialogues_out.safeParse([
        ...(persona.sample_dialogues_out ?? []),
        parsed.output,
      ]).success
    ) {
      throw new DashboardServiceError(
        "dialogue_limit",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_this_persona_has_reached_the_sample_dialogue"),
      );
    }
    if (!(await this.core.addPersonaSampleDialogue(snapshot, personaId, parsed.input, parsed.output))) {
      throw new DashboardServiceError(
        "persona_update_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.message_sample_dialogue_could_not_be_added"),
      );
    }
  }

  async updateDialogue(
    snapshot: DashboardGuildSnapshot,
    personaId: number,
    index: number,
    value: unknown,
  ): Promise<void> {
    const parsed = this.parseDialogue(value);
    const persona = getPersona(snapshot, personaId);
    if (index < 0 || index >= (persona.sample_dialogues_in?.length ?? 0)) {
      throw new DashboardServiceError(
        "dialogue_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.message_sample_dialogue_not_found"),
      );
    }
    if (!(await this.core.updatePersonaSampleDialogue(snapshot, personaId, index, parsed.input, parsed.output))) {
      throw new DashboardServiceError(
        "persona_update_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.message_sample_dialogue_could_not_be_saved"),
      );
    }
  }

  async removeDialogue(snapshot: DashboardGuildSnapshot, personaId: number, index: number): Promise<void> {
    const persona = getPersona(snapshot, personaId);
    if (index < 0 || index >= (persona.sample_dialogues_in?.length ?? 0)) {
      throw new DashboardServiceError(
        "dialogue_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.message_sample_dialogue_not_found"),
      );
    }
    if (!(await this.core.removePersonaSampleDialogue(snapshot, personaId, index))) {
      throw new DashboardServiceError(
        "persona_update_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.message_sample_dialogue_could_not_be_removed"),
      );
    }
  }

  async setAvatar(snapshot: DashboardGuildSnapshot, guild: Guild, personaId: number, file: File): Promise<void> {
    const persona = getPersona(snapshot, personaId);
    if (file.size <= 0 || file.size > MAX_AVATAR_BYTES || !file.type.startsWith("image/")) {
      throw new DashboardServiceError(
        "invalid_avatar",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_use_a_png_jpeg_or_gif_within"),
      );
    }
    const extension = file.name.toLowerCase().split(".").pop();
    if (!extension || !["png", "jpg", "jpeg", "gif"].includes(extension)) {
      throw new DashboardServiceError(
        "invalid_avatar",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_use_a_png_jpeg_or_gif_image"),
      );
    }
    this.assertMemoryAvailable();
    this.assertQuota(reserveAvatarQuota(guild.id));
    const png = await convertToPNG(Buffer.from(await file.arrayBuffer())).catch(() => null);
    if (!png)
      throw new DashboardServiceError(
        "invalid_avatar",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_the_avatar_image_could_not_be_decoded"),
      );
    if (!(await this.core.materializePersona(snapshot, personaId))) {
      throw new DashboardServiceError(
        "persona_update_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.message_persona_could_not_be_prepared_for_editing"),
      );
    }

    if (!persona.is_alter) {
      await this.updateMainAvatar(guild.id, png);
      if (persona.webhook_avatar_url) await deletePersonaAvatarFromStorage(persona.webhook_avatar_url);
      await this.core.setPersonaAvatarReference(snapshot, personaId, null);
      return;
    }

    const storedUrl = await uploadPersonaAvatarToStorage({
      personaId,
      serverDiscId: snapshot.serverDiscordId,
      label: "dashboard avatar",
      buffer: png,
    });
    if (!storedUrl)
      throw new DashboardServiceError(
        "avatar_storage_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.message_avatar_storage_failed"),
      );
    if (!(await this.core.setPersonaAvatarReference(snapshot, personaId, storedUrl))) {
      await deletePersonaAvatarFromStorage(storedUrl);
      throw new DashboardServiceError(
        "persona_update_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.message_avatar_reference_could_not_be_saved"),
      );
    }
    if (persona.webhook_avatar_url && persona.webhook_avatar_url !== storedUrl) {
      await deletePersonaAvatarFromStorage(persona.webhook_avatar_url);
    }
  }

  async removeAvatar(snapshot: DashboardGuildSnapshot, guild: Guild, personaId: number): Promise<void> {
    const persona = getPersona(snapshot, personaId);
    this.assertMemoryAvailable();
    this.assertQuota(reserveAvatarQuota(guild.id));
    if (!persona.is_alter) await this.updateMainAvatar(guild.id, null);
    if (persona.webhook_avatar_url) await deletePersonaAvatarFromStorage(persona.webhook_avatar_url);
    if (!(await this.core.setPersonaAvatarReference(snapshot, personaId, null))) {
      throw new DashboardServiceError(
        "persona_update_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.message_avatar_could_not_be_removed"),
      );
    }
  }

  async remove(snapshot: DashboardGuildSnapshot, personaId: number): Promise<void> {
    const persona = getPersona(snapshot, personaId);
    if (!persona.is_alter) {
      throw new DashboardServiceError(
        "main_persona_required",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_the_main_persona_cannot_be_deleted"),
      );
    }
    if (!(await this.core.removePersona(snapshot, personaId))) {
      throw new DashboardServiceError(
        "persona_delete_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.message_persona_could_not_be_deleted"),
      );
    }
    if (persona.webhook_avatar_url) await deletePersonaAvatarFromStorage(persona.webhook_avatar_url);
  }

  private parseDialogue(value: unknown): { input: string; output: string } {
    const parsed = dialogueSchema.safeParse(value);
    if (!parsed.success) {
      throw new DashboardServiceError(
        "invalid_dialogue",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_both_sample_dialogue_messages_are_required"),
      );
    }
    return parsed.data;
  }

  private assertMemoryAvailable(): void {
    if (memoryGuard.checkMemory().status === "critical") {
      throw new DashboardServiceError(
        "memory_pressure",
        503,
        localizer(dashboardLocale(), "general.dashboard.message_the_bot_is_under_heavy_memory_pressure"),
      );
    }
  }

  private assertQuota(result: { allowed: boolean; resetAt?: number }): void {
    if (!result.allowed) {
      const retry = result.resetAt ? ` Try again after ${new Date(result.resetAt).toISOString()}.` : "";
      throw new DashboardServiceError("persona_rate_limited", 429, `The persona operation limit was reached.${retry}`);
    }
  }

  private async importPreset(
    snapshot: DashboardGuildSnapshot,
    guild: Guild,
    presetData: PresetExportData,
    avatarImageBuffer: Buffer | null,
    identityMode: "preserve" | "fork",
  ) {
    const validation = presetRepository.validatePresetData(presetData);
    if (!validation.valid || !validation.data) {
      throw new DashboardServiceError(
        "invalid_persona",
        422,
        validation.error || localizer(dashboardLocale(), "general.dashboard.message_invalid_persona_data"),
      );
    }
    checkDashboardWork();
    const result = await importAlterPreset({
      client: this.client,
      guild,
      serverDiscId: snapshot.serverDiscordId,
      presetData: validation.data,
      identityMode,
      avatarImageBuffer,
    });
    if (!result.ok) {
      const messages = {
        limit_reached: localizer(
          dashboardLocale(),
          "general.dashboard.message_this_server_has_reached_its_persona_limit",
        ),
        no_triggers: localizer(dashboardLocale(), "commands.persona.import.alter_no_triggers_retry"),
        no_main_persona: localizer(
          dashboardLocale(),
          "general.dashboard.message_a_main_persona_is_required_before_creating",
        ),
        name_conflict: localizer(
          dashboardLocale(),
          "general.dashboard.message_a_persona_with_that_name_already_exists",
        ),
        config_failed: localizer(
          dashboardLocale(),
          "general.dashboard.message_the_persona_configuration_could_not_be_created",
        ),
        insert_failed: localizer(dashboardLocale(), "general.dashboard.message_the_persona_could_not_be_created"),
      } as const;
      throw new DashboardServiceError("persona_import_failed", 422, messages[result.reason]);
    }
    return { personaId: result.personaId, nickname: result.nickname };
  }

  private async updateMainAvatar(guildId: string, avatar: Buffer | null): Promise<void> {
    const token = this.client.token ?? process.env.DISCORD_TOKEN;
    if (!token)
      throw new DashboardServiceError(
        "discord_unavailable",
        503,
        localizer(dashboardLocale(), "general.dashboard.message_discord_credentials_are_unavailable"),
      );
    const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/@me`, {
      method: "PATCH",
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ avatar: avatar ? `data:image/png;base64,${avatar.toString("base64")}` : null }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!response?.ok) {
      throw new DashboardServiceError(
        "discord_avatar_failed",
        502,
        localizer(dashboardLocale(), "general.dashboard.message_discord_rejected_the_main_persona_avatar"),
      );
    }
  }
}
