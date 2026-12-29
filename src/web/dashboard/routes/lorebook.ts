import { dashboardLocale } from "../locale";
import type { Client } from "discord.js";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Hono } from "hono";
import { log } from "@/utils/misc/logger";
import { localizer } from "@/utils/text/localizer";
import type { TomoriDashboardCore } from "../core";
import { DashboardServiceError } from "../errors";
import { DashboardLorebookService } from "../lorebookService";
import { BASE_PATH, type DashboardEnv, jsonError, requireGuildContext } from "../http";

function lorebookError(context: Context, error: unknown) {
  const failure =
    error instanceof DashboardServiceError
      ? error
      : new DashboardServiceError(
          "lorebook_failed",
          500,
          localizer(dashboardLocale(), "general.dashboard.message_lorebook_operation_failed"),
        );
  const key =
    failure.code === "lorebook_too_large"
      ? "general.dashboard.lorebook_error_too_large"
      : failure.code === "lorebook_limit"
        ? "general.dashboard.lorebook_error_limit"
        : failure.code === "lorebook_exists"
          ? "general.dashboard.lorebook_error_exists"
          : failure.code === "lorebook_missing"
            ? "general.dashboard.lorebook_error_missing"
            : failure.code === "lorebook_unavailable"
              ? "general.dashboard.lorebook_error_unavailable"
              : failure.code === "invalid_lorebook_channel"
                ? "general.dashboard.lorebook_error_channel"
                : failure.status === 403
                  ? "general.dashboard.lorebook_error_forbidden"
                  : failure.status === 422
                    ? "general.dashboard.lorebook_error_invalid"
                    : "general.dashboard.lorebook_error_failed";
  return jsonError(context, new DashboardServiceError(failure.code, failure.status, localizer(dashboardLocale(), key)));
}

