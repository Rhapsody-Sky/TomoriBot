import { describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { initializeLocalizer } from "@/utils/text/localizer";
import { localizedCopy } from "../../helpers/localeCases";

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

describe("dashboard connections", () => {
  it("renders nested dialogue formatting while treating HTML and code as text", async () => {
    const source = await Bun.file("src/web/dashboard/assets/dialogue-markdown.js").text();
    const render: (text: string) => string = runInNewContext(
      `${source}\nwindow.TomoriDialogue(escapeHtml, "spoiler")`,
      {
        window: {},
        escapeHtml: Bun.escapeHTML,
        URL,
      },
    );
    expect(render("**Hello *Mirri***")).toBe("<strong>Hello <em>Mirri</em></strong>");
    expect(render("`**plain**` <img>")).toBe("<code>**plain**</code> &lt;img&gt;");
    expect(render("```js\n<x>```")).toBe("<pre><code>&lt;x&gt;</code></pre>");
    expect(render("___Mirri___")).toBe("<u><em>Mirri</em></u>");
    expect(render("# **Title**\n-# Note\n> - One\n>   1. Two")).toBe(
      "<h1><strong>Title</strong></h1><small>Note</small><blockquote><ul><li>One<ol><li>Two</li></ol></li></ul></blockquote>",
    );
    expect(render(">>> A\nB")).toBe("<blockquote>A\nB</blockquote>");
    expect(render("```\n# raw\n```")).toBe("<pre><code># raw</code></pre>");
    expect(render("[example](https://example.com)")).toContain('href="https://example.com/"');
    expect(render("[example](javascript:alert(1))")).not.toContain("<a");
    expect(render("||<img>||")).toContain("<span inert>&lt;img&gt;</span>");
    expect(render("one_two_three *unfinished")).toBe("one_two_three *unfinished");
  });

  it("restores the save label without turning an expired spark into button text", async () => {
    const source = await dashboardFunction("withBusyForm");
    const label = { textContent: "save" };
    const control = {
      disabled: false,
      childNodes: [label],
      get textContent() {
        return this.childNodes.map((node) => node.textContent).join("");
      },
      set textContent(text: string) {
        this.childNodes = [{ textContent: text }];
      },
      replaceChildren(fragment: { childNodes: (typeof label)[] }) {
        this.childNodes = fragment.childNodes;
      },
    };
    const savedContent = {
      childNodes: [] as (typeof label)[],
      append(...nodes: (typeof label)[]) {
        this.childNodes = nodes;
        control.childNodes = [];
      },
    };
    const withBusyForm = runInNewContext(`${source}; withBusyForm`, {
      document: { activeElement: null, createDocumentFragment: () => savedContent },
      state: { overview: {} },
      savingForms: 0,
      ui: String,
    }) as (form: object, action: () => Promise<void>) => Promise<void>;
    const classes = new Set<string>();
    const form = {
      querySelectorAll: () => [control],
      querySelector: () => control,
      contains: () => false,
      classList: {
        contains: (name: string) => classes.has(name),
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
      },
      setAttribute: () => {},
      removeAttribute: () => {},
    };
    const failure = new Error();
    for (let attempt = 0; attempt < 2; attempt++) {
      const burst = { textContent: "✦✧" };
      control.childNodes.push(burst);
      await expect(
        withBusyForm(form, async () => {
          expect(control.textContent).toBe("saving");
          expect(control.disabled).toBe(true);
          savedContent.childNodes = savedContent.childNodes.filter((node) => node !== burst);
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(control.childNodes[0]).toBe(label);
      expect(control.textContent).toBe("save");
      expect(control.disabled).toBe(false);
    }
  });

  it("indexes visible dashboard destinations for the workspace and account permissions", async () => {
    const source = await Promise.all(
      [
        "dashboardNavigation",
        "personaSections",
        "resolveSettingsPanel",
        "searchPanelLocator",
        "buildSettingsSearchIndex",
        "providerPanels",
        "filterSettingsSearch",
        "renderPersonaVoiceFields",
        "renderLiveVoiceField",
        "personaVoiceSourceLabel",
      ].map(dashboardFunction),
    );
    const catalog = [
      { id: "speech", title: "speech", description: "", fields: [{ key: "sample_field", label: "sample_field" }] },
      { id: "novelai", title: "novelai", description: "", fields: [] },
    ];
    const mediaPanels = [
      { section: "speech", mediaTab: "voice_processing", sources: [{ section: "speech", fields: ["sample_field"] }] },
      { section: "novelai", mediaTab: "novelai", sources: [{ section: "novelai" }] },
    ];
    const overview = {
      canManage: true,
      guild: { isDirectMessage: false },
      personas: [
        { personaId: 1, lineageId: 0, nickname: "Shared" },
        { personaId: 2, lineageId: 4, nickname: "Juno" },
        { personaId: 3, lineageId: 5, nickname: "Mirri" },
      ],
      personaNaming: { copy: { tab: "preferences" } },
      personaNamingHabits: {},
      settings: { catalog },
    };
    const state = {
      overview: overview as typeof overview | null,
      providerData: {},
      session: { user: { isGlobalAdmin: false } },
      publicSite: {
        copy: {
          title: "site_title",
          admin: "site_admin",
          pages: "site_pages",
          links: "site_links",
          show_on_login: "show_on_login",
          show_in_sidebar: "show_in_sidebar",
        },
      },
    };
    const {
      buildSettingsSearchIndex: build,
      filterSettingsSearch: filter,
      dashboardNavigation: navigation,
    } = runInNewContext(
      `${source.join("\n")}\n({ buildSettingsSearchIndex, filterSettingsSearch, dashboardNavigation })`,
      {
        state,
        ui: String,
        channelAllowlistSearch: {},
        profileTabs: { profile: "user-round", privacy: "brain", conversation: "message-circle" },
        moderationTabs: { quotas: ["moderation_quotas"] },
        moderationQuotaTypes: ["text", "image", "video"],
        moderationQuotaFields: [["dailyUserQuota", "daily_user_quota", "moderation_daily_quota"]],
        settingsGroups: [{ id: "media", labelKey: "tools", panels: mediaPanels }],
        channelSettingsFields: [],
        CSS: { escape: String },
        escapeHtml: String,
        fieldLabel: String,
        window: { TomoriSite: { entryFields: (_: unknown, { kind }: { kind: string }) => kind } },
        settingSearchText: (element: { textContent: string }) => element.textContent,
        document: {
          createElement: () => {
            const template = {
              innerHTML: "",
              content: {
                querySelectorAll: () => {
                  if (!template.innerHTML) return [];
                  const heading = {
                    tagName: "h3",
                    textContent: template.innerHTML,
                    dataset: {},
                    closest: () => null,
                    querySelector: () => null,
                  };
                  const field = (title: string, name: string, attribute?: [string, string], group?: string) => {
                    const panel = attribute
                      ? {
                          hasAttribute: (attr: string) => attr === attribute[0],
                          getAttribute: () => attribute[1],
                          querySelector: () => ({ textContent: group }),
                        }
                      : null;
                    return {
                      tagName: "label",
                      textContent: title,
                      dataset: {},
                      closest: (selector: string) =>
                        selector === "[data-persona-habit-form]" && group
                          ? panel
                          : selector.includes(".card")
                            ? panel
                            : null,
                      querySelector: (selector: string) =>
                        selector.startsWith("[name]") ? { getAttribute: () => name } : null,
                    };
                  };
                  const voiceAlias = template.innerHTML.match(
                    /data-search-alias="([^"]*)"[^>]*>persona_voice_assignment/,
                  );
                  if (voiceAlias) {
                    return [
                      {
                        ...field("persona_voice_assignment", "assignment"),
                        dataset: { searchAlias: voiceAlias[1] },
                      },
                    ];
                  }
                  if (template.innerHTML === "spotlight_fields")
                    return [field("spotlight_auto", "autoTriggerPersonaId"), field("spotlight_hours", "durationHours")];
                  if (template.innerHTML === "link")
                    return [field("show_on_login", "showOnLogin"), field("show_in_sidebar", "showInSidebar")];
                  if (template.innerHTML === "page") return [];
                  if (["text", "image", "video"].includes(template.innerHTML))
                    return [
                      field("moderation_daily_quota", "dailyUserQuota", [
                        "data-settings-key",
                        `moderation/${template.innerHTML}`,
                      ]),
                    ];
                  if (template.innerHTML !== "Display identity") return [heading];
                  const habitFields = ["neutral", "masculine", "feminine"].map((style) =>
                    field("prefix", "prefix", ["data-persona-habit-form", style], style),
                  );
                  return [heading, ...habitFields];
                },
              },
            };
            return template;
          },
        },
        renderProfilePanel: (section: string) => `${section} options`,
        renderPersonaNaming: () => "How this persona addresses you",
        renderPersonaIdentity: () => "Display identity",
        renderPersonaBehaviour: () => "Sample dialogues",
        renderPersonaAppearance: () => "",
        renderChannelOverrides: () => "",
        renderLogitBiasPanel: () => "",
        renderLorebookEntryPanels: () => "",
        renderModerationQuota: (type: string) => type,
        renderSpotlightFields: () => "spotlight_fields",
      },
    ) as {
      buildSettingsSearchIndex: () => SearchEntry[];
      filterSettingsSearch: (entries: SearchEntry[], query: string) => SearchEntry[];
      dashboardNavigation: () => { title: string; links: { view: string }[] }[];
    };
    type SearchEntry = {
      view: string;
      title: string;
      path: string;
      statsRangeEditing?: boolean;
      profileTab?: string;
      personaId?: number;
      personaHome?: boolean;
      personaPanel?: string;
      siteTab?: string;
      channelSelection?: boolean;
      mediaSection?: string;
      targets?: { name?: string }[];
    };
    const commonPages = {
      my_settings: "profile",
      my_memories: "personal-memory",
      nav_personal_providers: "personal-providers",
      overview_title: "overview",
      personas_title: "personas",
      spotlights: "personal-spotlights",
      server_lorebooks: "lorebooks",
    };
    const managerPages = {
      nav_server_providers: "server-providers",
      channel_settings: "channel-settings",
      moderation: "moderation",
      nav_server_settings: "settings",
      nudge_title: "natural-nudges",
    };
    for (const canManage of [true, false]) {
      overview.canManage = canManage;
      const entries = build();
      expect(navigation().map(({ links }) => links.map(({ view }) => view))).toEqual([
        ["overview", "personas", "lorebooks", "personal-spotlights"],
        ["profile", "personal-memory", "personal-providers"],
        ...(canManage ? [["settings", "channel-settings", "server-providers", "moderation", "natural-nudges"]] : []),
      ]);
      for (const [title, view] of Object.entries({ ...commonPages, ...(canManage ? managerPages : {}) })) {
        expect(filter(entries, title)[0]).toMatchObject({ view, title });
      }
      expect(filter(entries, "global_memory")[0]).toMatchObject({ view: "personal-memory", title: "my_memories" });
      expect(filter(entries, "Juno persona_lorebooks")[0]).toMatchObject({
        personaId: 2,
        personaPanel: "lorebook",
        path: "personas_title / Juno / persona_knowledge",
      });
      if (!canManage) {
        for (const view of Object.values(managerPages))
          expect(entries.some((entry) => entry.view === view)).toBe(false);
      }
      expect(filter(entries, "stats_title")[0]).toMatchObject({ view: "overview", title: "stats_title" });
      expect(filter(entries, "stats_custom")[0]).toMatchObject({
        view: "overview",
        statsRangeEditing: true,
        targets: expect.arrayContaining([expect.objectContaining({ name: "from" })]),
      });
      expect(filter(entries, "spotlight_auto")[0]).toMatchObject({
        view: "personal-spotlights",
        targets: expect.arrayContaining([{ name: "autoTriggerPersonaId" }]),
      });
      expect(filter(entries, "spotlight_hours")[0]).toMatchObject({
        view: "personal-spotlights",
        targets: expect.arrayContaining([{ name: "durationHours" }]),
      });
      expect(entries.some((entry) => entry.view === "channel-settings" && entry.channelSelection)).toBe(canManage);
      const sample = filter(entries, "sample_field");
      if (canManage) {
        expect(sample[0]).toMatchObject({
          path: "nav_server_settings / tools / voice_processing / speech",
          mediaSection: "speech",
          targets: expect.arrayContaining([
            { selector: expect.stringContaining('[data-setting-field="sample_field"]') },
          ]),
        });
      } else {
        expect(sample).toHaveLength(0);
      }
      expect(entries.some((entry) => entry.view === "site-admin")).toBe(false);
      expect(entries.find((entry) => entry.title === "conversation options")?.profileTab).toBe("conversation");
      expect(entries.filter((entry) => entry.personaHome).map((entry) => entry.personaId)).toEqual([2, 3]);
      if (canManage) {
        for (const label of ["persona_voice_sample", "persona_voice_provider", "voice_name_label"]) {
          const hit = filter(entries, `Juno ${label}`)[0];
          expect(hit).toMatchObject({
            title: "persona_voice_assignment",
            personaId: 2,
            personaPanel: "voice",
          });
          expect(hit?.targets?.[0]?.name).toBe("assignment");
        }
      }
      for (const personaId of [2, 3]) {
        expect(entries.some((entry) => entry.personaId === personaId && entry.personaPanel === "preferences")).toBe(
          true,
        );
        expect(
          entries.some(
            (entry) => entry.personaId === personaId && entry.targets?.some((target) => target.name === "modelId"),
          ),
        ).toBe(canManage);
        expect(entries.some((entry) => entry.personaId === personaId && entry.personaPanel === "conditioning")).toBe(
          canManage,
        );
      }
      if (canManage) {
        for (const style of ["neutral", "masculine", "feminine"]) {
          expect(filter(entries, `Juno ${style} prefix`)[0]).toMatchObject({
            personaId: 2,
            personaPanel: "identity",
            targets: expect.arrayContaining([
              { name: "prefix", within: { selector: `[data-persona-habit-form="${style}"]` } },
            ]),
          });
        }
        expect(filter(entries, "moderation_quotas")[0]).toMatchObject({
          targets: [{ selector: "#moderation-tab-quotas" }],
        });
        for (const type of ["text", "image", "video"]) {
          expect(filter(entries, `moderation_${type} moderation_daily_quota`)[0]).toMatchObject({
            moderationTab: "quotas",
            targets: expect.arrayContaining([
              { name: "dailyUserQuota", within: { selector: `[data-settings-key="moderation/${type}"]` } },
            ]),
          });
        }
        for (const [query, personaPanel, path] of [
          ["Display identity", "identity", "persona_character_tab / persona_identity_tab"],
          ["Sample dialogues", "behaviour", "persona_character_tab / persona_behaviour_tab"],
          ["persona_model_title", "behaviour", "persona_character_tab / persona_behaviour_tab"],
          ["sprites", "sprites", "persona_appearance_tab"],
          ["persona_conditioning_tab", "conditioning", "persona_character_tab"],
        ]) {
          expect(filter(entries, `Juno ${query}`)[0]).toMatchObject({
            personaId: 2,
            personaPanel,
            path: `personas_title / Juno / ${path}`,
          });
        }
      }
      expect(entries.some((entry) => entry.personaId === 1)).toBe(false);
    }
    overview.canManage = true;
    catalog[1].fields.push({ key: "added_field", label: "added_field" });
    mediaPanels[0].sources[0] = { section: "speech", fields: [] };
    mediaPanels[1].sources.push({ section: "speech", fields: ["sample_field"] });
    const updatedEntries = build();
    for (const key of ["added_field", "sample_field"]) {
      expect(filter(updatedEntries, key)).toEqual([
        expect.objectContaining({
          path: "nav_server_settings / tools / novelai",
          mediaSection: "novelai",
          targets: expect.arrayContaining([{ selector: expect.stringContaining(`[data-setting-field="${key}"]`) }]),
        }),
      ]);
    }
    overview.guild.isDirectMessage = true;
    const dmEntries = build();
    for (const view of ["channel-settings", "moderation", "personal-spotlights"])
      expect(dmEntries.some((entry) => entry.view === view)).toBe(false);
    expect(dmEntries.some((entry) => entry.personaPanel === "channels" || entry.personaPanel === "conditioning")).toBe(
      false,
    );

    state.session.user.isGlobalAdmin = true;
    state.overview = null;
    const entriesWithoutServer = build();
    expect(entriesWithoutServer.every((entry) => entry.view === "site-admin")).toBe(true);
    expect(filter(entriesWithoutServer, "site_title")[0]).toMatchObject({ view: "site-admin", path: "site_admin" });
    expect(entriesWithoutServer.some((entry) => entry.siteTab === "links")).toBe(true);
    expect(filter(entriesWithoutServer, "show_on_login")[0]).toMatchObject({
      siteTab: "links",
      targets: expect.arrayContaining([{ name: "showOnLogin" }]),
    });
    expect(filter(entriesWithoutServer, "show_in_sidebar")[0]).toMatchObject({
      siteTab: "links",
      targets: expect.arrayContaining([{ name: "showInSidebar" }]),
    });
  });

  it("waits for the external links tab before revealing a link setting or the add button", async () => {
    const source = await dashboardFunction("focusSearchDestination");
    const field = { matches: () => false };
    const addLink = { matches: () => false };
    const stage = { querySelector: () => addLink };
    let linksLoaded = false;
    let linkExists = true;
    const root = {
      querySelector: (selector: string) =>
        linksLoaded && selector === '#site-admin-stage[aria-labelledby="site-tab-links"]' ? stage : null,
    };
    const destination = {
      view: "site-admin",
      guildId: null,
      siteTab: "links",
      searchRoot: '#site-admin-stage[aria-labelledby="site-tab-links"]',
      targets: [{ name: "showOnLogin" }, { selector: "[data-site-add]" }],
    };
    const revealed: unknown[] = [];
    const context = {
      state: { view: "site-admin", guildId: null },
      pendingSearchDestination: destination as typeof destination | null,
      document: { querySelector: () => root },
      locateSearchTarget: (scope: unknown, locator: { name?: string; selector?: string }) =>
        scope === stage ? (locator.selector ? addLink : linkExists ? field : null) : null,
      revealSearchDestination: (target: unknown) => revealed.push(target),
    };
    const focus = runInNewContext(`${source}\nfocusSearchDestination`, context) as () => void;
    focus();
    expect(context.pendingSearchDestination).toEqual(destination);
    expect(revealed).toEqual([]);
    linksLoaded = true;
    focus();
    expect(context.pendingSearchDestination).toBeNull();
    expect(revealed).toEqual([field]);
    context.pendingSearchDestination = destination;
    linkExists = false;
    focus();
    expect(revealed).toEqual([field, addLink]);
  });

  it("highlights the nearest visible parent of a hidden settings option", async () => {
    const source = await Promise.all(["focusSearchDestination", "locateSearchTarget"].map(dashboardFunction));
    let optionVisible = true;
    let fieldVisible = true;
    let fieldRendered = true;
    const option = { matches: () => false, checkVisibility: () => optionVisible };
    const field = { matches: () => false, checkVisibility: () => fieldVisible };
    const panel = { matches: () => false, checkVisibility: () => true };
    const root = {
      matches: () => false,
      querySelectorAll: (selector: string) => {
        if (selector === "#option") return fieldRendered ? [option] : [];
        if (selector === "#field") return fieldRendered ? [field] : [];
        return selector === "#panel" ? [panel] : [];
      },
    };
    const destination = {
      view: "settings",
      guildId: "123456789012345681",
      targets: ["#option", "#field", "#panel"].map((selector) => ({ selector })),
    };
    const revealed: unknown[] = [];
    const context = {
      state: { view: destination.view, guildId: destination.guildId },
      pendingSearchDestination: destination as typeof destination | null,
      document: { querySelector: () => root },
      revealSearchDestination: (target: unknown) => revealed.push(target),
    };
    const focus = runInNewContext(`${source.join("\n")}\nfocusSearchDestination`, context) as () => void;

    focus();
    optionVisible = false;
    context.pendingSearchDestination = destination;
    focus();
    fieldVisible = false;
    context.pendingSearchDestination = destination;
    focus();
    fieldRendered = false;
    context.pendingSearchDestination = destination;
    focus();

    expect(context.pendingSearchDestination).toBeNull();
    expect(revealed).toEqual([option, field, panel, panel]);
  });

  it("opens the spotlight field in the selected channel after replacing the workspace", async () => {
    const source = await Promise.all(["handleDashboardAction", "renderPersonalSpotlights"].map(dashboardFunction));
    const channel = "123456789012345681";
    const host = {
      dataset: {} as { spotlightChannel?: string },
      isConnected: true,
      setAttribute: () => {},
      removeAttribute: () => {},
    };
    const workspace = {
      querySelector: (selector: string) => (selector === "[data-spotlight-content]" ? host : { disabled: false }),
    };
    const result = { dataset: { settingsSearchResult: "0" }, closest: () => ({ close: () => {} }) };
    const event = {
      target: { closest: (selector: string) => (selector === "[data-settings-search-result]" ? result : null) },
    };
    const { promise: renderedChannel, resolve } = Promise.withResolvers<string | undefined>();
    const search = runInNewContext(
      `${source.join("\n")}\nfunction renderShell() { renderPersonalSpotlights(workspace); }\nhandleDashboardAction`,
      {
        document: { querySelectorAll: () => [], querySelector: () => ({ dataset: { spotlightChannel: channel } }) },
        workspace,
        state: { view: "personal-spotlights", guildId: "123456789012345678" },
        setDashboardView: () => {},
        savingForms: 0,
        settingsSearchEntries: [{ view: "personal-spotlights", name: "durationHours" }],
        localEditForms: "[data-settings-key]",
        pendingSearchDestination: null,
        confirmDashboardSectionChange: async () => true,
        confirmDraftDiscard: async () => true,
        setTimeout: () => {},
        ui: String,
        escapeHtml: String,
        navigationIcon: String,
        loadingBar: String,
        api: async () => ({}),
        focusSearchDestination: () => {},
        renderPersonalSpotlightWorkspace: (content: typeof host) => resolve(content.dataset.spotlightChannel),
      },
    ) as (event: object) => Promise<void>;
    await search(event);
    expect(await renderedChannel).toBe(channel);
  });

  it("carries all checked channels into a search destination on Channel settings", async () => {
    const source = await dashboardFunction("handleDashboardAction");
    const channels = ["123456789012345679", "123456789012345680"];
    const result = { dataset: { settingsSearchResult: "0" }, closest: () => ({ close: () => {} }) };
    const context = {
      state: { view: "channel-settings", guildId: "123456789012345678" },
      settingsSearchEntries: [{ view: "channel-settings", channelTab: "settings", channelSelection: true }],
      document: {
        querySelectorAll: (selector: string) =>
          selector.includes("selectedChannels") ? channels.map((value) => ({ value })) : [],
      },
      localEditForms: "[data-settings-key]",
      pendingSearchDestination: null,
      channelTab: "settings",
      savingForms: 0,
      confirmDashboardSectionChange: async () => true,
      setDashboardView: () => {},
      renderShell: () => {},
    };
    const search = runInNewContext(`${source}\nhandleDashboardAction`, context) as (event: object) => Promise<void>;
    await search({
      target: { closest: (selector: string) => (selector === "[data-settings-search-result]" ? result : null) },
    });
    expect(context.pendingSearchDestination).toMatchObject({ selectedChannels: channels });
  });

  it("keeps link drafts on canceled navigation even when the link editor is out of view", async () => {
    const source = await Promise.all(["confirmDashboardSectionChange", "confirmDraftDiscard"].map(dashboardFunction));
    const link = "site/9bcd3efa-4408-4389-819a-93091ae8f0ec";
    const settings = "123456789012345678/conversation";
    const drafts = new Map([
      [link, [{ name: "title", value: "Support" }]],
      [settings, []],
    ]);
    let accepted = false;
    const confirm = runInNewContext(`${source.join("\n")}\nconfirmDashboardSectionChange`, {
      state: { view: "site-admin" },
      document: { querySelector: () => ({ isConnected: true, querySelectorAll: () => [] }) },
      drafts,
      siteDraftPrefix: "site/",
      confirmAction: async () => accepted,
      ui: String,
    }) as () => Promise<boolean>;
    expect(await confirm()).toBe(false);
    expect(drafts.has(link)).toBe(true);
    accepted = true;
    expect(await confirm()).toBe(true);
    expect(drafts.has(link)).toBe(false);
    expect(drafts.has(settings)).toBe(true);
  });

  it("resolves page fragments through the same access rules as the dashboard sidebar", async () => {
    const source = await Promise.all(
      ["dashboardViewFromHash", "availableDashboardView", "dashboardNavigation"].map(dashboardFunction),
    );
    const overview = { guild: { isDirectMessage: false }, canManage: false };
    const { dashboardViewFromHash: fromHash, availableDashboardView: available } = runInNewContext(
      `${source.join("\n")}\n({ dashboardViewFromHash, availableDashboardView })`,
      { state: { overview }, ui: String },
    ) as {
      dashboardViewFromHash: (hash: string) => string;
      availableDashboardView: (view: string) => string;
    };
    expect(available(fromHash("#personas"))).toBe("personas");
    expect(available(fromHash("#moderation"))).toBe("overview");
    expect(available(fromHash("#site-admin"))).toBe("overview");
    overview.canManage = true;
    expect(available(fromHash("#channel-scoped-memory"))).toBe("settings");
    overview.guild.isDirectMessage = true;
    expect(available(fromHash("#channel-settings"))).toBe("overview");
  });

  it("groups all matches without truncating large result sets", async () => {
    await initializeLocalizer();
    const source = await Promise.all(["filterSettingsSearch", "updateSettingsSearch"].map(dashboardFunction));
    const entries = Array.from({ length: 61 }, (_, i) => ({
      title: `Setting ${i + 1}`,
      path: "Personas",
      group: i < 60 ? "A" : "B",
      view: i < 60 ? "a" : "b",
      hint: i < 60 ? "Channel" : "",
    }));
    const input = { value: "" };
    const list = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    const count = { textContent: "" };
    const elements: Record<string, object> = { input, "[data-search-results]": list, "[data-search-count]": count };
    const dialog = { querySelector: (selector: string) => elements[selector] };
    const copy = (key: string, variables?: Record<string, number>) =>
      localizedCopy("en-US", `general.dashboard.interface_${key}`, variables);
    const update = runInNewContext(`${source.join("\n")}\nupdateSettingsSearch`, {
      state: {},
      settingsSearchEntries: entries,
      navigationIcons: {},
      navigationIcon: String,
      ui: copy,
      escapeHtml: String,
    }) as (dialog: object) => void;
    for (const [query, shown, key, variables] of [
      ["Setting", 61, "settings_search_count", { count: 61 }],
      ["Channel", 60, "settings_search_count", { count: 60 }],
      ["Setting 61", 1, "settings_search_one", undefined],
      ["Missing title", 0, "settings_search_count", { count: 0 }],
    ] as const) {
      input.value = query;
      update(dialog);
      expect(list.innerHTML.match(/data-settings-search-result=/g) ?? []).toHaveLength(shown);
      expect(count.textContent).toBe(copy(key, variables));
      expect(list.innerHTML.match(/data-search-group /g) ?? []).toHaveLength(shown === 61 ? 2 : Number(shown > 0));
    }
  });

  it("keeps the focused search result when new results change its position", async () => {
    const source = await Promise.all(["filterSettingsSearch", "updateSettingsSearch"].map(dashboardFunction));
    const focused = { title: "Speech models", path: "Providers", targets: [{ name: "speechModel" }] };
    const entries = [
      { title: "Models", path: "Server settings" },
      { ...focused, hint: "Updated" },
    ];
    const focusCalls: string[] = [];
    const input = { value: "models", focus: () => focusCalls.push("input") };
    const list = {
      innerHTML: "",
      querySelectorAll: () => [],
      querySelector: (selector: string) => {
        const match = selector.match(/data-settings-search-result="(\d+)"/);
        if (!match) return null;
        return { focus: () => focusCalls.push(entries[Number(match[1])].title) };
      },
    };
    const elements: Record<string, object> = {
      input,
      "[data-search-results]": list,
      "[data-search-count]": { textContent: "" },
    };
    const dialog = { querySelector: (selector: string) => elements[selector] };
    const update = runInNewContext(`${source.join("\n")}\nupdateSettingsSearch`, {
      state: {},
      settingsSearchEntries: entries,
      navigationIcons: {},
      navigationIcon: String,
      ui: String,
      escapeHtml: String,
    }) as (dialog: object, entry: object) => void;
    update(dialog, focused);
    input.value = "Server settings";
    update(dialog, focused);
    expect(focusCalls).toEqual([focused.title, "input"]);
  });

  it("ignores a late settings refresh after the workspace was replaced", async () => {
    const original = { name: "Juno" };
    const replacement = { name: "Mirri" };
    const state = { guildId: "123456789012345678", overview: original, overviewRequest: 0 };
    const draftKey = `${state.guildId}/chat`;
    const drafts = new Map([[draftKey, "draft"]]);
    const pending = Promise.withResolvers<typeof original>();
    let rendered = 0;
    const source = [await dashboardFunction("loadCurrentOverview"), await dashboardFunction("refreshOverview")].join(
      "\n",
    );
    const refresh = runInNewContext(`${source}; refreshOverview`, {
      state,
      drafts,
      api: () => pending.promise,
      renderShell: () => {
        rendered += 1;
      },
      toast: () => {},
    }) as (message: string, keys: string[]) => Promise<void>;
    const refreshResult = refresh("refreshed", [draftKey]);
    state.guildId = "123456789012345679";
    state.overview = replacement;
    pending.resolve({ name: original.name });
    await refreshResult;
    expect(state.overview).toBe(replacement);
    expect(drafts.has(draftKey)).toBe(true);
    expect(rendered).toBe(0);
  });

  it("ignores stale persona refreshes, including errors and a return to the same server", async () => {
    const source = [await dashboardFunction("loadCurrentOverview"), await dashboardFunction("refreshPersonas")].join(
      "\n",
    );
    const overview = { personas: [{ personaId: 9 }] };
    const state = { guildId: "a", overview, overviewRequest: 0, avatarRevision: 0, personaId: 1 };
    let pending = Promise.withResolvers<typeof overview>();
    const effects: string[] = [];
    const refresh = runInNewContext(`${source}; refreshPersonas`, {
      state,
      api: () => pending.promise,
      toast: (message: string) => effects.push(message),
      renderView: () => effects.push("render"),
    }) as (id: number, message: string) => Promise<boolean>;
    for (const scenario of ["error", "success", "return"]) {
      pending = Promise.withResolvers();
      const request = refresh(9, "stale");
      state.guildId = "b";
      if (scenario === "return") state.guildId = "a";
      const current = { personas: [{ personaId: 1 }] };
      state.overview = current;
      if (scenario === "error") pending.reject(new Error("late"));
      else pending.resolve(overview);
      expect(await request).toBe(false);
      expect(state.overview).toBe(current);
      expect(state.personaId).toBe(1);
      expect(state.avatarRevision).toBe(0);
      expect(effects).toEqual([]);
      state.guildId = "a";
    }
    pending = Promise.withResolvers();
    const previous = pending;
    const first = refresh(1, "older");
    pending = Promise.withResolvers();
    const second = refresh(9, "newer");
    previous.resolve({ personas: [{ personaId: 1 }] });
    expect(await first).toBe(false);
    pending.resolve(overview);
    expect(await second).toBe(true);
    expect(state.overview).toBe(overview);
    expect(state.personaId).toBe(9);
    expect(state.avatarRevision).toBe(1);
    expect(effects).toEqual(["newer", "render"]);
  });

  it("reveals the channel prompt text when available and the mode when it is hidden", async () => {
    const source = await dashboardFunction("focusSearchDestination");
    const picker = {};
    const text = {};
    const mode = {};
    const fields = {};
    let channelLoaded = false;
    let textVisible = true;
    const root = {
      querySelector: (selector: string) =>
        selector.endsWith("[data-channel-picker]") ? picker : channelLoaded ? fields : null,
    };
    const entry = {
      view: "channel-settings",
      guildId: "123456789012345678",
      channelSelection: true,
      searchRoot: "[data-channel-fields]:not([hidden])",
      targets: [{ name: "channel_prompt_text" }, { name: "channel_prompt" }],
    };
    const revealed: unknown[] = [];
    const context = {
      state: { view: entry.view, guildId: entry.guildId },
      pendingSearchDestination: entry as typeof entry | null,
      document: { querySelector: () => root },
      revealSearchDestination: (target: unknown) => revealed.push(target),
      locateSearchTarget: (scope: unknown, { name }: { name: string }) => {
        if (scope !== fields) return null;
        if (name === "channel_prompt_text" && textVisible) return text;
        return name === "channel_prompt" ? mode : null;
      },
    };
    const focus = runInNewContext(`${source}\nfocusSearchDestination`, context) as () => void;

    focus();
    focus();
    expect(revealed).toEqual([picker]);
    channelLoaded = true;
    focus();
    textVisible = false;
    context.pendingSearchDestination = entry;
    focus();
    expect(revealed).toEqual([picker, text, mode]);
  });

  it("moves the search spotlight with a field pushed down by a late panel", async () => {
    const source = await dashboardFunction("showSearchSpotlight");
    const frames = new Map<number, () => void>();
    let frameId = 0;
    let top = 100;
    let opened = false;
    const spotlight = {
      get isConnected() {
        return opened;
      },
      style: { top: "" },
      setAttribute: () => {},
      matches: () => opened,
      showPopover: () => {
        opened = true;
      },
      remove: () => {
        opened = false;
      },
    };
    const context = {
      clearSearchSpotlight: () => {},
      innerWidth: 1000,
      innerHeight: 800,
      document: {
        createElement: () => spotlight,
        body: { append: () => {} },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      requestAnimationFrame: (callback: () => void) => {
        frames.set(++frameId, callback);
        return frameId;
      },
      cancelAnimationFrame: (id: number) => frames.delete(id),
    };
    const show = runInNewContext(`${source}\nshowSearchSpotlight`, context) as (target: object) => void;
    show({
      isConnected: true,
      getBoundingClientRect: () => ({ top, bottom: top + 60, left: 20, right: 200 }),
      closest: () => null,
    });
    const original = Number.parseFloat(spotlight.style.top);
    top += 190;
    for (const [id, callback] of [...frames]) {
      frames.delete(id);
      callback();
    }
    expect(Number.parseFloat(spotlight.style.top) - original).toBe(190);
    context.clearSearchSpotlight();
    expect(opened).toBe(false);
    expect(frames.size).toBe(0);
  });

  it("filters channel choices while preserving stored selections outside the allowlist", async () => {
    const source = [await dashboardFunction("channelMarker"), await dashboardFunction("renderChannelSelector")].join(
      "\n",
    );
    const overview = {
      allowedChannelIds: ["1"],
      channelWhitelistActive: true,
      channels: [
        { id: "1", name: "general" },
        { id: "2", name: "private", voice: true },
      ],
    };
    const render = runInNewContext(`${source}; renderChannelSelector`, {
      state: { overview },
      navigationIcon: String,
      ui: String,
      escapeHtml: String,
    });
    const filtered = render("channelDiscIds", ["2"]);
    expect(filtered).toContain('data-channel-search="general');
    expect(filtered).not.toContain('data-channel-search="private');
    expect(filtered).toContain('<label hidden><input type="checkbox" name="channelDiscIds" value="2" checked>');
    const all = render("allowedChannels", []);
    expect(all).toContain('data-channel-search="private');
    expect(all).toContain('aria-label="voice_channel"');
    expect(filtered).not.toContain('aria-label="voice_channel"');
    overview.allowedChannelIds = [];
    expect(render("channelDiscIds", [])).not.toContain("data-channel-search");
    overview.channelWhitelistActive = false;
    expect(render("channelDiscIds", [])).toContain('data-channel-search="private');
  });

  it("preserves stored admin selections when their channels are hidden from the inventory", async () => {
    const source = [await dashboardFunction("channelMarker"), await dashboardFunction("renderChannelSelector")].join(
      "\n",
    );
    const overview = { channels: [{ id: "1", name: "general" }], allowedChannelIds: [] };
    const render = runInNewContext(`${source}; renderChannelSelector`, {
      state: { overview },
      navigationIcon: String,
      ui: String,
      escapeHtml: String,
    });
    const options = { preserveMissing: true };
    expect(render("personaChannels", ["1", "2"], false, overview.channels, options)).toContain(
      '<label hidden><input type="checkbox" name="personaChannels" value="2" checked>',
    );
    const single = render("thought_log_channel_disc_id", ["2"], true, overview.channels, options);
    expect(single).toContain('name="thought_log_channel_disc_id" value="2" checked');
    expect(single).toContain('name="thought_log_channel_disc_id" value=""');
    expect(single).not.toContain('name="thought_log_channel_disc_id" value="" checked');

    const collectSource = await dashboardFunction("collectSettingsPatch");
    const collect = runInNewContext(`${collectSource}; collectSettingsPatch`);
    const input = { value: "2" };
    let unavailableChecked = true;
    const form = {
      elements: { namedItem: () => input },
      querySelector: () => (unavailableChecked ? input : null),
    };
    const section = { fields: [{ key: "thought_log_channel_disc_id", type: "select" }] };
    const changed = new Set(["thought_log_channel_disc_id"]);
    expect(collect(form, section, changed)).toEqual({});
    unavailableChecked = false;
    input.value = "";
    expect(collect(form, section, changed)).toEqual({ thought_log_channel_disc_id: null });
  });

  it("filters flat Collection channel rows within their own category", async () => {
    const source = await dashboardFunction("filterChannelGroup");
    const rows = await dashboardFunction("channelGroupRows");
    const filter = runInNewContext(`${rows}\n${source}\nfilterChannelGroup`) as (
      heading: unknown,
      query: string,
      expanded: boolean,
    ) => void;
    const nextGroup = { hidden: false, hasAttribute: () => false };
    const second = {
      hidden: false,
      dataset: { channelSearch: "memes quality not guaranteed" },
      hasAttribute: (name: string) => name === "data-channel-search",
      nextElementSibling: nextGroup,
    };
    const first = { ...second, dataset: { channelSearch: "general say hi" }, nextElementSibling: second };
    const attributes = new Map();
    const heading = {
      hidden: false,
      nextElementSibling: first,
      setAttribute: (name: string, value: string) => attributes.set(name, value),
    };
    filter(heading, "", false);
    expect(first.hidden && second.hidden).toBe(true);
    expect(attributes.get("aria-expanded")).toBe("false");
    filter(heading, "quality", true);
    expect(first.hidden).toBe(true);
    expect(second.hidden).toBe(false);
    expect(nextGroup.hidden).toBe(false);
    expect(heading.hidden).toBe(false);
    filter(heading, "unmatched", true);
    expect(heading.hidden).toBe(true);
  });

  it("ranks setting names ahead of descriptions and matches words across their location", async () => {
    const source = await dashboardFunction("filterSettingsSearch");
    const filter = runInNewContext(`${source}; filterSettingsSearch`);
    const entries = [
      { title: "Sampling", path: "Server", hint: "Temperature controls" },
      { title: "Temperature", path: "Personal", hint: "" },
      { title: "Temperature", path: "Server", hint: "" },
    ];
    expect(filter(entries, "temperature").map((entry: { title: string }) => entry.title)).toEqual([
      "Temperature",
      "Temperature",
      "Sampling",
    ]);
    expect(filter(entries, "SERVER temperature")).toHaveLength(2);
    expect(filter(entries, "not-a-setting")).toHaveLength(0);
    expect(filter(entries, "")).toHaveLength(3);
    const personaEntries = [
      { title: "nickname", path: "Personas / Juno", hint: "triggerWords" },
      { title: "triggerWords", path: "Personas / Juno", hint: "" },
      { title: "triggerWords", path: "Personas / Mirri", hint: "" },
    ];
    expect(filter(personaEntries, "Juno triggerWords")).toEqual([personaEntries[1], personaEntries[0]]);
    const serverSettings = { title: "Server Settings", path: "Server Settings", hint: "" };
    const crossServerMemory = { title: "Cross-server short-term memory", path: "My settings", hint: "" };
    expect(filter([crossServerMemory, serverSettings], "server settings")[0]).toBe(serverSettings);
    const special = { title: "Model", path: "Automation", priority: "low" };
    const general = { title: "Primary models", path: "Server", priority: "high", alias: "model, Hauptmodell" };
    expect(filter([special, general], "model")).toEqual([general, special]);
    expect(filter([special, general], "Hauptmodell")).toEqual([general]);
    expect(filter([special, general], "automation model")).toEqual([special]);
  });

  it("puts sprite editing and deletion in the dialog and keeps the tile a single action", async () => {
    const tileSource = await dashboardFunction("renderSpriteTile");
    const dialogSource = await dashboardFunction("renderSpriteDialog");
    const previewSource = await dashboardFunction("renderSpritePreview");
    const shared = {
      escapeHtml: String,
      ui: String,
      navigationIcon: () => "",
      personaSticker: () => "",
      fieldLabel: String,
    };
    const sprite = {
      key: "smile",
      name: "Smile",
      instructions: "When greeting someone",
      identity: true,
      imageUrl: "/sprite.png",
    };
    const tile = runInNewContext(`(${tileSource})`, shared) as (sprite: unknown) => string;
    const dialog = runInNewContext(`${previewSource}\n${dialogSource}\nrenderSpriteDialog`, shared) as (
      personaId: number,
      sprite: unknown,
      limits: { name: number; instructions: number },
    ) => string;
    const tileHtml = tile(sprite);
    const editHtml = dialog(2, sprite, { name: 32, instructions: 200 });
    const createHtml = dialog(2, undefined, { name: 32, instructions: 200 });

    expect(tileHtml).toContain('data-sprite-edit="smile"');
    expect(tileHtml).toContain(sprite.instructions);
    expect(tileHtml).not.toContain("data-sprite-remove");
    expect(editHtml).toContain('data-sprite-key="smile"');
    expect(editHtml).toContain("data-hold data-sprite-remove");
    expect(editHtml).toMatch(
      /<label[^>]+data-upload-zone>[\s\S]*<img[^>]+src="\/sprite\.png"[\s\S]*<input type="file"[^>]*>\s*<\/label>/,
    );
    expect(editHtml.match(/type="file"/g)).toHaveLength(1);
    expect(createHtml).not.toContain("data-sprite-remove");
  });

  it("omits untouched settings and sends the full selection only for a changed group", async () => {
    const source = await Promise.all(["changedFieldNames", "collectSettingsPatch"].map(dashboardFunction));
    const { changedFieldNames, collectSettingsPatch } = runInNewContext(
      `${source.join("\n")}\n({ changedFieldNames, collectSettingsPatch })`,
    );
    const baseline = [
      { name: "system_prompt", value: "Original" },
      { name: "message_fetch_limit", value: "20" },
      { name: "channels", value: "1", checked: true },
      { name: "channels", value: "2", checked: false },
    ];
    const edited = structuredClone(baseline);
    const form = {
      elements: { namedItem: (name: string) => edited.find((entry) => entry.name === name) },
      querySelector: () => null,
      querySelectorAll: () => edited.filter(({ name }) => name === "channels"),
    };
    const fields = [
      { key: "system_prompt", type: "textarea" },
      { key: "message_fetch_limit", type: "number" },
      { key: "channels", type: "channels" },
    ];
    const patch = () => collectSettingsPatch(form, { fields }, changedFieldNames(baseline, edited));
    edited[1].value = "30";
    expect(patch()).toEqual({ message_fetch_limit: 30 });
    edited[1].value = "20";
    edited[3].checked = true;
    expect(patch()).toEqual({ channels: ["1", "2"] });
    edited[3].checked = false;
    expect(patch()).toEqual({});
  });

  it("restores the neighboring persona draft after a save without leaking it to another persona", async () => {
    const source = await Promise.all(["initLocalEditForm", "captureDraft", "completeFormSave"].map(dashboardFunction));
    const { initLocalEditForm, captureDraft, completeFormSave } = runInNewContext(
      `${source.join("\n")}\n({ initLocalEditForm, captureDraft, completeFormSave })`,
      {
        state: { guildId: "1" },
        window: { TomoriFX: { enhance() {}, saved() {} } },
        drafts: new Map(),
        formBaselines: new WeakMap(),
        formSnapshot: (form: { value: string }) => [{ value: form.value }],
        restoreSnapshot: (form: { value: string }, saved: { value: string }[]) => {
          form.value = saved[0].value;
        },
      },
    );
    const card = (personaSection: string, personaId = "9") => {
      const form = {
        value: "",
        dataset: { personaSection, personaId, fx: "track" },
        matches: () => false,
        querySelector: () => null,
      };
      initLocalEditForm(form);
      return form;
    };
    const identity = card("identity");
    const prompt = card("prompt");
    identity.value = "Mirri";
    prompt.value = "draft";
    captureDraft(identity);
    captureDraft(prompt);
    completeFormSave(identity);
    expect(card("identity").value).toBe("");
    expect(card("prompt", "10").value).toBe("");
    expect(card("prompt").value).toBe("draft");
  });

  it("reveals save and discard only while a form differs from its baseline", async () => {
    const captureSource = await dashboardFunction("captureDraft");
    const actionsSource = await dashboardFunction("setEditActions");
    const discard = { hidden: false, hasAttribute: (name: string) => name === "data-discard-draft" };
    const save = { hidden: false, dataset: {}, previousElementSibling: discard };
    const form = {
      dataset: { draftKey: "profile/identity" },
      matches: () => false,
      querySelectorAll: () => [save],
    };
    let value = "Mirri";
    const snapshot = () => [{ name: "nickname", value }];
    const drafts = new Map();
    const capture = runInNewContext(`${actionsSource}; ${captureSource}; captureDraft`, {
      editSubmit: "button",
      window: { TomoriFX: { reflowActions: (_row: unknown, update: () => void) => update() } },
      drafts,
      formBaselines: new Map([[form, snapshot()]]),
      formSnapshot: snapshot,
    }) as (form: unknown) => void;
    capture(form);
    expect([save.hidden, discard.hidden, drafts.size]).toEqual([true, true, 0]);
    value = "Juno";
    capture(form);
    expect([save.hidden, discard.hidden, drafts.size]).toEqual([false, false, 1]);
    value = "Mirri";
    capture(form);
    expect([save.hidden, discard.hidden, drafts.size]).toEqual([true, true, 0]);
  });

  it("renders a widened PostgreSQL REAL value without floating-point noise", async () => {
    const format = await dashboardFunction("formatStoredParameterValue");
    const field = await dashboardFunction("renderSettingField");
    const attributes = await dashboardFunction("searchAttributes");
    const render = runInNewContext(`${format}; ${attributes}; ${field}; renderSettingField`, {
      escapeHtml: String,
      fieldLabel: String,
    }) as (field: object, value: number | null) => string;
    const topP = { type: "number", key: "llm_top_p", label: "Top P", min: 0, max: 1, step: 0.01, nullable: true };
    expect(render(topP, Math.fround(0.95))).toContain('value="0.95"');
    expect(render(topP, null)).toContain('value=""');
  });

  it("keeps a connection without models selectable and repairs selection after deletion", async () => {
    const connectionsSource = await dashboardFunction("providerConnections");
    const selectSource = await dashboardFunction("selectProviderConnection");
    const state = { providerConnection: { personal: "endpoint:5", server: null } };
    const select = runInNewContext(`${connectionsSource}; ${selectSource}; selectProviderConnection`, { state }) as (
      data: unknown,
      scope: string,
    ) => { connections: { key: string; endpoint?: { models: unknown[] } }[]; connection: { key: string } | null };
    const data = {
      providers: [
        { provider: "openrouter", displayName: "OpenRouter" },
        { provider: "custom:5", displayName: "Local" },
      ],
      connections: [{ connectionId: 5, label: "Local", providers: ["custom:5"], models: [] }],
    };
    const initial = select(data, "personal");
    expect(initial.connections).toHaveLength(2);
    expect(initial.connection?.key).toBe("endpoint:5");
    expect(initial.connections[1].endpoint?.models).toHaveLength(0);
    expect(select({ providers: data.providers.slice(0, 1), connections: [] }, "personal").connection?.key).toBe(
      "provider:openrouter",
    );
    expect(select({ providers: [], connections: [] }, "personal").connection).toBeNull();
    expect(state.providerConnection.personal).toBeNull();
  });

  it("ignores stale provider workspace responses after a guild switch or newer refresh", async () => {
    const source = await dashboardFunction("loadProviderWorkspace");
    const state = {
      guildId: "1",
      view: "personal-providers",
      providerData: { personal: null as unknown, server: null },
    };
    const pending: ((value: unknown) => void)[] = [];
    const load = runInNewContext(
      `const providerLoadVersion = {personal: 0, server: 0}; ${source}; loadProviderWorkspace`,
      {
        state,
        api: () => new Promise((resolve) => pending.push(resolve)),
        renderView: () => {},
        toast: () => {},
      },
    ) as (scope: string) => Promise<boolean>;
    const oldGuild = load("personal");
    state.guildId = "2";
    const older = load("personal");
    const latest = load("personal");
    const expected = { providers: [] };
    pending[2](expected);
    expect(await latest).toBe(true);
    pending[1]({ old: true });
    pending[0]({ oldGuild: true });
    expect(await older).toBe(false);
    expect(await oldGuild).toBe(false);
    expect(state.providerData.personal).toBe(expected);
  });

  it("keeps the active provider selected when the submenu needs a searchable select", async () => {
    const source = await dashboardFunction("renderProviderPicker");
    const render = runInNewContext(`(${source})`, { ui: String, escapeHtml: String });
    const connections = Array.from({ length: 8 }, (_, index) => ({
      key: `endpoint:${index + 1}`,
      name: `Local ${index + 1}`,
    }));
    const active = connections[2].key;
    for (const scope of ["personal", "server"]) {
      const segmented = render(connections.slice(0, 5), active, scope);
      expect(segmented.activeTab).toBe(`${scope}-connection-2`);
      expect(segmented.markup).toContain(`aria-selected="true" tabindex="0" data-connection-select="${active}"`);
      const select = render(connections, active, scope);
      expect(select.markup).toContain(`data-provider-select="${scope}" data-searchable`);
      expect(select.markup).toContain(`value="${active}" selected`);
      for (const connection of connections) expect(select.markup).toContain(`value="${connection.key}"`);
    }
  });

  it("lists only the selected provider's available models", async () => {
    const source = await dashboardFunction("renderConnectionModels");
    const render = runInNewContext(`(${source})`, {
      ui: (key: string) => key,
      escapeHtml: (value: string) => value,
    }) as (data: unknown, scope: string, provider: string) => string;
    const html = render(
      {
        models: {
          options: {
            text: [
              { provider: "one", label: "Model one" },
              { provider: "two", label: "Model two" },
            ],
          },
        },
      },
      "server",
      "one",
    );
    expect(html).toContain("Model one");
    expect(html).not.toContain("Model two");
  });
});
