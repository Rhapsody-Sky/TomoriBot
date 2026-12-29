import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import type { ButtonInteraction, Client, Guild, Message, ModalSubmitInteraction } from "discord.js";
import type { PresetExportData } from "@/types/preset/presetExport";
import { initializeLocalizer } from "@/utils/text/localizer";
import * as importAlterPresetModule from "@/utils/persona/importAlterPreset";
import { attachImportNowCollector, type ImportNowCollectorParams } from "@/utils/persona/importNowButton";
import { localizedCopy, localizedProse } from "../../helpers/localeCases";
import { useEnvSandbox } from "../../helpers/env";

beforeAll(async () => initializeLocalizer());
useEnvSandbox(["WEB_SETTINGS_ENABLED", "WEB_SETTINGS_PUBLIC_URL"]);

type CollectHandler = (interaction: ButtonInteraction) => Promise<void>;

function renderImportFailure(): Promise<string> {
  const followUps: unknown[] = [];
  let onCollect: CollectHandler | undefined;
  const collector = {
    on(event: string, handler: unknown) {
      if (event === "collect") onCollect = handler as CollectHandler;
      return collector;
    },
    stop: () => {},
  };
  const message = { createMessageComponentCollector: () => collector } as unknown as Message;

  attachImportNowCollector({
    message,
    client: {} as Client,
    guild: { id: "123456789012345678" } as Guild,
    serverDiscId: "123456789012345678",
    locale: "en-US",
    presetData: {} as PresetExportData,
    avatarImageBuffer: null,
    containerOptions: {} as ImportNowCollectorParams["containerOptions"],
    sourceInteraction: {} as ModalSubmitInteraction,
  });

  if (!onCollect) throw new Error("Import Now collector did not register its collect handler");
  return onCollect({
    customId: "persona_import_now",
    memberPermissions: { has: () => true },
    user: { id: "123456789012345678" },
    deferUpdate: async () => {},
    followUp: async (payload: unknown) => {
      followUps.push(payload);
      return payload;
    },
  } as unknown as ButtonInteraction).then(() => JSON.stringify(followUps[0]));
}

describe("Import Now button", () => {
  it("adds the dashboard setup link only while enabled when no main persona exists", async () => {
    using _importFailure = spyOn(importAlterPresetModule, "importAlterPreset").mockResolvedValue({
      ok: false,
      reason: "no_main_persona",
    });

    process.env.WEB_SETTINGS_ENABLED = "true";
    process.env.WEB_SETTINGS_PUBLIC_URL = "https://dashboard.example.test";
    const enabled = await renderImportFailure();
    expect(enabled).toMatch(localizedProse("en-US", "general.errors.tomori_not_setup_description"));
    expect(enabled).toContain(localizedCopy("en-US", "general.dashboard.setup_discord_link"));
    expect(enabled).toContain("https://dashboard.example.test/settings/setup?case=server&guild=123456789012345678");

    process.env.WEB_SETTINGS_ENABLED = "false";
    const disabled = await renderImportFailure();
    expect(disabled).toMatch(localizedProse("en-US", "general.errors.tomori_not_setup_description"));
    expect(disabled).not.toContain(localizedCopy("en-US", "general.dashboard.setup_discord_link"));
  });
});
