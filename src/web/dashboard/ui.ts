import { existsSync } from "node:fs";
import { BASE_PATH } from "./http";
import { escapeToBuffer } from "hono/utils/html";
import english from "@/locales/en-US/general";
import { CAPABILITY_KEYS } from "@/utils/discord/ui/providersPanel";
import { getLocaleEndonym, getSupportedLocales, localizer } from "@/utils/text/localizer";
import { dashboardLocale } from "./locale";

const catalogs = new Map<string, string>();
const videos = ["zaya", "tomori", "nerine", "ren", "aphel", "lilya", "locke", "rina"].filter((name) =>
  existsSync(`src/web/dashboard/assets/${name}-login.mp4`),
);

function interfaceCopy(locale: string) {
  const cached = catalogs.get(locale);
  if (cached) return cached;
  const keys = Object.keys(english.general.dashboard).filter((key) => key.startsWith("interface_"));
  const catalog = Object.fromEntries(
    keys.map((key) => [key.slice("interface_".length), localizer(locale, `general.dashboard.${key}`)]),
  );
  const languages = getSupportedLocales().map((value) => ({ value, label: getLocaleEndonym(value) }));
  const serialized = JSON.stringify({
    ...catalog,
    preview: localizer(locale, "general.dashboard.site_preview"),
    provider_secret_placeholder: localizer(locale, "commands.providers.api_key_placeholder"),
    endpoint_token_placeholder: localizer(locale, "commands.providers.endpoint_auth-token_placeholder"),
    modelExamples: Object.fromEntries(
      Object.entries(CAPABILITY_KEYS).map(([capability, keys]) => [capability, localizer(locale, keys.placeholder)]),
    ),
    endpoint_active_hint: localizer(
      locale,
      "general.dashboard.message_select_a_different_text_provider_before_removing",
    ),
    endpoint_model_optional_hint: localizer(locale, "commands.providers.optional_model_code_description"),
    endpoint_model_text_format: localizer(locale, "commands.providers.model_text_request_format_label"),
    endpoint_model_text_format_hint: localizer(locale, "commands.providers.model_text_request_format_description"),
    endpoint_model_chat: localizer(locale, "commands.providers.text_request_formats.chat-completions"),
    endpoint_model_responses: localizer(locale, "commands.providers.text_request_formats.responses"),
    endpoint_model_image_format: localizer(locale, "commands.providers.model_image_request_format_label"),
    endpoint_model_images: localizer(locale, "commands.providers.image_request_formats.images"),
    endpoint_model_purpose: localizer(locale, "commands.providers.model_image_purpose_label"),
    endpoint_model_purpose_hint: localizer(locale, "commands.providers.model_image_purpose_description"),
    endpoint_model_purpose_example: localizer(locale, "commands.providers.model_image_purpose_example"),
    endpoint_model_language: localizer(locale, "commands.providers.model_transcription_language_label"),
    endpoint_model_language_hint: localizer(locale, "commands.providers.model_transcription_language_description"),
    endpoint_model_markup_paired: localizer(locale, "commands.providers.script_markups.paired-tags"),
    usable_image_models: localizer(locale, "commands.config.panel.image_models_group"),
    image_auto: localizer(locale, "commands.config.panel.image_default_auto"),
    image_saved: localizer(locale, "commands.config.panel.image_models_updated"),
    voice_name_label: localizer(locale, "commands.config.panel.voice_name_label"),
    voice_name_help: localizer(locale, "commands.config.panel.voice_name_help"),
    live_voice_title: localizer(locale, "commands.config.panel.live_voice_title"),
    live_voice_label: localizer(locale, "commands.config.panel.live_voice_label"),
    live_voice_help: localizer(locale, "commands.config.panel.live_voice_help"),
    live_voice_default: localizer(locale, "commands.config.panel.live_voice_default_value"),
    skill_name: localizer(locale, "commands.skills.name"),
    skill_purpose: localizer(locale, "commands.skills.purpose"),
    skill_purpose_description: localizer(locale, "commands.skills.purpose_description").replaceAll("`", ""),
    skill_prompt: localizer(locale, "commands.skills.prompt"),
    skill_empty: localizer(locale, "commands.skills.empty_title"),
    skill_remove_description: localizer(locale, "commands.skills.remove.confirm_description"),
    skill_removed: localizer(locale, "commands.skills.remove.success_title"),
    endpoint_model_required_hint: localizer(locale, "commands.providers.model_code_description"),
    endpoint_decision_limit_hint: localizer(locale, "commands.providers.decision_input_limit_description"),
    languages,
    request_failed: localizer(locale, "general.dashboard.message_dashboard_request_failed"),
  }).replaceAll("<", "\\u003c");
  catalogs.set(locale, serialized);
  return serialized;
}

