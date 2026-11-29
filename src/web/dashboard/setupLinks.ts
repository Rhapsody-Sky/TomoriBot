import { localizer } from "@/utils/text/localizer";
import type { LocalizerVariables } from "@/types/discord/global";
import { getDashboardRuntimeConfig } from "./runtimeConfig";

export const DASHBOARD_SETUP_PATH = "/settings/setup";
export const DASHBOARD_SETUP_API = "/settings/api/setup";

export interface SetupTarget {
  kind: "server" | "dm" | "personal" | "provider";
  guildId?: string;
}

export function parseSetupTarget(query: URLSearchParams): SetupTarget | null {
  const kind = query.get("case");
  const guildId = query.get("guild") ?? undefined;
  if (guildId !== undefined && !/^\d{17,20}$/.test(guildId)) return null;
  if (kind === "server") return guildId ? { kind, guildId } : null;
  if (kind === "dm") return guildId === undefined ? { kind } : null;
  if (kind === "personal" || kind === "provider") return { kind, guildId };
  return null;
}

export function setupQuery({ kind, guildId }: SetupTarget): string {
  const query = new URLSearchParams({ case: kind });
  if (guildId) query.set("guild", guildId);
  return query.toString();
}

const initialSetupNotices = new Set([
  "general.errors.tomori_not_setup_description",
  "events.addBot.setup_prompt_description",
  "commands.config.panel.not_setup",
  "commands.config.panel.not_setup_dm",
  "commands.providers.not_setup",
  "commands.providers.not_setup_dm",
  "commands.moderation.not_setup",
  "commands.st-presets.not_setup",
  "commands.setup.wizard.session_ended_description",
  "commands.setup.wizard.commit_failed_description",
  "commands.nuke.success_full_description",
  "commands.impersonate.no_personas_description",
  "commands.data.export.error_no_server_data",
  "commands.data.export.error_no_server_config",
  "commands.data.export.error_no_personality_data",
  "commands.data.import.error_no_server_data",
  "commands.data.delete.no_server_data_description",
  "commands.persona.export.error_no_server_data",
  "commands.persona.export.error_no_preset_data",
  "commands.persona.import.error_no_server_data",
  "commands.setup.wizard.intro",
  "commands.setup.wizard.intro_ready",
]);

export function appendDashboardSetupLink(
  locale: string,
  description: string,
  key: string,
  guildId: string | null | undefined,
): string {
  const config = getDashboardRuntimeConfig();
  if (!config.enabled) return description;
  let target: SetupTarget;
  if (initialSetupNotices.has(key)) {
    target = guildId ? { kind: "server", guildId } : { kind: "dm" };
  } else if (
    key === "general.errors.personal_provider_required_description" ||
    key === "general.errors.personal_provider_credentials_error_description" ||
    key === "commands.personal.config.no_text_providers" ||
    key === "commands.personal.config.no_text_providers_fallbacks"
  ) {
    target = { kind: "personal", guildId: guildId ?? undefined };
  } else if (
    key === "general.errors.api_key_missing_description" ||
    key === "general.errors.api_key_error_description" ||
    key === "commands.nuke.success_preserved_description"
  ) {
    target = { kind: "provider", guildId: guildId ?? undefined };
  } else {
    return description;
  }
  const url = URL.parse(`${config.publicUrl}${DASHBOARD_SETUP_PATH}?${setupQuery(target)}`);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return description;
  return `${description}\n\n[${localizer(locale, "general.dashboard.setup_discord_link")}](${url.href.replaceAll("(", "%28").replaceAll(")", "%29")})`;
}

export function localizedDashboardSetupNotice(
  locale: string,
  key: string,
  guildId: string | null | undefined,
  variables?: LocalizerVariables,
): string {
  const description = localizer(locale, key, variables);
  return guildId === undefined ? description : appendDashboardSetupLink(locale, description, key, guildId);
}
