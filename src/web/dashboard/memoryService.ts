import { checkDashboardWork } from "./cluster";
import { dashboardLocale } from "./locale";
import { log } from "@/utils/misc/logger";
import { PrivacyLevel } from "@/types/db/schema";
import { getMemoryLimits, validateMemoryContent } from "@/utils/misc/memoryLimits";
import { serverMemoriesOperations } from "@/utils/discord/interactions/memoriesRoutes";
import { localizer } from "@/utils/text/localizer";
import { z } from "zod";
import type { TomoriDashboardCore } from "./core";
import { DashboardServiceError } from "./errors";
import type { DashboardActor, DashboardGuildSnapshot, MemoryMutationInput } from "./types";
import { serializePersonalMemory, serializeServerMemory } from "./types";

const memoryMutationSchema = z
  .object({
    lineageId: z.number().int().nonnegative(),
    content: z.string().trim().min(1),
    tags: z.array(z.string().trim().min(1).max(32)).max(5).default([]),
  })
  .strict();

const serverMemoryMutationSchema = memoryMutationSchema.extend({
  channelDiscIds: z
    .array(z.string().regex(/^\d{17,20}$/))
    .max(500)
    .optional(),
});

function normalizeContent(value: string): string {
  return value.trim().replace(/\r\n/g, "\n");
}

function memoryKey(content: string): string {
  return content.trim().toLocaleLowerCase();
}

function hasDuplicate(contents: string[], content: string): boolean {
  const normalized = memoryKey(content);
  return contents.some((entry) => memoryKey(entry) === normalized);
}

export type DashboardMemoryCore = Pick<
  TomoriDashboardCore,
  | "listPersonalMemories"
  | "addPersonalMemory"
  | "updatePersonalMemory"
  | "removePersonalMemory"
  | "listServerMemories"
  | "listServerMemoryContents"
  | "addServerMemory"
  | "updateServerMemory"
  | "removeServerMemory"
  | "isUserBlacklisted"
>;

export class DashboardMemoryService {
  private readonly personalWrites = new Map<string, Promise<void>>();

  constructor(private readonly core: DashboardMemoryCore) {}

  private async serializePersonalWrite<T>(
    actor: DashboardActor,
    lineageId: number,
    write: () => Promise<T>,
  ): Promise<T> {
    const key = `${actor.user.user_id}/${lineageId}`;
    const previous = this.personalWrites.get(key) ?? Promise.resolve();
    const done = Promise.withResolvers<void>();
    this.personalWrites.set(key, done.promise);
    await previous;
    try {
      return await write();
    } finally {
      done.resolve();
      if (this.personalWrites.get(key) === done.promise) this.personalWrites.delete(key);
    }
  }

  parseMutation(value: unknown, kind: "personal" | "server" = "personal"): MemoryMutationInput {
    const parsed = (kind === "server" ? serverMemoryMutationSchema : memoryMutationSchema).safeParse(value);
    if (!parsed.success) {
      throw new DashboardServiceError(
        "invalid_memory",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_the_memory_or_its_tags_are_invalid"),
      );
    }

    const content = normalizeContent(parsed.data.content);
    const validation = validateMemoryContent(content);
    if (!validation.isValid) {
      throw new DashboardServiceError(
        "invalid_memory",
        422,
        validation.error || localizer(dashboardLocale(), "general.dashboard.message_the_memory_is_invalid"),
      );
    }

    return { ...parsed.data, content };
  }

  assertLineage(snapshot: DashboardGuildSnapshot, lineageId: number, allowGlobal: boolean): void {
    if (allowGlobal && lineageId === 0) return;
    if (!snapshot.personas.some((persona) => persona.lineageId === lineageId && lineageId !== 0)) {
      throw new DashboardServiceError(
        "lineage_forbidden",
        403,
        localizer(dashboardLocale(), "general.dashboard.message_that_persona_is_not_available_in_this"),
      );
    }
  }

  async listPersonal(actor: DashboardActor, snapshot: DashboardGuildSnapshot, lineageId: number) {
    this.assertLineage(snapshot, lineageId, true);
    const rows = await this.core.listPersonalMemories(actor.user.user_id, lineageId);
    return {
      scope: lineageId === 0 ? "global" : "persona",
      lineageId,
      limits: getMemoryLimits(),
      memories: rows.map(serializePersonalMemory),
    };
  }