export function registerLorebookRoutes(app: Hono<DashboardEnv>, client: Client, core: TomoriDashboardCore) {
  const lorebooks = new DashboardLorebookService();
  const lorebookRoot = `${BASE_PATH}/api/guilds/:guildId/lorebooks`;
  app.use(
    `${lorebookRoot}/import`,
    bodyLimit({
      maxSize: 2 * 1024 * 1024,
      onError: (context) =>
        lorebookError(
          context,
          new DashboardServiceError(
            "lorebook_too_large",
            413,
            localizer(dashboardLocale(), "general.dashboard.message_lorebook_import_is_too_large"),
          ),
        ),
    }),
  );

  app.get(lorebookRoot, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const raw = context.req.query("lineageId");
    const book = context.req.query("bookId");
    if (!raw || !/^\d+$/.test(raw) || (book !== undefined && !/^[1-9]\d*$/.test(book)))
      return lorebookError(
        context,
        new DashboardServiceError(
          "invalid_lorebook",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_lorebook_scope"),
        ),
      );
    try {
      return context.json(
        await lorebooks.list(result.snapshot, Number(raw), book === undefined ? undefined : Number(book)),
      );
    } catch (error) {
      if (!(error instanceof DashboardServiceError))
        await log.error("Dashboard lorebook load failed", error, undefined, { persist: false });
      return lorebookError(context, error);
    }
  });

  app.get(`${lorebookRoot}/export`, async (context) => {
    const result = await requireGuildContext(context, client, core);
    if (result instanceof Response) return result;
    const raw = context.req.query("lineageId");
    const book = context.req.query("bookId");
    if (!raw || !/^\d+$/.test(raw) || (book !== undefined && !/^[1-9]\d*$/.test(book)))
      return lorebookError(
        context,
        new DashboardServiceError(
          "invalid_lorebook",
          422,
          localizer(dashboardLocale(), "general.dashboard.message_invalid_lorebook_scope"),
        ),
      );
    try {
      return context.json(
        await lorebooks.export(result.snapshot, Number(raw), book === undefined ? undefined : Number(book)),
      );
    } catch (error) {
      if (!(error instanceof DashboardServiceError))
        await log.error("Dashboard lorebook export failed", error, undefined, { persist: false });
      return lorebookError(context, error);
    }
  });

  app.on(
    ["POST", "PATCH", "DELETE"],
    [
      `${lorebookRoot}/books`,
      `${lorebookRoot}/books/:bookId`,
      `${lorebookRoot}/entries`,
      `${lorebookRoot}/entries/:entryId`,
      `${lorebookRoot}/entries/:entryId/activation`,
      `${lorebookRoot}/entries/:entryId/flags`,
      `${lorebookRoot}/entries/:entryId/content`,
      `${lorebookRoot}/entries/:entryId/keys`,
      `${lorebookRoot}/entries/:entryId/channels`,
      `${lorebookRoot}/import`,
    ],
    async (context) => {
      const result = await requireGuildContext(context, client, core, true);
      if (result instanceof Response) return result;
      const path = context.req.path;
      const method = context.req.method;
      const rawBook = context.req.param("bookId");
      const rawEntry = context.req.param("entryId");
      if ((rawBook && !/^[1-9]\d*$/.test(rawBook)) || (rawEntry && !/^[1-9]\d*$/.test(rawEntry)))
        return lorebookError(
          context,
          new DashboardServiceError(
            "invalid_lorebook",
            422,
            localizer(dashboardLocale(), "general.dashboard.message_invalid_lorebook_request"),
          ),
        );
      const allowed = new Set(client.guilds.cache.get(result.guild.id)?.channels.cache.keys() ?? []);
      try {
        if (path.endsWith("/import") && method === "POST")
          return context.json(
            await lorebooks.transfer(
              result.actor,
              result.snapshot,
              await context.req.json().catch(() => null),
              allowed,
            ),
          );
        if (path.endsWith("/books") && method === "POST")
          return context.json(
            await lorebooks.book(
              result.actor,
              result.snapshot,
              null,
              "create",
              await context.req.json().catch(() => null),
              allowed,
            ),
          );
        if (rawBook && (method === "PATCH" || method === "DELETE"))
          return context.json(
            await lorebooks.book(
              result.actor,
              result.snapshot,
              Number(rawBook),
              method === "PATCH" ? "edit" : "delete",
              method === "PATCH" ? await context.req.json().catch(() => null) : null,
              allowed,
            ),
          );
        if (path.endsWith("/entries") && method === "POST")
          return context.json(
            await lorebooks.entry(
              result.actor,
              result.snapshot,
              null,
              "add",
              await context.req.json().catch(() => null),
              allowed,
            ),
          );
        if (
          rawEntry &&
          (method === "PATCH" ||
            (method === "DELETE" &&
              !path.endsWith("/activation") &&
              !path.endsWith("/flags") &&
              !path.endsWith("/content") &&
              !path.endsWith("/keys") &&
              !path.endsWith("/channels")))
        ) {
          const raw = context.req.query("lineageId");
          const book = context.req.query("bookId");
          const payload =
            method === "DELETE"
              ? raw && /^\d+$/.test(raw) && (!book || /^[1-9]\d*$/.test(book))
                ? { lineageId: Number(raw), ...(book ? { bookId: Number(book) } : {}) }
                : null
              : await context.req.json().catch(() => null);
          const action =
            method === "DELETE"
              ? "delete"
              : path.endsWith("/activation")
                ? "activation"
                : path.endsWith("/flags")
                  ? "flags"
                  : path.endsWith("/content")
                    ? "content"
                    : path.endsWith("/keys")
                      ? "keys"
                      : path.endsWith("/channels")
                        ? "channels"
                        : "edit";
          return context.json(
            await lorebooks.entry(result.actor, result.snapshot, Number(rawEntry), action, payload, allowed),
          );
        }
        return context.notFound();
      } catch (error) {
        if (!(error instanceof DashboardServiceError))
          await log.error("Dashboard lorebook update failed", error, undefined, { persist: false });
        return lorebookError(context, error);
      }
    },
  );
}
