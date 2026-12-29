import type { Client } from "discord.js";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
  SERVER_SKILL_LENGTHS,
  SERVER_SKILL_LIMIT,
  serverSkillInputSchema,
  type ServerSkill,
} from "@/types/serverSkill";
import { skillRepository } from "@/utils/db/repositories/SkillRepository";
import { skillFingerprint } from "@/utils/discord/skillsPanelCatalog";
import { log } from "@/utils/misc/logger";
import { localizer } from "@/utils/text/localizer";
import { checkDashboardWork } from "../cluster";
import { dashboardLocale } from "../locale";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { BASE_PATH, type DashboardEnv, jsonError, parsePositiveInt, requireGuildContext } from "../http";

const revisionSchema = z.string().regex(/^[A-Za-z0-9_-]{12}$/u);
const skillUpdateSchema = z.strictObject({
  ...serverSkillInputSchema.shape,
  expectedRevision: revisionSchema,
});
const skillDeleteSchema = z.strictObject({ expectedRevision: revisionSchema });
const MAX_SKILL_REQUEST_BYTES = 16 * 1024;

function skillError(context: Context, code: string, status: 403 | 404 | 409 | 413 | 422 | 503, key: string) {
  return jsonError(
    context,
    new DashboardServiceError(code, status, localizer(dashboardLocale(), key, { limit: SERVER_SKILL_LIMIT })),
  );
}

function invalidSkillRequest(context: Context, status: 413 | 422 = 422) {
  return skillError(context, "skill_invalid_input", status, "general.dashboard.skill_invalid_input");
}

function unavailable(context: Context, error: unknown) {
  if (error instanceof DashboardServiceError) throw error;
  log.error(
    "Dashboard skill operation failed",
    undefined,
    { metadata: { method: context.req.method, error: error instanceof Error ? error.name : "unknown" } },
    { persist: false },
  );
  return skillError(context, "skills_unavailable", 503, "commands.skills.manage.unavailable");
}

function stale(context: Context) {
  return skillError(context, "skill_stale", 409, "commands.skills.manage.stale");
}

function duplicate(context: Context) {
  return skillError(context, "skill_duplicate", 409, "commands.skills.duplicate_description");
}

function limited(context: Context) {
  return skillError(context, "skill_limit", 409, "commands.skills.limit_description");
}

async function requireSkillsContext(context: Context<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  context.header("Cache-Control", "private, no-store");
  const result = await requireGuildContext(context, client, core, true);
  if (result instanceof Response) return result;
  if (result.guild.isDirectMessage)
    return skillError(context, "skill_server_only", 403, "commands.skills.server_only_description");
  return result;
}

function summarizeSkill(serverId: number, actorId: string, skill: ServerSkill) {
  return {
    skill_id: skill.skill_id,
    name: skill.name,
    purpose: skill.purpose,
    revision: skillFingerprint(serverId, actorId, skill),
  };
}

export function registerSkillRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const skillRoot = `${BASE_PATH}/api/guilds/:guildId/skills`;
  const limitBody = bodyLimit({
    maxSize: MAX_SKILL_REQUEST_BYTES,
    onError: (context) => invalidSkillRequest(context, 413),
  });

  app.get(skillRoot, async (context) => {
    const result = await requireSkillsContext(context, client, core);
    if (result instanceof Response) return result;
    try {
      const skills = await skillRepository.list(result.snapshot.serverId);
      return context.json({
        skills: skills.map((skill) => summarizeSkill(result.snapshot.serverId, result.actor.discordId, skill)),
        limit: SERVER_SKILL_LIMIT,
        lengths: SERVER_SKILL_LENGTHS,
      });
    } catch (error) {
      return unavailable(context, error);
    }
  });

  app.get(`${skillRoot}/:skillId`, async (context) => {
    const result = await requireSkillsContext(context, client, core);
    if (result instanceof Response) return result;
    const skillId = parsePositiveInt(context.req.param("skillId"));
    if (!skillId) return invalidSkillRequest(context);
    try {
      const skill = (await skillRepository.list(result.snapshot.serverId)).find((entry) => entry.skill_id === skillId);
      if (!skill) return stale(context);
      return context.json({
        skill: {
          ...skill,
          revision: skillFingerprint(result.snapshot.serverId, result.actor.discordId, skill),
        },
      });
    } catch (error) {
      return unavailable(context, error);
    }
  });

  app.post(skillRoot, limitBody, async (context) => {
    const result = await requireSkillsContext(context, client, core);
    if (result instanceof Response) return result;
    const parsed = serverSkillInputSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) return invalidSkillRequest(context);
    try {
      checkDashboardWork();
      const outcome = await skillRepository.add(result.snapshot.serverId, parsed.data);
      if (outcome === "duplicate") return duplicate(context);
      if (outcome === "limit") return limited(context);
      return context.json({ saved: true }, 201);
    } catch (error) {
      return unavailable(context, error);
    }
  });

  app.patch(`${skillRoot}/:skillId`, limitBody, async (context) => {
    const result = await requireSkillsContext(context, client, core);
    if (result instanceof Response) return result;
    const skillId = parsePositiveInt(context.req.param("skillId"));
    if (!skillId) return invalidSkillRequest(context);
    const parsed = skillUpdateSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) return invalidSkillRequest(context);
    try {
      const skills = await skillRepository.list(result.snapshot.serverId);
      const original = skills.find((skill) => skill.skill_id === skillId);
      if (
        !original ||
        parsed.data.expectedRevision !== skillFingerprint(result.snapshot.serverId, result.actor.discordId, original)
      )
        return stale(context);
      const { expectedRevision: _expectedRevision, ...input } = parsed.data;
      checkDashboardWork();
      const outcome = await skillRepository.edit(result.snapshot.serverId, original, input);
      if (outcome === "stale") return stale(context);
      if (outcome === "duplicate") return duplicate(context);
      return context.json({ saved: true });
    } catch (error) {
      return unavailable(context, error);
    }
  });

  app.delete(`${skillRoot}/:skillId`, limitBody, async (context) => {
    const result = await requireSkillsContext(context, client, core);
    if (result instanceof Response) return result;
    const skillId = parsePositiveInt(context.req.param("skillId"));
    if (!skillId) return invalidSkillRequest(context);
    const parsed = skillDeleteSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) return invalidSkillRequest(context);
    try {
      const original = (await skillRepository.list(result.snapshot.serverId)).find(
        (skill) => skill.skill_id === skillId,
      );
      if (
        !original ||
        parsed.data.expectedRevision !== skillFingerprint(result.snapshot.serverId, result.actor.discordId, original)
      )
        return stale(context);
      checkDashboardWork();
      const outcome = await skillRepository.remove(result.snapshot.serverId, [original]);
      if (outcome === "stale") return stale(context);
      return context.json({ deleted: true });
    } catch (error) {
      return unavailable(context, error);
    }
  });
}