export function renderDashboardHtml(
  content?: string,
  standalone?: { locale: string; title: string; setupForm?: boolean },
): string {
  const locale = standalone?.locale ?? dashboardLocale();
  const loadingTitle = [""];
  escapeToBuffer(localizer(locale, "general.dashboard.interface_entry_loading"), loadingTitle);
  const title = [""];
  escapeToBuffer(standalone?.title ?? "TomoriBot Control Room", title);
  return `<!doctype html>
<html lang="${locale}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <meta name="color-scheme" content="dark light">
    <meta name="theme-color" content="#16131c">
    <title>${title.join("")}</title>
    <link rel="icon" href="/settings/assets/tomori_companion_logo.svg">
    <link rel="stylesheet" href="/settings/assets/ui-kit.css?v=3">
    <link rel="stylesheet" href="/settings/assets/dashboard.css?v=7">
    <link rel="stylesheet" href="/settings/assets/controls.css?v=3">
    <link rel="stylesheet" href="/settings/assets/collection.css">
  </head>
  <body data-palette="tomori" data-theme="dark" data-motion="full" data-surface="glass" data-color-mode="colorful" data-halftone="on" data-layout="boxed">
    ${content === undefined || standalone ? `<script src="/settings/assets/design.js" data-videos="${videos.join(",")}"></script>` : ""}
    <div class="bg-field" aria-hidden="true">
      <div class="bg-halftone"></div>
      <div class="bg-halftone warm"></div>
      <div class="bg-stripes"></div>
      ${
        standalone
          ? ""
          : `<div class="bg-corner-tag"></div>
      <div class="sparkles">
        <span class="spark">✦</span><span class="spark teal">✧</span><span class="spark pink">✦</span>
        <span class="spark">✧</span><span class="spark teal">✦</span><span class="spark pink">✧</span>
      </div>
      <div class="float-hearts">
        <span class="heart">♡</span><span class="heart teal">✦</span><span class="heart gold">♡</span>
        <span class="heart">✧</span><span class="heart teal">♡</span>
      </div>`
      }
      ${content === undefined ? '<video data-dashboard-backdrop muted playsinline loop preload="none" hidden></video>' : ""}
    </div>
    ${
      standalone
        ? content
        : `<div id="app" class="app-shell">
      ${
        content ??
        `<main class="app-main" data-dashboard-entry="loading" aria-busy="true">
        <div class="stack" data-entry-layout>
          <section class="banner compact" aria-labelledby="entry-title">
            <div class="banner-info"><div class="stack">
              <p class="crumb">TomoriBot Control</p>
              <h1 id="entry-title">${loadingTitle.join("")}</h1>
              <div class="loading" role="progressbar" aria-labelledby="entry-title"></div>
            </div></div>
            <div class="banner-art" aria-hidden="true"><span class="sticker emblem"><img src="/settings/assets/tomori_companion_logo.svg" alt=""></span></div>
          </section>
        </div>
      </main>`
      }
    </div>
    <div id="toast-region" class="toasts" role="status"></div>`
    }
    <script src="/settings/assets/controls.js" defer></script>
    <script src="/settings/assets/fx.js" defer></script>
    ${standalone?.setupForm ? '<script src="/settings/assets/setup.js" defer></script>' : ""}
    ${content === undefined ? '<script src="/settings/assets/site.js" defer></script>' : ""}
    ${content === undefined ? '<script src="/settings/assets/natural-nudges.js" defer></script>' : ""}
    ${
      content === undefined
        ? `<script type="application/json" id="dashboard-copy">${interfaceCopy(locale)}</script>
    <script src="/settings/assets/dialogue-markdown.js" defer></script>
    <script src="/settings/assets/app.js?v=3" defer></script>`
        : ""
    }
  </body>
</html>`;
}

export function escapeHtml(value: string): string {
  const buffer = [""];
  escapeToBuffer(value, buffer);
  return buffer.join("");
}

export function renderDashboardError(title: string, detail = ""): string {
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