  async assertCanAdd(
    actor: DashboardActor,
    snapshot: DashboardGuildSnapshot,
    lineageId: number,
    kind: "personal" | "server",
  ): Promise<void> {
    this.assertLineage(snapshot, lineageId, kind === "personal");
    if (kind === "server") {
      await this.assertCanTeachServerMemory(actor, snapshot);
    } else if (actor.user.privacy_level === PrivacyLevel.FULL) {
      throw new DashboardServiceError(
        "privacy_opt_out",
        403,
        localizer(dashboardLocale(), "general.dashboard.message_personal_memory_creation_is_disabled_by_your"),
      );
    }
  }

  async importPersonal(actor: DashboardActor, snapshot: DashboardGuildSnapshot, lineageId: number, entries: unknown[]) {
    await this.assertCanAdd(actor, snapshot, lineageId, "personal");
    return this.serializePersonalWrite(actor, lineageId, async () => {
      let existing: Set<string> | undefined;
      let inserted = 0;
      let skipped = 0;
      let invalid = 0;
      let failed = 0;
      const issues: Array<{ index: number; code: string }> = [];
      for (const [index, entry] of entries.entries()) {
        try {
          const input = this.parseMutation(
            typeof entry === "object" && entry !== null && !Array.isArray(entry) ? { ...entry, lineageId } : null,
          );
          existing ??= await this.personalContents(actor, lineageId);
          await this.insertPersonal(actor, input, existing);
          inserted++;
        } catch (error) {
          if (error instanceof DashboardServiceError && error.code === "duplicate_memory") {
            skipped++;
            issues.push({ index, code: "duplicate_memory" });
          } else if (error instanceof DashboardServiceError && error.code === "invalid_memory") {
            invalid++;
            issues.push({ index, code: "invalid_memory" });
          } else {
            failed++;
            const code = error instanceof DashboardServiceError ? error.code : "import_failed";
            issues.push({ index, code });
            if (error instanceof DashboardServiceError && error.status < 500) {
              log.metric("dashboard_memory_import_refused", { code });
              log.warn("Dashboard memory import entry refused", { code, index });
            } else {
              await log.error("Dashboard memory import entry failed", error, undefined, { persist: false });
            }
          }
        }
      }
      return { inserted, skipped, invalid, failed, issues };
    });
  }

  private async personalContents(actor: DashboardActor, lineageId: number) {
    const rows = await this.core.listPersonalMemories(actor.user.user_id, lineageId);
    return new Set(rows.map((row) => memoryKey(row.content)));
  }

  async addPersonal(actor: DashboardActor, snapshot: DashboardGuildSnapshot, input: MemoryMutationInput) {
    await this.assertCanAdd(actor, snapshot, input.lineageId, "personal");
    return this.serializePersonalWrite(actor, input.lineageId, async () =>
      this.insertPersonal(actor, input, await this.personalContents(actor, input.lineageId)),
    );
  }

  private async insertPersonal(actor: DashboardActor, input: MemoryMutationInput, existing: Set<string>) {
    const key = memoryKey(input.content);
    if (existing.has(key)) {
      throw new DashboardServiceError(
        "duplicate_memory",
        409,
        localizer(dashboardLocale(), "general.dashboard.message_that_personal_memory_already_exists_in_this"),
      );
    }
    checkDashboardWork();
    const created = await this.core.addPersonalMemory(
      actor.user.user_id,
      input.lineageId,
      input.content,
      input.tags,
      actor.discordId,
    );
    if (!created) {
      throw new DashboardServiceError(
        "memory_limit_or_write_failed",
        409,
        localizer(dashboardLocale(), "general.dashboard.message_the_memory_could_not_be_saved"),
      );
    }
    existing.add(key);
    return serializePersonalMemory(created);
  }

