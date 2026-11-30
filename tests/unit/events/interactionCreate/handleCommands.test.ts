import { describe, expect, it, spyOn } from "bun:test";
import { MessageFlags, type Client, type AutocompleteInteraction, type ChatInputCommandInteraction } from "discord.js";
import { PrivacyLevel, type TomoriState } from "@/types/db/schema";
import { cooldownRepository, personaRepository, statRepository, userRepository } from "@/utils/db/repositories";
import { clearTomoriStateCache } from "@/utils/cache/tomoriStateCache";
import * as whitelistCache from "@/utils/cache/channelWhitelistCache";
import { DatabaseUnavailableError } from "@/types/errors";
import { invalidateUserCache } from "@/utils/cache/userCache";
import * as interactionHelper from "@/utils/discord/interactionHelper";
import { log } from "@/utils/misc/logger";
import { initializeLocalizer } from "@/utils/text/localizer";
import { useEnvSandbox } from "../../../helpers/env";
import { makeFakeInteraction } from "../../../helpers/fakeInteraction";
import { createUserRow } from "../../../helpers/fixtures";
import { localizedCopy } from "../../../helpers/localeCases";
import { execute as executeHelp } from "@/commands/help";
import type { UserRow } from "@/types/db/schema";
import handler, { resolveCommandCooldown } from "@/events/interactionCreate/handleCommands";

describe("handleCommands", () => {
  it("keeps /punish and /reward on the configured conditioning cooldown after leaving that category", () => {
    const conditioningCooldown = 3000;
    const defaultCooldown = 1600;

    expect(resolveCommandCooldown("conditioning", 1)).toBe(conditioningCooldown);
    expect(resolveCommandCooldown("punish", 1)).toBe(conditioningCooldown);
    expect(resolveCommandCooldown("reward", 1)).toBe(conditioningCooldown);

    expect(resolveCommandCooldown("unknown-command", 1)).toBe(defaultCooldown);
  });

  it("scales every cooldown by COMMAND_COOLDOWN_SCALE, keeping /persona proportionally longer", () => {
    expect(resolveCommandCooldown("persona", 0.1)).toBe(1000);
    expect(resolveCommandCooldown("config", 0.1)).toBe(300);
    expect(resolveCommandCooldown("persona", 0)).toBe(0);
  });

  it("should respond with empty array for autocomplete when no autocomplete map matches", async () => {
    type MockAutocompleteInteraction = {
      isAutocomplete: () => boolean;
      isChatInputCommand: () => boolean;
      commandName: string;
      options: {
        getSubcommandGroup: () => string | null;
        getSubcommand: () => string | null;
      };
      respond: (choices: unknown[]) => Promise<void>;
      user: { id: string };
    };

    const mockInteraction: MockAutocompleteInteraction = {
      isAutocomplete: () => true,
      isChatInputCommand: () => false,
      commandName: "unknown-command",
      options: {
        getSubcommandGroup: () => null,
        getSubcommand: () => null,
      },
      respond: async () => {},
      user: { id: "123" },
    };

    const respondSpy = spyOn(mockInteraction, "respond");
    await handler({} as Client, mockInteraction as unknown as AutocompleteInteraction);
    expect(respondSpy).toHaveBeenCalledWith([]);
  });

  it("should respond with an empty array when the autocomplete handler throws, and not double-respond", async () => {
    type MockAutocompleteInteraction = {
      isAutocomplete: () => boolean;
      isChatInputCommand: () => boolean;
      commandName: string;
      options: {
        getSubcommandGroup: () => string | null;
        getSubcommand: () => string | null;
      };
      respond: (choices: unknown[]) => Promise<void>;
      responded: boolean;
      user: { id: string };
    };

    const mockInteraction: MockAutocompleteInteraction = {
      isAutocomplete: () => true,
      isChatInputCommand: () => false,
      commandName: "conditioning",
      options: {
        getSubcommandGroup: () => null,
        getSubcommand: () => "punish",
      },
      respond: async () => {
        mockInteraction.responded = true;
      },
      responded: false,
      user: { id: "123" },
    };

    const respondSpy = spyOn(mockInteraction, "respond");
    const cooldownSpy = spyOn(cooldownRepository, "setCommandCategoryCooldown");
    const userSpy = spyOn(userRepository, "register");
    const statSpy = spyOn(statRepository, "recordStat");

    // Reading the channel is the first thing the persona helper does, so throwing here exercises
    // the dispatcher's catch without stubbing the helper itself.
    Object.defineProperty(mockInteraction, "channel", {
      get: () => {
        throw new Error("Mock error in handler");
      },
    });

    await handler({} as Client, mockInteraction as unknown as AutocompleteInteraction);

    expect(respondSpy).toHaveBeenCalledWith([]);
    expect(cooldownSpy).not.toHaveBeenCalled();
    expect(userSpy).not.toHaveBeenCalled();
    expect(statSpy).not.toHaveBeenCalled();

    cooldownSpy.mockRestore();
    userSpy.mockRestore();
    statSpy.mockRestore();
  });
});

