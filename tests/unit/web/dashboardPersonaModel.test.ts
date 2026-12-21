import { describe, expect, it, mock } from "bun:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

async function dashboardFunction(name: string): Promise<string> {
  const source = await Bun.file("src/web/dashboard/assets/app.js").text();
  const ast = ts.createSourceFile("app.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let result = "";
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(ast);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  expect(result).not.toBe("");
  return result;
}

describe("dashboard persona actions", () => {
  it("confirms banner deletion and protects the main persona while retaining hold-to-delete", async () => {
    const source = await Promise.all(["handleDashboardAction", "removePersona"].map(dashboardFunction));
    const requests: string[] = [];
    const confirmations: string[] = [];
    const state = {
      guildId: "42",
      personaId: 7,
      personaTestChats: {},
      overview: {
        canManage: true,
        personas: [
          { personaId: 3, nickname: "Mirri", isAlter: false },
          { personaId: 7, nickname: "Juno", isAlter: true },
        ],
      },
    };
    let confirmed = false;
    const action = runInNewContext(`${source.join("\n")}\nhandleDashboardAction`, {
      state,
      document: { querySelector: () => null },
      savingForms: 0,
      ui: (key: string) => (key === "persona_delete_title" ? "{name}" : key),
      confirmAction: async (title: string) => {
        confirmations.push(title);
        return confirmed;
      },
      api: async (path: string, request: { method: string }) => requests.push(`${request.method} ${path}`),
      refreshPersonas: async () => {},
    }) as (event: object) => Promise<void>;
    const dispatch = (type: string, personaId: number, hold = false) => {
      const button = {
        hasAttribute: (name: string) => name === "data-hold" && hold,
        closest: (selector: string) => (selector === "[data-persona-id]" ? { dataset: { personaId } } : null),
      };
      return action({
        type,
        target: {
          matches: (selector: string) => selector.includes("[data-persona-delete]"),
          closest: (selector: string) => (selector === "[data-persona-delete]" ? button : null),
        },
      });
    };
    await dispatch("click", 3);
    await dispatch("click", 7, true);
    expect(confirmations).toEqual([]);
    await dispatch("click", 7);
    expect(confirmations).toEqual(["Juno"]);
    expect(requests).toEqual([]);
    confirmed = true;
    await dispatch("click", 7);
    expect(requests).toEqual(["DELETE /guilds/42/personas/7"]);
    await dispatch("holdcomplete", 7, true);
    expect(confirmations).toEqual(["Juno", "Juno"]);
    expect(requests).toEqual(["DELETE /guilds/42/personas/7", "DELETE /guilds/42/personas/7"]);
  });
});

describe("dashboard persona text model", () => {
  it("ignores replies and errors from a reset test chat while its replacement is pending", async () => {
    const source = await dashboardFunction("sendPersonaTestMessage");
    const requests = Array.from({ length: 3 }, () => Promise.withResolvers<{ content: string }>());
    const state = {
      personaId: 7,
      personaTestChats: {} as Record<number, { messages: { content: string }[]; busy: boolean }>,
    };
    const toast = mock(() => {});
    let next = 0;
    const send = runInNewContext(`(${source})`, {
      state,
      api: () => requests[next++].promise,
      updatePersonaTestChat: () => {},
      toast,
    }) as (form: object) => Promise<void>;
    const form = { dataset: { personaId: "7" }, elements: { message: { value: "Hello" } }, reset: () => {} };
    const old = send(form);
    delete state.personaTestChats[7];
    const failed = send(form);
    delete state.personaTestChats[7];
    const current = send(form);
    requests[0].resolve({ content: "Old" });
    requests[1].reject(new Error());
    await Promise.all([old, failed]);
    expect(toast).not.toHaveBeenCalled();
    expect(state.personaTestChats[7].busy).toBe(true);
    requests[2].resolve({ content: "Current" });
    await current;
    expect(state.personaTestChats[7].messages.map((entry) => entry.content)).toEqual(["Hello", "Current"]);
    expect(state.personaTestChats[7].busy).toBe(false);
  });

  it("does not label the test chat with the server primary model", async () => {
    const source = await dashboardFunction("renderPersonaTestChat");
    const render = runInNewContext(`(${source})`, {
      state: {
        personaTestChats: {},
        overview: { guild: { isDirectMessage: false }, modelSummary: { text: { name: "server-primary" } } },
      },
      ui: (key: string) => (key === "persona_test_open" ? "Chat with {name}" : key),
      escapeHtml: (value: string) => value,
      appearance: { personaColors: false },
      personaTintAttribute: () => "",
      personaSticker: () => "",
      navigationIcon: () => "",
    }) as (persona: unknown) => string;
    const html = render({ personaId: 2, nickname: "Juno" });
    expect(html).toContain("persona_test_configured_model");
    expect(html).not.toContain("server-primary");
  });

  it("renders inherited and unavailable assignments and ignores a stale persona response", async () => {
    const source = await dashboardFunction("loadPersonaTextModel");
    const state = { guildId: "42", personaId: 1, personaPanel: "behaviour", view: "personas" };
    let target = { innerHTML: "" };
    const pending: ((value: unknown) => void)[] = [];
    const load = runInNewContext(`let personaModelLoadVersion = 0; ${source}; loadPersonaTextModel`, {
      state,
      document: { querySelector: () => target },
      enhanceDashboard: () => {},
      focusSearchDestination: () => {},
      api: () => new Promise((resolve) => pending.push(resolve)),
      ui: (key: string) => key,
      escapeHtml: (value: string) => value,
      cardSaveActions: () => "",
    }) as (personaId: number) => Promise<void>;
    const old = load(1);
    state.personaId = 2;
    target = { innerHTML: "" };
    const current = load(2);
    pending[1]({ selected: null, options: [{ id: 3, label: "Model" }] });
    await current;
    expect(target.innerHTML).toContain('value="" selected');
    pending[0]({ selected: 9, options: [] });
    await old;
    expect(target.innerHTML).not.toContain("persona_model_unavailable");
    const missing = load(2);
    pending[2]({ selected: 9, options: [] });
    await missing;
    expect(target.innerHTML).toContain('value="9" selected disabled');
  });

  it("saves and clears the persona assignment and reloads its selector", async () => {
    const source = await dashboardFunction("savePersonaTextModel");
    const requests: { path: string; method: string; body: string }[] = [];
    let reload = 0;
    const save = runInNewContext(`(${source})`, {
      state: { guildId: "42", personaId: 2, personaPanel: "behaviour" },
      api: async (path: string, options: { method: string; body: string }) => {
        requests.push({ path, ...options });
      },
      withBusyForm: async (_form: unknown, action: () => Promise<void>) => action(),
      toast: () => {},
      ui: (key: string) => key,
      completeFormSave: () => {},
      loadPersonaTextModel: async () => {
        reload += 1;
      },
    }) as (form: unknown) => Promise<void>;
    const form = { dataset: { personaTextModel: "2" }, elements: { modelId: { value: "3" } } };
    await save(form);
    form.elements.modelId.value = "";
    await save(form);
    expect(requests[0].path).toBe("/guilds/42/personas/2/text-model");
    expect(requests[0].method).toBe("PUT");
    expect(JSON.parse(requests[0].body)).toEqual({ modelId: 3 });
    expect(JSON.parse(requests[1].body)).toEqual({ modelId: null });
    expect(reload).toBe(2);
  });
});
