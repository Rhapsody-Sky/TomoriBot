import { dashboardLocale } from "../locale";
import { ChannelType, type Client } from "discord.js";
import type { Context } from "hono";
import type { Hono } from "hono";
import { z } from "zod";
import { log } from "@/utils/misc/logger";
import { localizer } from "@/utils/text/localizer";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { DashboardMemoryService } from "../memoryService";
import {
  BASE_PATH,
  type DashboardEnv,
  jsonError,
  parsePositiveInt,
  parseNonNegativeInt,
  serializeChannels,
  requireGuildContext,
} from "../http";

const memoryImportSchema = z
  .object({
    kind: z.enum(["personal", "server"]),
    lineageId: z.number().int().nonnegative(),
    memories: z.array(z.unknown()).max(500),
  })
  .strict();

export function registerMemoryRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const memories = new DashboardMemoryService(core);
  const requireServerMemoryContext = async (context: Context<DashboardEnv>) => {
    context.header("Cache-Control", "private, no-store");
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    if (result.guild.isDirectMessage) return { ...result, channels: [], selectableChannels: new Set<string>() };
    const { discordGuild: guild, member } = result;
    if (!guild || !member)
      throw new DashboardServiceError(
        "guild_forbidden",
        403,
        localizer(dashboardLocale(), "general.dashboard.server_memory_server_unavailable"),
      );
    const allowed = new Set(
      context.req.method === "DELETE" ? [] : await core.loadAllowedChannelIds(result.snapshot.serverId),
    );
    const channels =
      context.req.method === "DELETE"
        ? []
        : serializeChannels(guild.channels.cache.values(), member).filter(
            ({ id, type }) =>
              (type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement) &&
              (!allowed.size || allowed.has(id)),
          );
    return {
      ...result,
      channels,
      selectableChannels: new Set(channels.map(({ id }) => id)),
    };
  };

  app.get(`${BASE_PATH}/api/guilds/:guildId/memories/personal`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const lineageId = parseNonNegativeInt(context.req.query("lineageId"));
    if (lineageId === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_lineage",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory_scope"),
        ),
      );
    }
    try {
      return context.json(await memories.listPersonal(result.actor, result.snapshot, lineageId));
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_memories_failed"),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/memories/personal`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    try {
      const input = memories.parseMutation(await context.req.json().catch(() => null));
      return context.json({ memory: await memories.addPersonal(result.actor, result.snapshot, input) }, 201);
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_memory_save_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/memories/personal/:memoryId`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const memoryId = parsePositiveInt(context.req.param("memoryId"));
    if (!memoryId)
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_memory_id",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory"),
        ),
      );
    try {
      const input = memories.parseMutation(await context.req.json().catch(() => null));
      return context.json({ memory: await memories.updatePersonal(result.actor, result.snapshot, memoryId, input) });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_memory_update_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/memories/personal/:memoryId`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const memoryId = parsePositiveInt(context.req.param("memoryId"));
    const lineageId = parseNonNegativeInt(context.req.query("lineageId"));
    if (!memoryId || lineageId === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_memory_id",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory"),
        ),
      );
    }
    try {
      await memories.removePersonal(result.actor, result.snapshot, memoryId, lineageId);
      return context.json({ deleted: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_personal_memory_delete_failed"),
      );
    }
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/memories/server`, async (context) => {
    const result = await requireServerMemoryContext(context);
    if (result instanceof Response) return result;
    const lineageId = parseNonNegativeInt(context.req.query("lineageId"));
    if (lineageId === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_lineage",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory_scope"),
        ),
      );
    }
    try {
      return context.json({
        ...(await memories.listServer(result.actor, result.snapshot, lineageId, result.selectableChannels)),
        channels: result.channels,
      });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_memories_failed"),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/memories/server`, async (context) => {
    const result = await requireServerMemoryContext(context);
    if (result instanceof Response) return result;
    try {
      const input = memories.parseMutation(await context.req.json().catch(() => null), "server");
      return context.json(
        { memory: await memories.addServer(result.actor, result.snapshot, input, result.selectableChannels) },
        201,
      );
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_memory_save_failed"),
      );
    }
  });

  app.patch(`${BASE_PATH}/api/guilds/:guildId/memories/server/:memoryId`, async (context) => {
    const result = await requireServerMemoryContext(context);
    if (result instanceof Response) return result;
    const memoryId = parsePositiveInt(context.req.param("memoryId"));
    if (!memoryId)
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_memory_id",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory"),
        ),
      );
    try {
      const input = memories.parseMutation(await context.req.json().catch(() => null), "server");
      return context.json({
        memory: await memories.updateServer(result.actor, result.snapshot, memoryId, input, result.selectableChannels),
      });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_memory_update_failed"),
      );
    }
  });

  app.delete(`${BASE_PATH}/api/guilds/:guildId/memories/server/:memoryId`, async (context) => {
    const result = await requireServerMemoryContext(context);
    if (result instanceof Response) return result;
    const memoryId = parsePositiveInt(context.req.param("memoryId"));
    const lineageId = parseNonNegativeInt(context.req.query("lineageId"));
    if (!memoryId || lineageId === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_memory_id",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory"),
        ),
      );
    }
    try {
      await memories.removeServer(result.actor, result.snapshot, memoryId, lineageId);
      return context.json({ deleted: true });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_server_memory_delete_failed"),
      );
    }
  });

  app.get(`${BASE_PATH}/api/guilds/:guildId/memories/export`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const lineageId = parseNonNegativeInt(context.req.query("lineageId"));
    const kind = context.req.query("kind") === "server" ? "server" : "personal";
    if (lineageId === null) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_lineage",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory_scope"),
        ),
      );
    }
    if (kind === "server") {
      return jsonError(
        context,
        new DashboardServiceError(
          "server_memory_transfer_unavailable",
          409,
          localizer(dashboardLocale(), "general.dashboard.message_server_memory_transfer_is_unavailable_in_the"),
        ),
      );
    }
    try {
      const payload = await memories.listPersonal(result.actor, result.snapshot, lineageId);
      return context.json({
        format: "tomoribot-dashboard-memory-v2",
        exportedAt: new Date().toISOString(),
        guildId: result.guild.id,
        kind,
        lineageId,
        memories: payload.memories.map((memory) => ({ content: memory.content, tags: memory.tags })),
      });
    } catch (error) {
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_memory_export_failed"),
      );
    }
  });

  app.post(`${BASE_PATH}/api/guilds/:guildId/memories/import`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const parsed = memoryImportSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return jsonError(
        context,
        new DashboardServiceError(
          "invalid_import",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_memory_import_file"),
        ),
      );
    }
    try {
      if (parsed.data.kind === "personal") {
        return context.json(
          await memories.importPersonal(result.actor, result.snapshot, parsed.data.lineageId, parsed.data.memories),
        );
      }
      await memories.assertCanAdd(result.actor, result.snapshot, parsed.data.lineageId, "server");
    } catch (error) {
      if (!(error instanceof DashboardServiceError)) {
        await log.error("Dashboard memory import authorization failed", error, undefined, { persist: false });
      }
      return jsonError(
        context,
        error instanceof DashboardServiceError
          ? error
          : localizer(dashboardLocale(), "general.dashboard.message_memory_import_failed"),
      );
    }
    return jsonError(
      context,
      new DashboardServiceError(
        "server_memory_transfer_unavailable",
        409,
        localizer(dashboardLocale(), "general.dashboard.message_server_memory_transfer_is_unavailable_in_the"),
      ),
    );
  });
}
