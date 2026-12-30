import { localizer } from "@/utils/text/localizer";
import type { PresetExportData } from "@/types/preset/presetExport";
import { validatePNGBuffer } from "@/utils/image/avatarHelper";
import { extractMetadataFromPNG, extractSillyTavernMetadataFromPNG } from "@/utils/image/pngMetadata";
import { presetRepository } from "@/utils/db/repositories/PresetRepository";

type PersonaCardSource = "tomori-png" | "tomori-json" | "sillytavern-png" | "sillytavern-json";

export type PersonaCardResolution =
  | {
      ok: true;
      avatarImageBuffer: Buffer | null;
      presetData: PresetExportData;
      source: PersonaCardSource;
      sourceJson?: unknown;
    }
  | {
      ok: false;
      reason: "invalid_png" | "missing_metadata" | "invalid_json" | "invalid_card" | "conversion_failed";
      validationError?: string;
      debugText?: string;
      source?: "png" | "json";
    };

export function localizePersonaImportError(locale: string, errorString: string): string {
  const parts = errorString.split("|");
  const key = parts[0];

  if (parts.length === 1) {
    return localizer(locale, key);
  }

  if (
    key === "commands.persona.import.error_invalid_attribute" ||
    key === "commands.persona.import.error_invalid_dialogue_in" ||
    key === "commands.persona.import.error_invalid_dialogue_out" ||
    key === "commands.persona.import.error_invalid_trigger_word"
  ) {
    return localizer(locale, key, { details: parts[1] });
  }
  if (key === "commands.persona.import.error_incompatible_version") {
    return localizer(locale, key, { expected: parts[1], actual: parts[2] });
  }
  if (key === "commands.persona.import.error_invalid_type") {
    return localizer(locale, key, { type: parts[1] });
  }
  if (key === "commands.persona.import.error_nickname_too_long") {
    return localizer(locale, key, { max: parts[1] });
  }
  if (key === "commands.persona.import.error_name_conflict") {
    return localizer(locale, key, { name: parts[1] });
  }

  return localizer(locale, key);
}

function parseJsonBuffer(buffer: Buffer): unknown {
  const rawText = buffer
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trim();
  return JSON.parse(rawText);
}

export function buildSillyTavernDebugText(options: {
  conversionError?: string;
  decodedFromBase64?: boolean;
  decodedValueLength?: number;
  metadataKey?: string;
  parsedJson: unknown;
  rawValueLength?: number;
  sourceLabel: string;
}): string {
  const parsedPretty = JSON.stringify(options.parsedJson, null, 2) ?? String(options.parsedJson);
  const parsedRootKeys =
    options.parsedJson && typeof options.parsedJson === "object" && !Array.isArray(options.parsedJson)
      ? Object.keys(options.parsedJson as Record<string, unknown>)
      : [];

  return [
    "TomoriBot Persona Import - SillyTavern Debug Decode",
    `Source: ${options.sourceLabel}`,
    ...(options.metadataKey ? [`Detected metadata key: ${options.metadataKey}`] : []),
    ...(typeof options.decodedFromBase64 === "boolean"
      ? [`Decoded from base64: ${options.decodedFromBase64 ? "yes" : "no"}`]
      : []),
    ...(options.conversionError
      ? [`Conversion error: ${options.conversionError}`]
      : ["Conversion error: (none - decode only mode)"]),
    ...(typeof options.rawValueLength === "number" ? [`Raw metadata length: ${options.rawValueLength}`] : []),
    ...(typeof options.decodedValueLength === "number" ? [`Decoded text length: ${options.decodedValueLength}`] : []),
    `Parsed root keys: ${parsedRootKeys.length > 0 ? parsedRootKeys.join(", ") : "(none/object not detected)"}`,
    "",
    "=== Parsed JSON ===",
    parsedPretty,
  ].join("\n");
}

export function resolvePersonaCardFile(
  fileName: string,
  buffer: Buffer,
  maxFileSize: number,
  mimeType?: string,
): PersonaCardResolution {
  const normalizedName = fileName.toLowerCase();
  if (buffer.length > maxFileSize) return { ok: false, reason: "invalid_card" };

  if (mimeType === "image/png" || normalizedName.endsWith(".png")) {
    const pngValidation = validatePNGBuffer(buffer, maxFileSize);
    if (!pngValidation.isValid) {
      return { ok: false, reason: "invalid_png" };
    }

    const nativeMetadata = extractMetadataFromPNG(buffer);
    if (nativeMetadata) {
      const validation = presetRepository.validatePresetFile(nativeMetadata);
      return validation.valid && validation.data
        ? { ok: true, avatarImageBuffer: buffer, presetData: validation.data, source: "tomori-png" }
        : { ok: false, reason: "invalid_card", source: "png", validationError: validation.error };
    }

    const sillyTavernData = extractSillyTavernMetadataFromPNG(buffer);
    if (!sillyTavernData) {
      return { ok: false, reason: "missing_metadata" };
    }

    const conversion = presetRepository.convertSillyTavernMetadataToPresetData(sillyTavernData);
    if (!conversion.success) {
      return {
        ok: false,
        reason: "conversion_failed",
        validationError: conversion.error,
        source: "png",
        debugText: buildSillyTavernDebugText({
          conversionError: conversion.error,
          decodedFromBase64: sillyTavernData.decodedFromBase64,
          decodedValueLength: sillyTavernData.decodedValue.length,
          metadataKey: sillyTavernData.metadataKey,
          parsedJson: sillyTavernData.parsedJson,
          rawValueLength: sillyTavernData.rawValue.length,
          sourceLabel: "PNG metadata",
        }),
      };
    }

    return {
      ok: true,
      avatarImageBuffer: buffer,
      presetData: conversion.data,
      source: "sillytavern-png",
      sourceJson: sillyTavernData.parsedJson,
    };
  }

  if (!normalizedName.endsWith(".json")) return { ok: false, reason: "invalid_card" };
  let parsedJson: unknown;
  try {
    parsedJson = parseJsonBuffer(buffer);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }

  const validation = presetRepository.validatePresetFile(parsedJson);
  if (validation.valid && validation.data) {
    return { ok: true, avatarImageBuffer: null, presetData: validation.data, source: "tomori-json" };
  }

  if (!presetRepository.looksLikeSillyTavernCardJson(parsedJson)) {
    return { ok: false, reason: "invalid_card", validationError: validation.error };
  }

  const conversion = presetRepository.convertSillyTavernJsonToPresetData(parsedJson);
  if (!conversion.success) {
    return {
      ok: false,
      reason: "conversion_failed",
      validationError: conversion.error,
      source: "json",
      debugText: buildSillyTavernDebugText({
        conversionError: conversion.error,
        parsedJson,
        sourceLabel: "JSON attachment",
      }),
    };
  }

  return {
    ok: true,
    avatarImageBuffer: null,
    presetData: conversion.data,
    source: "sillytavern-json",
    sourceJson: parsedJson,
  };
}
