import { escapeToBuffer } from "hono/utils/html";
import { localizer } from "@/utils/text/localizer";
import { DASHBOARD_SETUP_API, type SetupTarget } from "./setupLinks";
import type { loadDashboardSetupOptions } from "./setupService";
import { renderDashboardHtml } from "./ui";

type SetupOptions = Awaited<ReturnType<typeof loadDashboardSetupOptions>>;
const logo = "/settings/assets/tomori_companion_logo.svg";

function escapeHtml(value: string): string {
  const buffer = [""];
  escapeToBuffer(value, buffer);
  return buffer.join("");
}

function setupHeader(locale: string, target: SetupTarget, name: string) {
  const title = localizer(locale, `general.dashboard.setup_${target.kind}_title`);
  const intro = localizer(locale, `general.dashboard.setup_${target.kind}_intro`);
  return {
    title,
    header: `<header class="stack">
    <div class="frame-brand"><img src="${logo}" alt=""><strong>TomoriBot</strong></div>
    <div class="stack" data-setup-introduction>
      <p class="crumb">${escapeHtml(name)}</p>
      <h1 id="setup-title">${escapeHtml(title)}</h1>
      <p>${escapeHtml(intro)}</p>
    </div>
  </header>`,
  };
}

export function renderDashboardSetupNotice(locale: string, target: SetupTarget, message: string, href?: string) {
  const { title, header } = setupHeader(locale, target, localizer(locale, "general.dashboard.setup_scope"));
  return renderDashboardHtml(
    `<main class="stack" data-setup-entry aria-labelledby="setup-title">${header}
      <section class="card">
        <p>${escapeHtml(message)}</p>
        <div class="actions"><a class="button primary" href="${escapeHtml(href ?? "/settings")}">
          ${escapeHtml(localizer(locale, href ? "general.dashboard.setup_sign_in_button" : "general.dashboard.setup_open_button"))}
        </a></div>
      </section>
    </main>`,
    { locale, title },
  );
}

