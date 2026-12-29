import { z } from "zod";
import { invalidateTomoriStateCache } from "@/utils/cache/tomoriStateCache";
import { invalidateUserCache } from "@/utils/cache/userCache";
import { imageModelRepo } from "@/utils/db/repositories/ImageModelRepository";
import type { OpenRouterModelScope } from "@/utils/db/repositories/LlmModelRepository";
import { imageLabel, imageModelPageFingerprint } from "@/utils/discord/ui/imageModelPicker";
import { generationModelValue } from "@/utils/provider/generationModels";
import { findProviderRequestDeniedError, getProviderRequestFailureCopy } from "@/utils/provider/providerUsage";
import {
  imageModelSnapshot,
  isTextToImageModel,
  loadImageModelOptions,
  validateImageModel,
} from "@/utils/provider/usableImageModels";
import { localizer } from "@/utils/text/localizer";
import { checkDashboardWork } from "./cluster";
import { DashboardServiceError } from "./errors";
import { dashboardLocale } from "./locale";

const selection = z.strictObject({
  version: z.string(),
  enabled: z.array(z.string()),
  defaultModel: z.string().nullable(),
});

export async function loadDashboardImageModels(scope: OpenRouterModelScope) {
  const models = await loadImageModelOptions(scope);
  if (!models.length) return null;
  return {
    version: imageModelPageFingerprint(scope, models),
    options: models.map((model) => ({
      value: generationModelValue(model),
      label: imageLabel(model),
      provider: model.provider,
      kind: model.kind === "image-nai" ? "image_nai" : "image",
      enabled: model.enabled,
      eligible: isTextToImageModel(model),
      selected: model.isExplicitDefault === true,
      automatic: model.isDefault === true && !model.isExplicitDefault,
    })),
  };
}

export async function saveDashboardImageModels(
  scope: OpenRouterModelScope,
  value: unknown,
  discordId: string,
  stillAuthorized: () => Promise<boolean>,
) {
  const locale = dashboardLocale();
  const stale = () =>
    new DashboardServiceError("image_models_stale", 409, localizer(locale, "commands.config.panel.image_models_stale"));
  const request = selection.safeParse(value);
  if (!request.success) throw stale();
  const { version, enabled, defaultModel } = request.data;
  const catalog = await loadImageModelOptions(scope);
  if (!catalog.length || imageModelPageFingerprint(scope, catalog) !== version) throw stale();
  const desired = new Set(enabled);
  const models = catalog.filter((model) => desired.has(generationModelValue(model)));
  const pinned = models.find((model) => generationModelValue(model) === defaultModel);
  if (models.length !== enabled.length || (defaultModel !== null && (!pinned || !isTextToImageModel(pinned))))
    throw stale();

  try {
    for (const model of models) {
      if (model.enabled && (model !== pinned || model.isExplicitDefault)) continue;
      checkDashboardWork();
      if (!(await validateImageModel(scope, model))) throw stale();
    }
  } catch (error) {
    const denied = findProviderRequestDeniedError(error);
    if (!denied) throw error;
    const copy = getProviderRequestFailureCopy(denied, locale);
    throw new DashboardServiceError("image_model_denied", 403, copy.description);
  }
  if (!(await stillAuthorized()))
    throw new DashboardServiceError(
      "guild_forbidden",
      403,
      localizer(locale, "general.dashboard.server_memory_server_unavailable"),
    );
  checkDashboardWork();
  if (!(await imageModelRepo.setEnabled(scope, models, catalog.map(imageModelSnapshot), pinned ?? null))) throw stale();
  if (scope.kind === "server") invalidateTomoriStateCache(discordId);
  else invalidateUserCache(discordId);
}