// Must dispatch through the router instead of calling the handler directly because TypeScript lets a one-arg handler
// compile while receiving client first.
describe("autocomplete dispatch reaches its handler with the interaction", () => {
  it("passes the interaction, not the client, to a registered autocomplete handler", async () => {
    const persona = {
      persona_id: 42,
      persona_nickname: "Nerine",
      is_alter: false,
      config: {},
      llm: {},
    } as unknown as TomoriState;

    const personaSpy = spyOn(personaRepository, "loadAllForServer").mockResolvedValue([persona]);
    const userSpy = spyOn(userRepository, "loadByDiscordId").mockResolvedValue(null);
    const whitelistSpy = spyOn(whitelistCache, "getCachedWhitelistStatus").mockResolvedValue({
      isTriggerAllowed: true,
    } as unknown as Awaited<ReturnType<typeof whitelistCache.getCachedWhitelistStatus>>);
    clearTomoriStateCache();

    let received: { name: string; value: string }[] | null = null;
    const channel = { id: "channel-1", isThread: () => false };
    const mockInteraction = {
      isAutocomplete: () => true,
      isChatInputCommand: () => false,
      commandName: "punish",
      guild: {
        id: "guild-1",
        members: { cache: { get: () => ({ roles: { cache: [] } }) } },
        channels: { cache: { get: () => channel } },
      },
      channel,
      user: { id: "user-1" },
      options: {
        getSubcommandGroup: () => null,
        getSubcommand: () => "bite",
        getFocused: () => "ner",
      },
      responded: false,
      respond: async (choices: { name: string; value: string }[]) => {
        received = choices;
      },
    };

    await handler({} as Client, mockInteraction as unknown as AutocompleteInteraction);

    expect<{ name: string; value: string }[] | null>(received).toEqual([{ name: "Nerine", value: "42" }]);

    personaSpy.mockRestore();
    userSpy.mockRestore();
    whitelistSpy.mockRestore();
  });
});

describe("slash command blacklist read failures", () => {
  it("distinguishes an unreadable blacklist from a confirmed block on repeated /refresh calls", async () => {
    const { interaction } = makeFakeInteraction({ guildId: "guild-refresh" });
    const commandInteraction = Object.assign(interaction, {
      commandName: "refresh",
      locale: "en-US",
      isAutocomplete: () => false,
      isChatInputCommand: () => true,
      options: {
        ...interaction.options,
        getSubcommandGroup: () => null,
        getSubcommand: () => null,
      },
    }) as unknown as ChatInputCommandInteraction;
    invalidateUserCache(interaction.user.id);
    const rowSpy = spyOn(userRepository, "loadByDiscordId").mockResolvedValue(null);
    const privacySpy = spyOn(userRepository, "getPrivacyLevel").mockResolvedValue(PrivacyLevel.MINIMAL);
    const blacklistSpy = spyOn(userRepository, "isBlacklisted").mockRejectedValue(
      new DatabaseUnavailableError("Blacklist read unavailable"),
    );
    const replySpy = spyOn(interactionHelper, "replyInfoEmbed").mockResolvedValue(undefined);
    const errorSpy = spyOn(log, "error").mockResolvedValue(undefined);
    const cooldownSpy = spyOn(cooldownRepository, "hasCommandCategoryCooldown").mockResolvedValue(true);
    const remainingSpy = spyOn(cooldownRepository, "getRemainingCommandCategoryCooldownSeconds").mockResolvedValue(1);
    try {
      await handler({} as Client, commandInteraction);
      expect(replySpy.mock.calls.at(-1)?.[2]).toMatchObject({
        titleKey: "general.errors.database_unavailable_title",
        descriptionKey: "general.errors.database_unavailable_description",
      });
      expect(cooldownSpy).not.toHaveBeenCalled();

      blacklistSpy.mockResolvedValue(false);
      await handler({} as Client, commandInteraction);
      expect(replySpy.mock.calls.at(-1)?.[2]).toMatchObject({
        titleKey: "general.cooldown_title",
        descriptionKey: "general.cooldown",
      });

      invalidateUserCache(interaction.user.id);
      blacklistSpy.mockResolvedValue(true);
      await handler({} as Client, commandInteraction);
      expect(replySpy.mock.calls.at(-1)?.[2]).toMatchObject({
        titleKey: "general.errors.blacklisted_title",
        descriptionKey: "general.errors.blacklisted_description",
      });
    } finally {
      for (const spy of [rowSpy, privacySpy, blacklistSpy, replySpy, errorSpy, cooldownSpy, remainingSpy]) {
        spy.mockRestore();
      }
      invalidateUserCache(interaction.user.id);
    }
  });
});

