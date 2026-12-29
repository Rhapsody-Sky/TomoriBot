import type { Client } from "discord.js";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { applyProviderCopy, previewProviderCopy } from "@/utils/db/repositories/ProviderCopyRepository";
import { verifyProviderOwnership } from "@/utils/db/repositories/ProviderOwnershipRepository";
import { fetchManagedProviderSource, PROVIDER_SOURCE_ID } from "@/utils/discord/providerCopySource";
import { getProviderDisplayName } from "@/utils/provider/providerInfoRegistry";
import { localizer } from "@/utils/text/localizer";
import { authorizeGuildMember } from "../auth";
import { checkDashboardWork } from "../cluster";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { BASE_PATH, type DashboardEnv, requireGuildContext } from "../http";
import { dashboardLocale } from "../locale";

const transferPath = `${BASE_PATH}/api/guilds/:guildId/providers/server`;
const entryId = z
  .string()
  .max(128)
  .regex(/^(brave|provider:[a-z0-9_-]+|endpoint:[1-9]\d*)$/);
const verifySchema = z.strictObject({ entryId, apiKey: z.string().trim().min(1).max(4000) });
const previewSchema = z.strictObject({
  sourceId: z.string().regex(PROVIDER_SOURCE_ID),
  selection: z.never().optional(),
});
const copySchema = previewSchema.extend({
  selection: z.array(z.strictObject({ id: entryId, revision: z.string().regex(/^[a-f0-9]{64}$/) })).min(1),
});
const MAX_VERIFY_ATTEMPTS = 5;

function denied() {
  return new DashboardServiceError(
    "provider_forbidden",
    403,
    localizer(dashboardLocale(), "general.dashboard.provider_transfer_forbidden"),
  );
}

function invalid() {
  return new DashboardServiceError(
    "provider_transfer_invalid",
    422,
    localizer(dashboardLocale(), "general.dashboard.provider_transfer_invalid"),
  );
}

export function registerProviderTransferRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const attempts = new Map<string, { count: number }>();
  const authorize = async (context: Context<DashboardEnv>) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    if (result.guild.isDirectMessage) throw denied();
    return { target: result.guild.id, user: result.actor.discordId };
  };

  app.post(`${transferPath}/verify`, async (context) => {
    const access = await authorize(context);
    if (access instanceof Response) return access;
    const parsed = verifySchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw invalid();
    const { user, target } = access;
    const bucket = `${target}:${user}`;
    let window = attempts.get(bucket);
    if (!window) {
      window = { count: 0 };
      attempts.set(bucket, window);
      setTimeout(() => attempts.delete(bucket), 60_000).unref();
    }
    if (window.count >= MAX_VERIFY_ATTEMPTS)
      throw new DashboardServiceError(
        "provider_verify_limit",
        429,
        localizer(dashboardLocale(), "general.dashboard.provider_verify_limit"),
      );
    window.count++;
    checkDashboardWork();
    const verified = await verifyProviderOwnership(target, user, parsed.data.entryId, parsed.data.apiKey);
    if (!verified)
      throw new DashboardServiceError(
        "provider_verify_failed",
        422,
        localizer(dashboardLocale(), "general.dashboard.provider_verify_failed"),
      );
    window.count--;
    return context.json({ verified: true });
  });

  async function copy(context: Context<DashboardEnv>, preview: boolean) {
    const access = await authorize(context);
    if (access instanceof Response) return access;
    const { target, user } = access;
    const parsed = (preview ? previewSchema : copySchema).safeParse(await context.req.json().catch(() => null));
    if (!parsed.success || parsed.data.sourceId === target) throw invalid();
    const { sourceId } = parsed.data;
    const source = await fetchManagedProviderSource(client, sourceId, user);
    if (!source || !(await authorizeGuildMember(client, user, context.env.guild, true))) throw denied();
    checkDashboardWork();

    if (!parsed.data.selection) {
      const items = await previewProviderCopy(sourceId, target, user);
      if (!items) throw denied();
      return context.json({
        source: source.name,
        items: items.map((item) => ({
          id: item.id,
          name:
            item.kind === "provider"
              ? getProviderDisplayName(item.name)
              : item.kind === "brave"
                ? "Brave Search"
                : item.name,
          reason: item.reason,
          models: item.models,
          backups: item.backups,
          skipped: item.otherBackups + item.unverifiedBackups + item.unavailableBackups,
          revision: item.revision,
        })),
      });
    }
    const copied = await applyProviderCopy(sourceId, target, user, parsed.data.selection);
    if (!copied)
      throw new DashboardServiceError(
        "provider_copy_stale",
        409,
        localizer(dashboardLocale(), "general.dashboard.provider_copy_stale"),
      );
    return context.json({ copied: true });
  }

  app.post(`${transferPath}/copy/preview`, (context) => copy(context, true));
  app.post(`${transferPath}/copy`, (context) => copy(context, false));
}
