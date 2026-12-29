import { dashboardLocale } from "../locale";
import type { Client } from "discord.js";
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Hono } from "hono";
import JSZip from "jszip";
import { localizer } from "@/utils/text/localizer";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { DashboardSpriteService, SPRITE_UPLOAD_MAX_BYTES } from "../spriteService";
import { BASE_PATH, type DashboardEnv, jsonError, parsePositiveInt, requireGuildContext } from "../http";

export function registerSpritesRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const sprites = new DashboardSpriteService();
  const spriteRoot = `${BASE_PATH}/api/guilds/:guildId/personas/:personaId/sprites`;
  const spriteGuard: MiddlewareHandler<DashboardEnv> = async (context, next) => {
    const result = await requireGuildContext(context, client, core, true);
    if (result instanceof Response) return result;
    const personaId = parsePositiveInt(context.req.param("personaId"));
    if (!personaId) return context.notFound();
    sprites.persona(result.snapshot, personaId);
    context.set("spriteContext", { snapshot: result.snapshot, personaId, actorDiscordId: result.actor.discordId });
    context.header("Cache-Control", "private, no-store");
    await next();
  };
  app.use(`${spriteRoot}/*`, spriteGuard);
  const spriteBodyLimit = bodyLimit({
    maxSize: SPRITE_UPLOAD_MAX_BYTES + 64 * 1024,
    onError: (context) =>
      jsonError(
        context,
        new DashboardServiceError(
          "sprite_size",
          413,
          localizer(dashboardLocale(), "general.dashboard.sprite_errors.size"),
        ),
      ),
  });
  app.use(`${spriteRoot}/*`, spriteBodyLimit);
  app.get(spriteRoot, async (context) => {
    const { snapshot, personaId } = context.get("spriteContext");
    return context.json(await sprites.list(snapshot, personaId));
  });
  app.on(["POST", "PUT"], spriteRoot, async (context) => {
    const { snapshot, personaId } = context.get("spriteContext");
    const key = context.req.method === "PUT" ? context.req.query("key") : null;
    if (key === undefined || key === "") return context.notFound();
    return context.json(await sprites.save(snapshot, personaId, key, await context.req.parseBody({ all: true })));
  });
  app.delete(spriteRoot, async (context) => {
    const { snapshot, personaId } = context.get("spriteContext");
    const key = context.req.query("key");
    if (!key) return context.notFound();
    return context.json(await sprites.remove(snapshot, personaId, key));
  });
  app.post(`${spriteRoot}/import`, async (context) => {
    const { snapshot, personaId, actorDiscordId } = context.get("spriteContext");
    const body = await context.req.parseBody({ all: true });
    return context.json(await sprites.import(snapshot, personaId, actorDiscordId, body.file));
  });
  app.get(`${spriteRoot}/export`, async (context) => {
    const { snapshot, personaId } = context.get("spriteContext");
    const result = await sprites.export(snapshot, personaId);
    const [download] = result.files;
    let filename = download.filename;
    let buffer = download.buffer;
    if (result.files.length > 1) {
      const archive = new JSZip();
      for (const file of result.files) {
        archive.file(file.filename, file.buffer, { compression: "STORE" });
      }
      filename = "sprites-export.zip";
      buffer = await archive.generateAsync({ type: "nodebuffer", compression: "STORE" });
    }
    context.header("Content-Type", "application/zip");
    context.header("Content-Disposition", `attachment; filename="${filename}"`);
    context.header("X-Sprite-Skipped", String(result.skippedCount));
    return context.body(new Uint8Array(buffer));
  });
  app.get(`${spriteRoot}/image`, async (context) => {
    const { snapshot, personaId } = context.get("spriteContext");
    const key = context.req.query("key");
    if (!key) return context.notFound();
    context.header("Content-Type", "image/png");
    return context.body(new Uint8Array(await sprites.image(snapshot, personaId, key)));
  });
}