describe("panel command acknowledgement", () => {
  useEnvSandbox(["WEB_SETTINGS_ENABLED", "WEB_SETTINGS_PUBLIC_URL"]);

  it("acknowledges panel entries before dispatcher I/O", async () => {
    const cooldownSpy = spyOn(cooldownRepository, "hasCommandCategoryCooldown");
    const replySpy = spyOn(interactionHelper, "replyInfoEmbed").mockResolvedValue(undefined);
    try {
      for (const commandName of ["help", "config", "setup"]) {
        const { interaction, calls } = makeFakeInteraction();
        const command = Object.assign(interaction, {
          commandName,
          locale: "en-US",
          isAutocomplete: () => false,
          isChatInputCommand: () => true,
          options: {
            ...interaction.options,
            getSubcommandGroup: () => null,
            getSubcommand: () => null,
          },
        }) as unknown as ChatInputCommandInteraction;
        cooldownSpy.mockImplementation(async () => {
          expect(interaction.deferred).toBe(true);
          return true;
        });
        const remainingSpy = spyOn(cooldownRepository, "getRemainingCommandCategoryCooldownSeconds").mockResolvedValue(
          1,
        );
        try {
          await handler({} as Client, command);
          expect(calls.filter((call) => call.method === "deferReply")).toHaveLength(1);
          if (commandName === "help") {
            await executeHelp({} as Client, command, {} as UserRow, "en-US");
            expect(calls.some((call) => call.method === "editReply")).toBe(true);
            expect(calls.some((call) => call.method === "reply")).toBe(false);
          }
        } finally {
          remainingSpy.mockRestore();
        }
      }
    } finally {
      cooldownSpy.mockRestore();
      replySpy.mockRestore();
    }
  });

  it("defers /dashboard before loading the user and edits the private reply with the link", async () => {
    await initializeLocalizer();
    process.env.WEB_SETTINGS_ENABLED = "true";
    process.env.WEB_SETTINGS_PUBLIC_URL = "https://example.test";

    const { interaction, calls } = makeFakeInteraction();
    interaction.user.id = "100000000000000001";
    const command = Object.assign(interaction, {
      commandName: "dashboard",
      locale: "en-US",
      isAutocomplete: () => false,
      isChatInputCommand: () => true,
      options: {
        ...interaction.options,
        getSubcommandGroup: () => null,
        getSubcommand: () => null,
      },
    }) as unknown as ChatInputCommandInteraction;
    const user = createUserRow({ user_disc_id: interaction.user.id });
    let deferredBeforeLookup = false;
    const loadUser = spyOn(userRepository, "loadByDiscordId").mockImplementation(async () => {
      deferredBeforeLookup = interaction.deferred;
      return user;
    });
    const checkCooldown = spyOn(cooldownRepository, "hasCommandCategoryCooldown").mockResolvedValue(false);
    const setCooldown = spyOn(cooldownRepository, "setCommandCategoryCooldown").mockResolvedValue(undefined);
    try {
      await handler({} as Client, command);
      expect(deferredBeforeLookup).toBe(true);
      expect(calls.map((call) => call.method)).toEqual(["deferReply", "editReply"]);
      expect(calls[0]?.args[0]).toEqual({ flags: MessageFlags.Ephemeral });
      const card = calls[1]?.args[0];
      expect(card).toMatchObject({ flags: MessageFlags.IsComponentsV2 });
      expect(JSON.stringify(card)).toContain(
        localizedCopy("en-US", "general.dashboard.command_open", { url: "https://example.test/settings" }),
      );
    } finally {
      loadUser.mockRestore();
      checkCooldown.mockRestore();
      setCooldown.mockRestore();
    }
  });
});
