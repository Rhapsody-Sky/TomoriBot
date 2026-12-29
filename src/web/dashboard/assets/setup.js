(() => {
  const form = document.getElementById("setup-wizard");
  if (!form) return;
  const { csrf, models, personas, controls } = JSON.parse(form.dataset.setup);
  window.TomoriControls?.configure(controls);
  const fields = form.elements;
  const steps = [...form.querySelectorAll("[data-setup-step]")];
  const heading = document.getElementById("setup-step-title");
  const count = document.getElementById("setup-step-count");
  const hint = form.querySelector("[data-setup-hint]");
  const back = form.querySelector("[data-setup-back]");
  const next = form.querySelector("[data-setup-next]");
  const error = form.querySelector("[data-setup-error]");
  const review = form.querySelector("[data-setup-review]");
  let index = 0;
  let saving = false;

  function showGroup(selector, show) {
    const group = form.querySelector(selector);
    if (!group) return;
    group.hidden = !show;
    for (const field of group.querySelectorAll("input, select")) field.disabled = !show;
  }

  function setAccessFields() {
    const provider = fields.provider.value;
    const custom = provider === "custom-endpoint";
    const byok = provider === "user-byok";
    showGroup("[data-setup-key]", !custom && !byok);
    showGroup("[data-setup-custom]", custom);
    showGroup("[data-setup-custom-model]", custom);
    showGroup("[data-setup-byok]", byok);
  }

  function setPersona() {
    const persona = personas.find(({ id }) => String(id) === fields.persona.value);
    if (!persona) return;
    const image = form.querySelector("[data-setup-avatar] img");
    image.src = persona.avatar || "/settings/assets/tomori_companion_logo.svg";
    form.querySelector("[data-setup-persona-name]").textContent = persona.name;
    form.querySelector("[data-setup-persona-description]").textContent = persona.description;
  }

  function setModels() {
    const custom = fields.provider.value === "custom-endpoint";
    showGroup("[data-setup-model]", !custom);
    showGroup("[data-setup-custom-model]", custom);
    if (custom) return;
    const { model, provider } = fields;
    const previous = model.dataset.provider === provider.value ? model.value : "";
    const choices = models[provider.value] || [];
    model.replaceChildren(...choices.map(({ id, name }) => new Option(name, id)));
    if (choices.length && choices.some(({ id }) => String(id) === previous)) model.value = previous;
    model.dataset.provider = provider.value;
    if (!choices.length) showError(form.dataset.noModels);
  }

  function showError(message) {
    error.textContent = message;
    error.hidden = !message;
  }

  function renderReview() {
    const { scope, scopeLabel, providerLabel, personaLabel, modelLabel, policiesLabel, accepted } = review.dataset;
    const rows = [
      [scopeLabel, scope],
      [providerLabel, fields.provider.selectedOptions[0].textContent],
    ];
    if (fields.persona) rows.push([personaLabel, fields.persona.selectedOptions[0].textContent]);
    if (fields.provider.value === "custom-endpoint") rows.push([modelLabel, fields.modelCode.value]);
    else if (fields.model?.selectedOptions.length) rows.push([modelLabel, fields.model.selectedOptions[0].textContent]);
    if (steps[0].dataset.setupStep === "policies") rows.push([policiesLabel, accepted]);
    review.replaceChildren(
      ...rows.map(([label, value]) => {
        const row = document.createElement("div");
        row.className = "item";
        const term = document.createElement("dt");
        term.textContent = label;
        const detail = document.createElement("dd");
        detail.textContent = value;
        row.append(term, detail);
        return row;
      }),
    );
  }

  function render(focus = true) {
    const current = steps[index];
    for (const step of steps) step.disabled = step.hidden = step !== current;
    heading.textContent = current.dataset.title;
    hint.textContent = current.dataset.hint;
    count.textContent = count.dataset.format.replace("%STEP%", index + 1).replace("%TOTAL%", steps.length);
    back.hidden = index === 0;
    next.textContent = current.dataset.setupStep === "review" ? form.dataset.finish : form.dataset.continue;
    showError("");
    if (current.dataset.setupStep === "access") setAccessFields();
    if (current.dataset.setupStep === "persona") setPersona();
    if (current.dataset.setupStep === "model") setModels();
    if (current.dataset.setupStep === "review") renderReview();
    next.disabled = current.dataset.setupStep === "model" && !fields.model.disabled && !fields.model.options.length;
    window.TomoriControls?.enhance(current);
    window.TomoriFX?.enhance(current);
    if (focus) heading.focus();
  }

  function checked(name) {
    return [...form.querySelectorAll(`input[name="${name}"]:checked`)].map(({ value }) => value);
  }

  function buildSubmission() {
    const provider = fields.provider.value;
    let connection;
    if (provider === "custom-endpoint") {
      connection = {
        mode: provider,
        label: fields.label.value,
        apiStyle: fields.apiStyle.value,
        endpointUrl: fields.endpointUrl.value,
        authToken: fields.authToken.value,
        modelCode: fields.modelCode.value,
        numCtx: fields.numCtx.value ? Number(fields.numCtx.value) : null,
        capabilities: checked("endpointCapability"),
      };
    } else if (provider === "user-byok") {
      connection = { mode: provider };
    } else {
      connection = { mode: "catalog", provider, apiKey: fields.apiKey.value };
    }
    const payload = { connection, policies: checked("policy") };
    if (fields.persona) {
      payload.settings = {
        presetId: Number(fields.persona.value),
        humanizer: Number(fields.humanizer.value),
        timezoneOffset: Number(fields.timezoneOffset.value),
        systemPrompt: fields.systemPrompt.value
          ? { kind: "preset", presetName: fields.systemPrompt.value }
          : { kind: "built-in" },
        features: checked("feature"),
      };
    } else if (provider !== "custom-endpoint") {
      payload.modelId = Number(fields.model.value);
    }
    return payload;
  }

  form.addEventListener("change", (event) => {
    if (event.target === fields.provider) setAccessFields();
    if (event.target === fields.persona) setPersona();
  });
  back.addEventListener("click", () => {
    index -= 1;
    render();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (saving) return;
    if (steps[index].dataset.setupStep !== "review") {
      index += 1;
      render();
      return;
    }
    saving = true;
    next.disabled = back.disabled = true;
    next.textContent = form.dataset.busy;
    form.setAttribute("aria-busy", "true");
    showError("");
    try {
      const response = await fetch(form.action, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify(buildSubmission()),
      });
      const result = await response.json();
      if (response.ok) {
        form.reset();
        window.location.replace(result.redirect);
        return;
      }
      showError(result.error?.message ?? form.dataset.failed);
    } catch {
      showError(form.dataset.failed);
    }
    saving = false;
    form.removeAttribute("aria-busy");
    next.disabled = back.disabled = false;
    next.textContent = form.dataset.finish;
  });
  render(false);
})();