  async updatePersonal(
    actor: DashboardActor,
    snapshot: DashboardGuildSnapshot,
    memoryId: number,
    input: MemoryMutationInput,
  ) {
    this.assertLineage(snapshot, input.lineageId, true);
    return this.serializePersonalWrite(actor, input.lineageId, async () => {
      const existing = await this.core.listPersonalMemories(actor.user.user_id, input.lineageId);
      const target = existing.find((row) => row.personal_memory_id === memoryId);
      if (!target)
        throw new DashboardServiceError(
          "memory_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_personal_memory_not_found"),
        );

      if (
        existing.some(
          (row) => row.personal_memory_id !== memoryId && memoryKey(row.content) === memoryKey(input.content),
        )
      ) {
        throw new DashboardServiceError(
          "duplicate_memory",
          409,
          localizer(dashboardLocale(), "general.dashboard.message_that_personal_memory_already_exists_in_this"),
        );
      }

      checkDashboardWork();
      const updated = await this.core.updatePersonalMemory(
        memoryId,
        actor.user.user_id,
        input.lineageId,
        input.content,
        input.tags,
        actor.discordId,
      );
      if (!updated)
        throw new DashboardServiceError(
          "memory_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_personal_memory_not_found"),
        );
      return serializePersonalMemory(updated);
    });
  }

  async removePersonal(
    actor: DashboardActor,
    snapshot: DashboardGuildSnapshot,
    memoryId: number,
    lineageId: number,
  ): Promise<void> {
    this.assertLineage(snapshot, lineageId, true);
    await this.serializePersonalWrite(actor, lineageId, async () => {
      checkDashboardWork();
      const removed = await this.core.removePersonalMemory(memoryId, actor.user.user_id, lineageId, actor.discordId);
      if (!removed)
        throw new DashboardServiceError(
          "memory_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_personal_memory_not_found"),
        );
    });
  }

  async listServer(
    actor: DashboardActor,
    snapshot: DashboardGuildSnapshot,
    lineageId: number,
    selectableChannels: ReadonlySet<string>,
  ) {
    this.assertLineage(snapshot, lineageId, false);
    const rows = await this.core.listServerMemories(
      snapshot.serverId,
      lineageId,
      actor.canManage ? undefined : actor.user.user_id,
    );
    return {
      lineageId,
      mode: actor.canManage ? "all" : "owned",
      teachingEnabled: snapshot.config.server_memteaching_enabled !== false,
      limits: getMemoryLimits(),
      channelMemoryEnabled: snapshot.config.channel_memory_enabled === true,
      memories: rows.map((row) => serializeServerMemory(row, actor.user.user_id, actor.canManage, selectableChannels)),
    };
  }

  async addServer(
    actor: DashboardActor,
    snapshot: DashboardGuildSnapshot,
    input: MemoryMutationInput,
    selectableChannels: ReadonlySet<string>,
  ) {
    await this.assertCanAdd(actor, snapshot, input.lineageId, "server");
    if (input.tags.length)
      throw new DashboardServiceError(
        "invalid_memory",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_server_memory_tags_are_not_supported"),
      );
    const channelDiscIds = this.validateChannelScope(input.channelDiscIds ?? [], selectableChannels);

    const existingContents = await this.core.listServerMemoryContents(snapshot.serverId, input.lineageId);
    if (hasDuplicate(existingContents, input.content)) {
      throw new DashboardServiceError(
        "duplicate_memory",
        409,
        localizer(dashboardLocale(), "general.dashboard.message_that_server_memory_already_exists_for_this"),
      );
    }

    const persona = snapshot.personas.find((entry) => entry.lineageId === input.lineageId);
    if (!persona)
      throw new DashboardServiceError(
        "persona_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.message_persona_not_found"),
      );

    checkDashboardWork();
    const created = await this.core.addServerMemory(
      snapshot,
      persona.personaId,
      input.lineageId,
      actor.user.user_id,
      input.content,
      channelDiscIds,
    );
    if (!created) {
      throw new DashboardServiceError(
        "memory_limit_or_write_failed",
        409,
        localizer(dashboardLocale(), "general.dashboard.message_the_memory_could_not_be_saved"),
      );
    }
    return serializeServerMemory(created, actor.user.user_id, actor.canManage, selectableChannels);
  }

  async updateServer(
    actor: DashboardActor,
    snapshot: DashboardGuildSnapshot,
    memoryId: number,
    input: MemoryMutationInput,
    selectableChannels: ReadonlySet<string>,
  ) {
    this.assertLineage(snapshot, input.lineageId, false);
    await this.assertCanTeachServerMemory(actor, snapshot);
    if (input.tags.length)
      throw new DashboardServiceError(
        "invalid_memory",
        422,
        localizer(dashboardLocale(), "general.dashboard.message_server_memory_tags_are_not_supported"),
      );

    const visibleRows = await this.core.listServerMemories(
      snapshot.serverId,
      input.lineageId,
      actor.canManage ? undefined : actor.user.user_id,
    );
    const target = visibleRows.find((row) => row.server_memory_id === memoryId);
    if (!target) {
      throw new DashboardServiceError(
        "memory_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.message_server_memory_not_found"),
      );
    }

    const contentKey = input.content.trim().toLocaleLowerCase();
    if (
      target.content.trim().toLocaleLowerCase() !== contentKey &&
      (await this.core.listServerMemoryContents(snapshot.serverId, input.lineageId)).some(
        (content) => content.trim().toLocaleLowerCase() === contentKey,
      )
    ) {
      throw new DashboardServiceError(
        "duplicate_memory",
        409,
        localizer(dashboardLocale(), "general.dashboard.message_that_server_memory_already_exists_for_this"),
      );
    }

    if (input.channelDiscIds !== undefined) {
      const channelDiscIds = this.validateChannelScope(input.channelDiscIds, selectableChannels);
      if ((target.channel_disc_ids ?? []).some((id) => !selectableChannels.has(id))) {
        throw new DashboardServiceError(
          "server_memory_scope_unavailable",
          409,
          localizer(dashboardLocale(), "general.dashboard.server_memory_scope_unavailable"),
        );
      }
      const result = await serverMemoriesOperations.edit({
        serverId: snapshot.serverId,
        personaLineageId: input.lineageId,
        taughtByUserId: actor.user.user_id,
        memoryId,
        workspaceId: snapshot.serverDiscordId,
        canManage: actor.canManage,
        isBlacklisted: false,
        memteachingEnabled: snapshot.config.server_memteaching_enabled !== false,
        content: input.content,
        channelDiscIds,
      });
      if (result.status === "success" || result.status === "unchanged") {
        return serializeServerMemory(result.row, actor.user.user_id, actor.canManage, selectableChannels);
      }
      if (result.status === "not-found")
        throw new DashboardServiceError(
          "memory_not_found",
          404,
          localizer(dashboardLocale(), "general.dashboard.message_server_memory_not_found"),
        );
      throw new DashboardServiceError(
        "server_memory_scope_save_failed",
        500,
        localizer(dashboardLocale(), "general.dashboard.server_memory_scope_save_failed"),
      );
    }

    checkDashboardWork();
    const updated = await this.core.updateServerMemory(
      snapshot,
      memoryId,
      input.lineageId,
      input.content,
      actor.canManage ? undefined : actor.user.user_id,
    );
    if (!updated)
      throw new DashboardServiceError(
        "memory_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.message_server_memory_not_found"),
      );
    return serializeServerMemory(
      { ...updated, channel_scope_pending: target.channel_scope_pending },
      actor.user.user_id,
      actor.canManage,
      selectableChannels,
    );
  }

  async removeServer(
    actor: DashboardActor,
    snapshot: DashboardGuildSnapshot,
    memoryId: number,
    lineageId: number,
  ): Promise<void> {
    this.assertLineage(snapshot, lineageId, false);
    await this.assertCanTeachServerMemory(actor, snapshot);
    checkDashboardWork();
    const removed = await this.core.removeServerMemory(
      snapshot,
      memoryId,
      lineageId,
      actor.canManage ? undefined : actor.user.user_id,
    );
    if (!removed)
      throw new DashboardServiceError(
        "memory_not_found",
        404,
        localizer(dashboardLocale(), "general.dashboard.message_server_memory_not_found"),
      );
  }

  private validateChannelScope(channelDiscIds: string[], selectableChannels: ReadonlySet<string>): string[] {
    if (channelDiscIds.some((id) => !selectableChannels.has(id)))
      throw new DashboardServiceError(
        "server_memory_channel_forbidden",
        422,
        localizer(dashboardLocale(), "general.dashboard.server_memory_channel_forbidden"),
      );
    return [...new Set(channelDiscIds)];
  }

  private async assertCanTeachServerMemory(actor: DashboardActor, snapshot: DashboardGuildSnapshot): Promise<void> {
    if (actor.canManage) return;
    if (snapshot.config.server_memteaching_enabled === false) {
      throw new DashboardServiceError(
        "server_teaching_disabled",
        403,
        localizer(dashboardLocale(), "general.dashboard.message_server_memory_teaching_is_disabled_for_members"),
      );
    }
    if (await this.core.isUserBlacklisted(snapshot.serverDiscordId, actor.discordId)) {
      throw new DashboardServiceError(
        "user_blacklisted",
        403,
        localizer(dashboardLocale(), "general.dashboard.message_you_cannot_teach_server_memories_in_this"),
      );
    }
  }
}
