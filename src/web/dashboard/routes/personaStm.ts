import { createHash } from "node:crypto";
import { ChannelType, type Client } from "discord.js";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { MAX_SUMMARY_LENGTH } from "@/utils/cache/shortTermMemoryCache";
import { shortTermMemoryRepository, type PersonaStmScope } from "@/utils/db/repositories/ShortTermMemoryRepository";
import { isSummaryMode, stmFields } from "@/utils/discord/ui/personaStm";
import { localizer } from "@/utils/text/localizer";
import { checkDashboardWork } from "../cluster";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import {
  BASE_PATH,
  canViewDashboardChannel,
  isDashboardTextChannel,
  parsePositiveInt,
  requirePersonaManager,
  type DashboardEnv,
} from "../http";
import { dashboardLocale } from "../locale";

const patchSchema = z.strictObject({
  revision: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  fields: z.record(
    z.string().regex(/^field_[0-4]$/),
    z
      .string()
      .max(MAX_SUMMARY_LENGTH)
      .trim()
      .refine((value) => !value.includes("\0") && value.isWellFormed()),
  ),
});

function invalid() {
  return new DashboardServiceError(
    "persona_stm_invalid",
    422,
    localizer(dashboardLocale(), "general.dashboard.persona_stm_invalid", { limit: MAX_SUMMARY_LENGTH }),
  );
}

function stale() {
  return new DashboardServiceError(
    "persona_stm_stale",
    409,
    localizer(dashboardLocale(), "general.dashboard.persona_stm_stale"),
  );
}

async function resolveTarget(
  context: Context<DashboardEnv>,
  client: Client,
  core: TomoriDashboardCore,
): Promise<PersonaStmScope | Response> {
  const result = await requirePersonaManager(context, client, core, true);
  if (result instanceof Response) return result;
  const { snapshot, guild, actor, member, discordGuild } = result;
  const personaId = parsePositiveInt(context.req.param("personaId"));
  const persona = snapshot.rawPersonas.find(
    (entry) => entry.persona_id === personaId && entry.server_id === snapshot.serverId,
  );
  if (!personaId || !persona?.persona_lineage_id || snapshot.serverDiscordId !== guild.id)
    throw new DashboardServiceError(
      "persona_not_found",
      404,
      localizer(dashboardLocale(), "general.dashboard.naming_persona_missing"),
    );

  const requested = context.req.param("channelId");
  const base = { serverId: snapshot.serverId, personaId, personaLineageId: persona.persona_lineage_id };
  if (guild.isDirectMessage) {
    if (requested !== "@me" || guild.id !== actor.discordId) throw invalid();
    const cached = client.users.cache.get(actor.discordId)?.dmChannel;
    const channelId =
      cached?.type === ChannelType.DM && cached.recipientId === actor.discordId
        ? cached.id
        : await shortTermMemoryRepository.findDirectMessageChannel(actor.discordId, personaId);
    if (!channelId || !/^\d{16,20}$/.test(channelId))
      throw new DashboardServiceError(
        "persona_stm_dm_unavailable",
        404,
        localizer(dashboardLocale(), "general.dashboard.persona_stm_dm_unavailable"),
      );
    return { ...base, kind: "user", ownerId: actor.discordId, channelId };
  }
  const channel = requested && discordGuild?.channels.cache.get(requested);
  if (!channel || !member || !isDashboardTextChannel(channel) || !canViewDashboardChannel(channel, member))
    throw new DashboardServiceError(
      "persona_stm_channel_unavailable",
      404,
      localizer(dashboardLocale(), "general.dashboard.interface_spotlight_channel_unavailable"),
    );
  return { ...base, kind: "server", ownerId: guild.id, channelId: channel.id };
}

type Snapshot = Awaited<ReturnType<typeof shortTermMemoryRepository.loadPersonaStmForEdit>>;

function editor(scope: PersonaStmScope, snapshot: Snapshot) {
  const { definitions, summary, categories } = snapshot;
  const fields = stmFields({ stmCategories: definitions, stmEntry: { summary: summary ?? undefined, categories } });
  return {
    revision: createHash("sha256")
      .update(JSON.stringify([scope, snapshot]))
      .digest("base64url"),
    mode: isSummaryMode(definitions) ? "summary" : "categories",
    maxLength: MAX_SUMMARY_LENGTH,
    fields: fields.map(({ label, value }, i) => ({
      key: `field_${i}`,
      label,
      value,
      description: definitions[i].stm_category_id ? definitions[i].description : "",
    })),
  };
}

export function registerPersonaStmRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const path = `${BASE_PATH}/api/guilds/:guildId/personas/:personaId/stm/:channelId`;
  app.get(path, async (context) => {
    context.header("Cache-Control", "private, no-store");
    const scope = await resolveTarget(context, client, core);
    if (scope instanceof Response) return scope;
    return context.json(editor(scope, await shortTermMemoryRepository.loadPersonaStmForEdit(scope)));
  });

  app.patch(path, async (context) => {
    const scope = await resolveTarget(context, client, core);
    if (scope instanceof Response) return scope;
    const parsed = patchSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw invalid();
    const snapshot = await shortTermMemoryRepository.loadPersonaStmForEdit(scope);
    const view = editor(scope, snapshot);
    if (view.revision !== parsed.data.revision) throw stale();
    const fields = parsed.data.fields;
    if (view.fields.length !== Object.keys(fields).length || view.fields.some(({ key }) => !Object.hasOwn(fields, key)))
      throw invalid();
    const categories = new Map(Object.entries(snapshot.categories));
    if (view.mode === "categories") {
      const current = stmFields({ stmCategories: snapshot.definitions });
      for (const [i, { slug }] of current.entries()) {
        const value = fields[view.fields[i].key];
        if (value) categories.set(slug, value);
        else categories.delete(slug);
      }
    }
    const content =
      view.mode === "summary" ? { summary: fields.field_0 } : { categories: Object.fromEntries(categories) };
    checkDashboardWork();
    if (!(await shortTermMemoryRepository.editPersonaStm(scope, snapshot, content))) throw stale();
    return context.json({ saved: true });
  });
}
