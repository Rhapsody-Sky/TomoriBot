import type { Client } from "discord.js";
import { log } from "@/utils/misc/logger";
import { getDashboardRuntimeConfig } from "./dashboard/runtimeConfig";

export function registerSettingsDashboardPlugin(client: Client, signal: AbortSignal): void {
  if (!getDashboardRuntimeConfig(client).enabled) return;
  client.once("clientReady", () => {
    if (signal.aborted) return;
    void import("./dashboard/server")
      .then(({ startSettingsWebsite }) => startSettingsWebsite(client, signal))
      .catch((error) => log.error("Failed to load settings dashboard plugin", error));
  });
}
