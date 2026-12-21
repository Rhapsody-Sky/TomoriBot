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

describe("dashboard memory requests", () => {
  it("offers personal tags and transfer while disabling server memory transfer", async () => {
    const source = await Promise.all(["memoryTagField", "renderMemoryCollection"].map(dashboardFunction));
    const overview = { canManage: true, memoryPolicy: {}, profile: { privacyLevel: 0 } };
    const render = runInNewContext(`${source.join("\n")}\nrenderMemoryCollection`, {
      memoryTagLimit: 5,
      state: { overview },
      ui: (key: string) => key,
      escapeHtml: (value: string) => value,
      refreshButton: () => "",
      navigationIcon: () => "",
      personaCardHead: () => "",
      loadingBar: () => "",
      fieldLabel: (label: string) => label,
    }) as (input: unknown) => string;
    const persona = { nickname: "Juno" };
    const personal = render({ personal: true, persona });
    const server = render({ personal: false, persona });
    const global = render({ personal: true, global: true });
    expect(personal).toContain('name="tags"');
    expect(personal).toContain('data-memory-add aria-controls="memory-compose-form" aria-expanded="false"');
    expect(personal).toMatch(/id="memory-compose-form"[^>]* hidden>/);
    expect(personal).toContain('type="button" data-memory-cancel');
    expect(personal).toContain('data-memory-export type="button">');
    expect(server).not.toContain('name="tags"');
    expect(server).toMatch(/id="memory-compose-form"[^>]* hidden>/);
    expect(server).toContain('data-memory-export type="button" aria-disabled="true" data-tooltip=');
    expect(server).toContain('data-memory-import type="button" aria-disabled="true" data-tooltip=');
    expect(global).toContain('data-memory-import type="button">');
    expect(global).toContain('id="personal-stm"');
    overview.profile.privacyLevel = 2;
    for (const options of [{ global: true }, { persona }]) {
      const optedOut = render({ personal: true, ...options });
      expect(optedOut).not.toContain("data-memory-add");
      expect(optedOut).toContain('data-memory-import type="button" aria-disabled="true"');
      expect(optedOut).toContain('data-memory-export type="button">');
    }
  });

  it("keeps all personal tags visible until the user removes extras", async () => {
    const source = await Promise.all(["parseTags", "updateMemoryTags"].map(dashboardFunction));
    const validate = runInNewContext(`${source.join("\n")}\nupdateMemoryTags`, {
      memoryTagLimit: 5,
      ui: (key: string) => key,
    }) as (input: object) => string[] | null;
    const count = { textContent: "" };
    const error = { hidden: true };
    const input = {
      value: "maps, art, hobbies, travel, places, music",
      closest: () => ({ querySelector: (selector: string) => (selector === ".error" ? error : count) }),
      setAttribute: mock(() => {}),
    };
    expect(validate(input)).toBeNull();
    expect(count.textContent).toBe("6");
    expect(error.hidden).toBe(false);
    expect(input.value).toEndWith("music");
    input.value = "maps, art, hobbies, travel, maps, music";
    expect(validate(input)).toEqual(["maps", "art", "hobbies", "travel", "music"]);
    expect(error.hidden).toBe(true);
  });

  it("ignores stale responses and failures across scopes and repeated refreshes", async () => {
    const loadSource = await dashboardFunction("loadMemories");

    const state = { guildId: "1", memoryKind: "personal", lineageId: 1, memoryData: null as unknown };
    let list = { innerHTML: "", closest: () => ({ querySelector: () => null }) };
    const pending: { resolve: (value: unknown) => void; reject: (reason: Error) => void }[] = [];
    const api = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
    let renders = 0;
    const load = runInNewContext(`let memoryRequestId = 0; ${loadSource}; loadMemories`, {
      state,
      document: { querySelector: () => list },
      ui: (key: string) => key,
      loadingBar: () => "",
      api,
      renderMemoryList: () => {
        renders += 1;
      },
      escapeHtml: (value: string) => value,
    }) as () => Promise<void>;

    const oldScope = load();
    state.guildId = "2";
    state.memoryKind = "server";
    state.lineageId = 2;
    list = { innerHTML: "", closest: () => ({ querySelector: () => null }) };
    const firstRefresh = load();
    const latestRefresh = load();
    const latest = { memories: [{ id: 3 }] };
    pending[2].resolve(latest);
    await latestRefresh;
    pending[1].reject(new Error("stale error"));
    pending[0].resolve({ memories: [{ id: 1 }] });
    await Promise.all([oldScope, firstRefresh]);
    expect(state.memoryData).toBe(latest);
    expect(renders).toBe(1);
    expect(list.innerHTML).not.toContain("stale error");
  });

  it("never widens a channel restriction by submitting an empty picker", async () => {
    const source = await dashboardFunction("collectMemoryChannelPatch");
    const collect = runInNewContext(`(${source})`, { ui: (key: string) => key }) as (form: unknown) => object;
    const switchInput = { checked: true };
    const current = "123456789012345679";
    let selected = [{ value: current }];
    const form = {
      _memoryChannels: [current],
      querySelector: () => switchInput,
      querySelectorAll: () => selected,
    };
    expect(collect(form)).toEqual({});
    selected = [];
    expect(() => collect(form)).toThrow();
    switchInput.checked = false;
    expect(collect(form)).toEqual({ channelDiscIds: [] });
  });

  it("cancels a memory import when the original view is left during reading or confirmation", async () => {
    const source = await dashboardFunction("importMemories");
    for (const phase of ["reading", "confirming", "cancel"]) {
      const state = { guildId: "1", memoryKind: "personal", lineageId: 0 };
      const input = { isConnected: true };
      const actions: string[] = [];
      const run = runInNewContext(`(${source})`, {
        state,
        savingForms: 0,
        confirmMemoryImport: async () => {
          actions.push("confirm");
          if (phase === "confirming") input.isConnected = false;
          return phase !== "cancel";
        },
        api: () => actions.push("write"),
        toast: () => actions.push("error"),
      });
      await run(
        {
          text: async () => {
            if (phase === "reading") state.lineageId = 5;
            return JSON.stringify(["memory"]);
          },
        },
        input,
      );
      expect(actions).toEqual(phase === "reading" ? [] : ["confirm"]);
    }
  });

  it("reports partial import failures and sends malformed entries for classification", async () => {
    const importSource = await dashboardFunction("importMemories");
    let body = "";
    let level = "";
    let refreshed = false;
    const importMemories = runInNewContext(`(${importSource})`, {
      state: {
        guildId: "1",
        memoryKind: "personal",
        lineageId: 1,
        personaId: 9,
        overview: { personas: [{ personaId: 9, lineageId: 1 }] },
      },
      savingForms: 0,
      confirmMemoryImport: async () => true,
      ui: (key: string) => key,
      api: async (_path: string, options: { body: string }) => {
        body = options.body;
        return { inserted: 1, skipped: 0, invalid: 1, failed: 1 };
      },
      toast: (_message: string, type: string) => {
        level = type;
      },
      loadMemories: async () => {
        refreshed = true;
      },
    }) as (file: { text: () => Promise<string> }, input: { isConnected: boolean }) => Promise<void>;
    await importMemories({ text: async () => JSON.stringify(["valid", null]) }, { isConnected: true });
    expect(JSON.parse(body).memories).toEqual([{ content: "valid", tags: [] }, null]);
    expect(level).toBe("error");
    expect(refreshed).toBe(true);
  });
});