export function renderDashboardSetup(
  locale: string,
  target: SetupTarget,
  options: SetupOptions,
  csrf: string,
  query: string,
) {
  const { title, header } = setupHeader(locale, target, options.scopeName);
  const copy = (key: string) => localizer(locale, `general.dashboard.setup_${key}`);
  const text = (key: string) => escapeHtml(copy(key));
  const setupText = (key: string) => escapeHtml(localizer(locale, `commands.setup.wizard.${key}`));
  const choices = (items: ReadonlyArray<{ value: string | number; name: string }>, selected?: string | number) =>
    items
      .map(
        ({ value, name }) =>
          `<option value="${escapeHtml(String(value))}"${selected === value ? " selected" : ""}>${escapeHtml(name)}</option>`,
      )
      .join("");
  const checkboxes = (
    name: string,
    items: ReadonlyArray<{ value: string; name: string; checked?: boolean; required?: boolean }>,
  ) =>
    items
      .map(
        (item) => `<label class="toggle">
    <span class="field-label">${escapeHtml(item.name)}</span>
    <input type="checkbox" name="${name}" value="${escapeHtml(item.value)}"${item.checked ? " checked" : ""}${item.required ? " required" : ""}>
  </label>`,
      )
      .join("");
  const firstSetup = target.kind === "server" || target.kind === "dm";
  const step = (id: string, fields: string) => `<fieldset class="stack" data-setup-step="${id}" hidden disabled
    data-title="${id === "persona" ? text("choose_persona") : text(`${id}_title`)}" data-hint="${text(`${id}_hint`)}">${fields}</fieldset>`;
  const customModel = `<div class="stack" data-setup-custom-model hidden>
    <label class="field"><span class="field-label">${setupText("custom_endpoint_model_code_label")}</span>
      <input name="modelCode" placeholder="${setupText("custom_endpoint_model_code_placeholder")}" maxlength="180" required></label>
    <details>
      <summary>${text("advanced")}</summary>
      <div class="stack">
        <label class="field"><span class="field-label">${setupText("custom_endpoint_num_ctx_label")}</span>
          <input name="numCtx" placeholder="${setupText("custom_endpoint_num_ctx_placeholder")}" type="number" min="512" max="2000000" step="1"></label>
        ${checkboxes("endpointCapability", options.endpointFeatures)}
      </div>
    </details>
  </div>`;

  return renderDashboardHtml(
    `<main class="stack" data-setup-entry aria-labelledby="setup-title">${header}
      <form class="card" id="setup-wizard" aria-labelledby="setup-step-title"
        action="${DASHBOARD_SETUP_API}?${escapeHtml(query)}" method="post"
        data-setup="${escapeHtml(
          JSON.stringify({
            csrf,
            models: options.models,
            personas: options.personas,
            controls: {
              control_search_options: localizer(locale, "general.dashboard.interface_control_search_options"),
              control_no_matches: localizer(locale, "general.dashboard.interface_control_no_matches"),
              control_adjust: localizer(locale, "general.dashboard.interface_control_adjust"),
            },
          }),
        )}"
        data-continue="${text("continue")}" data-finish="${text("finish")}" data-busy="${text("busy")}"
        data-failed="${text("failed")}" data-no-models="${text("model_failed")}">
        <div class="card-head">
          <div><h2 id="setup-step-title" tabindex="-1" aria-describedby="setup-step-count"></h2>
              <p class="hint" data-setup-hint></p></div>
          <span class="chip" id="setup-step-count"
            data-format="${escapeHtml(localizer(locale, "general.dashboard.setup_step_count", { current: "%STEP%", total: "%TOTAL%" }))}"></span>
        </div>
        ${
          options.policies.length
            ? step(
                "policies",
                `
          <div class="notice info stack"><strong>${text("disclosure_title")}</strong><span>${text("disclosure")}</span></div>
          <div class="row">
            <a class="button small" href="${escapeHtml(options.policyLinks.tos)}" target="_blank" rel="noopener">${text("terms")}</a>
            <a class="button small" href="${escapeHtml(options.policyLinks.privacy)}" target="_blank" rel="noopener">${text("privacy")}</a>
          </div>
          ${checkboxes(
            "policy",
            options.policies.map((value) => ({
              value,
              name: localizer(
                locale,
                `commands.setup.wizard.${value === "tos" ? "policies_choice_terms" : value === "privacy" ? "policies_choice_privacy" : "policies_choice_members"}`,
              ),
              required: true,
            })),
          )}
        `,
              )
            : ""
        }
        ${step(
          "access",
          `
          <label class="field"><span class="field-label">${text("provider")}</span>
            <select name="provider" required>${choices([
              ...options.providerChoices,
              { value: "custom-endpoint", name: copy("custom") },
              ...(target.kind === "server" ? [{ value: "user-byok", name: copy("byok") }] : []),
            ])}</select>
          </label>
          <label class="field" data-setup-key><span class="field-label">${text("key")}<small>${text("key_hint")}</small></span>
            <input name="apiKey" placeholder="${setupText("catalog_api_key_placeholder")}" type="password" minlength="10" maxlength="4000" autocomplete="off" required></label>
          <div class="stack" data-setup-custom hidden>
            <label class="field"><span class="field-label">${setupText("custom_endpoint_api_style_label")}</span>
              <select name="apiStyle">${choices([
                { value: "openai-compatible", name: localizer(locale, "general.dashboard.message_openai_compatible") },
                { value: "ollama-native", name: localizer(locale, "general.dashboard.message_ollama_native") },
              ])}</select>
            </label>
            <label class="field"><span class="field-label">${setupText("custom_endpoint_label_label")}</span>
              <input name="label" placeholder="my-custom-endpoint" maxlength="40" pattern="[A-Za-z0-9_\\-]+" required></label>
            <label class="field"><span class="field-label">${setupText("custom_endpoint_url_label")}</span>
              <input name="endpointUrl" type="url" placeholder="https://api.openai.com/v1" maxlength="2048" required></label>
            <label class="field"><span class="field-label">${setupText("custom_endpoint_auth_token_label")}</span>
              <input name="authToken" placeholder="${setupText("custom_endpoint_auth_token_placeholder")}" type="password" maxlength="4000" autocomplete="off"></label>
            ${firstSetup ? customModel : ""}
          </div>
          <p class="notice info" data-setup-byok hidden>${text("byok_hint")}</p>
        `,
        )}
        ${
          firstSetup
            ? step(
                "persona",
                `
          <label class="field"><span class="field-label">${setupText("settings_persona_label")}</span>
            <select name="persona" required>${choices(options.personas.map(({ id, name }) => ({ value: id, name })))}</select>
          </label>
          <div class="item lead">
            <span class="sticker" data-setup-avatar><img src="${logo}" alt=""></span>
            <div><strong data-setup-persona-name></strong><p class="item-meta" data-setup-persona-description></p></div>
          </div>
          <details>
            <summary>${text("starting_settings")}</summary>
            <div class="stack">
              <label class="field"><span class="field-label">${setupText("settings_humanizer_label")}</span>
                <select name="humanizer">${choices(options.humanizers, 2)}</select>
              </label>
              <label class="field"><span class="field-label">${setupText("settings_timezone_label")}</span>
                <input name="timezoneOffset" type="number" min="-12" max="14" step="0.25" value="0" required></label>
              <label class="field"><span class="field-label">${setupText("settings_system_prompt_label")}</span>
                <select name="systemPrompt">${choices([
                  { value: "", name: localizer(locale, "commands.setup.wizard.settings_built_in_prompt") },
                  ...options.prompts.map(({ name, displayName }) => ({ value: name, name: displayName })),
                ])}</select>
              </label>
              ${checkboxes("feature", options.features)}
            </div>
          </details>
        `,
              )
            : step(
                "model",
                `
          <label class="field" data-setup-model><span class="field-label">${text("model")}<small>${text("model_hint")}</small></span>
            <select name="model" required></select>
          </label>
          ${customModel}
        `,
              )
        }
        ${step(
          "review",
          `<dl class="rows" data-setup-review data-scope="${escapeHtml(options.scopeName)}"
          data-scope-label="${text("scope_label")}" data-provider-label="${text("provider")}"
          data-persona-label="${setupText("settings_persona_label")}" data-model-label="${text("model")}"
          data-policies-label="${setupText("policies_name")}" data-accepted="${text("accepted")}"></dl>`,
        )}
        <p class="notice error" data-setup-error role="alert" hidden></p>
        <div class="actions">
          <button type="button" class="button" data-setup-back hidden>${text("back")}</button>
          <button type="submit" class="button primary" data-setup-next disabled>${text("continue")}</button>
        </div>
      </form>
    </main>`,
    { locale, title, setupForm: true },
  );
}
