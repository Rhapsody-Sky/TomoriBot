import { MessageFlags, type ChatInputCommandInteraction, type Client, type SlashCommandBuilder } from "discord.js";
import type { UserRow } from "@/types/db/schema";
import { buildNoticeContainer } from "@/utils/discord/ui/interactionCore";
import { localizer } from "@/utils/text/localizer";
import { getDashboardRuntimeConfig } from "@/web/dashboard/runtimeConfig";

export const configureCommand = (command: SlashCommandBuilder) =>
  command.setName("dashboard").setDescription(localizer("en-US", "general.dashboard.command_description"));

export async function execute(
  client: Client,
  interaction: ChatInputCommandInteraction,
  _userData: UserRow,
  locale: string,
): Promise<void> {
  const config = getDashboardRuntimeConfig(client);
  await interaction.reply({
    components: buildNoticeContainer({
      locale,
      titleKey: config.enabled ? "general.dashboard.command_open" : "general.dashboard.command_disabled",
      titleVars: { url: `${config.publicUrl}/settings` },
      minimal: true,
    }),
    flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
  });
}
