import type { LorebookEntryInput, LorebookEntryRow } from "@/modules/lorebooks/db/types";
import type { TomoriPresetRow, TomoriState } from "@/types/db/schema";
import type { PresetExportData } from "@/types/preset/presetExport";
import { invalidatePersonaSpriteCache } from "@/utils/cache/personaSpriteCache";
import { invalidateTomoriStateCache } from "@/utils/cache/tomoriStateCache";
import { personaRepository, personaSpriteRepository } from "@/utils/db/repositories";
import { setGuildBotAvatar, setGuildBotNickname } from "@/utils/discord/guildIdentity";
import { convertToPNG } from "@/utils/image/imageProcessor";
import {
  deletePersonaAvatarFromStorage,
  deletePersonaSpriteFromStorage,
  uploadPersonaAvatarToStorage,
} from "@/utils/storage/avatarStorage";
import { getBaseTriggerWords } from "@/utils/text/localizer";
import { dedupeTriggerWords } from "@/utils/text/triggerWords";

export type PersonaReplacementSource =
  | { kind: "preset"; preset: TomoriPresetRow; avatar: Buffer | null }
  | { kind: "card"; card: PresetExportData; avatar: Buffer | null };

export async function replacePersonaCharacter(options: {
  persona: TomoriState;
  guildId: string;
  locale: string;
  source: PersonaReplacementSource;
  lorebookEntries?: readonly LorebookEntryInput[];
  expectedLorebookEntries?: readonly LorebookEntryRow[];
}) {
  const { persona, guildId, locale, source, lorebookEntries, expectedLorebookEntries } = options;
  const personaId = persona.persona_id;
  const lineageId = Number(persona.persona_lineage_id);
  if (!personaId || !Number.isSafeInteger(lineageId) || lineageId <= 0) return null;

  const avatar =
    source.avatar && (source.kind === "card" || !persona.is_alter) ? await convertToPNG(source.avatar) : null;
  const previousSprites = await personaSpriteRepository.listForPersona(personaId);
  let previousAvatarUrl = persona.webhook_avatar_url;
  let avatarUrl: string | undefined;
  let nickname: string;
  if (source.kind === "card") {
    nickname = source.card.tomori_nickname;
    if (avatar) {
      const uploaded = await uploadPersonaAvatarToStorage({
        personaId,
        serverDiscId: guildId,
        label: "persona replacement",
        buffer: avatar,
      });
      if (!uploaded) return null;
      avatarUrl = uploaded;
    }
    const replaced = await personaRepository.replaceCharacterFromCard({
      personaId,
      serverId: persona.server_id,
      card: source.card,
      locale,
      expectedLineageId: lineageId,
      expectedLorebookEntries,
      lorebookEntries,
      avatarUrl,
    });
    if (!replaced) {
      if (avatarUrl) await deletePersonaAvatarFromStorage(avatarUrl);
      return null;
    }
    previousAvatarUrl = replaced.previousAvatarUrl;
  } else {
    nickname = source.preset.persona_preset_name;
    const triggers = source.preset.preset_trigger_words;
    const replaced = await personaRepository.applyPresetPointerToPersona({
      personaId,
      replaceCharacterConfig: true,
      nickname,
      preset: source.preset,
      personaLineageId: lineageId,
      expectedServerId: persona.server_id,
      expectedLineageId: lineageId,
      expectedLorebookEntries,
      lorebookEntries,
      triggerWords: dedupeTriggerWords(triggers?.length ? triggers : getBaseTriggerWords(locale), { lowercase: false }),
      personaPrompt: source.preset.persona_preset_desc,
    });
    if (!replaced) return null;
  }

  invalidateTomoriStateCache(guildId);
  invalidatePersonaSpriteCache(personaId);
  await Promise.all(previousSprites.map((sprite) => deletePersonaSpriteFromStorage(sprite.avatar_url)));
  if (previousAvatarUrl && (source.kind === "preset" || (avatarUrl && avatarUrl !== previousAvatarUrl))) {
    await deletePersonaAvatarFromStorage(previousAvatarUrl);
  }

  if (persona.is_alter) return { personaId, identitySync: null };
  const nicknameResult = await setGuildBotNickname(guildId, nickname);
  const avatarResult =
    avatar || source.kind === "preset"
      ? await setGuildBotAvatar(guildId, avatar ? `data:image/png;base64,${avatar.toString("base64")}` : null)
      : null;
  if (source.kind === "preset" && avatarResult?.success) {
    await personaRepository.markServerMainAvatarSynced(guildId);
  }
  return {
    personaId,
    identitySync: { nicknameUpdated: nicknameResult.success, avatarUpdated: avatarResult?.success ?? true },
  };
}
