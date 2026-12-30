import { resolve } from "node:path";
import { bodyLimit } from "hono/body-limit";
import type { Hono } from "hono";
import { z } from "zod";
import { type DashboardSessionStore, getSession } from "../auth";
import { DashboardServiceError } from "../errors";
import { renderDashboardHtml, renderDashboardError, escapeHtml } from "../ui";
import { DashboardSiteService, cleanSiteHtml, siteCopy } from "../siteService";
import { BASE_PATH, jsonError, requireMutationCsrf } from "../http";
import type { DashboardRuntimeConfig } from "../runtimeConfig";

const dashboardAssets = {
  "quill.js": { path: require.resolve("quill/dist/quill.js"), contentType: "application/javascript; charset=utf-8" },
  "quill.core.css": { path: require.resolve("quill/dist/quill.core.css"), contentType: "text/css; charset=utf-8" },
  "site.js": { path: "src/web/dashboard/assets/site.js", contentType: "application/javascript; charset=utf-8" },
  "setup.js": { path: "src/web/dashboard/assets/setup.js", contentType: "application/javascript; charset=utf-8" },
  "ui-kit.css": { path: "src/web/dashboard/assets/ui-kit.css", contentType: "text/css; charset=utf-8" },
  "dashboard.css": { path: "src/web/dashboard/assets/dashboard.css", contentType: "text/css; charset=utf-8" },
  "controls.css": { path: "src/web/dashboard/assets/controls.css", contentType: "text/css; charset=utf-8" },
  "controls.js": { path: "src/web/dashboard/assets/controls.js", contentType: "application/javascript; charset=utf-8" },
  "collection.css": { path: "src/web/dashboard/assets/collection.css", contentType: "text/css; charset=utf-8" },
  "design.js": { path: "src/web/dashboard/assets/design.js", contentType: "application/javascript; charset=utf-8" },
  "fx.js": { path: "src/web/dashboard/assets/fx.js", contentType: "application/javascript; charset=utf-8" },
  "app.js": { path: "src/web/dashboard/assets/app.js", contentType: "application/javascript; charset=utf-8" },
  "dialogue-markdown.js": {
    path: "src/web/dashboard/assets/dialogue-markdown.js",
    contentType: "application/javascript; charset=utf-8",
  },
  "tool-trigger-test.js": {
    path: "src/web/dashboard/assets/tool-trigger-test.js",
    contentType: "application/javascript; charset=utf-8",
  },
  "natural-nudges.js": {
    path: "src/web/dashboard/assets/natural-nudges.js",
    contentType: "application/javascript; charset=utf-8",
  },
  "persona-art-tomori.png": {
    path: "src/db/seed/catalog/personas/default/character-reference/portrait.png",
    contentType: "image/png",
  },
  "persona-art-nerine.png": {
    path: "src/db/seed/catalog/personas/loyal/character-reference/portrait.png",
    contentType: "image/png",
  },
  "persona-art-aphel.png": {
    path: "src/db/seed/catalog/personas/gloomy/character-reference/portrait.png",
    contentType: "image/png",
  },
  "persona-art-lilya.png": {
    path: "src/db/seed/catalog/personas/shy/character-reference/portrait.png",
    contentType: "image/png",
  },
  "zaya-login.mp4": { path: "src/web/dashboard/assets/zaya-login.mp4", contentType: "video/mp4" },
  "zaya-login-poster.webp": { path: "src/web/dashboard/assets/zaya-login-poster.webp", contentType: "image/webp" },
  "tomori-login.mp4": { path: "src/web/dashboard/assets/tomori-login.mp4", contentType: "video/mp4" },
  "tomori-login-poster.webp": { path: "src/web/dashboard/assets/tomori-login-poster.webp", contentType: "image/webp" },
  "nerine-login.mp4": { path: "src/web/dashboard/assets/nerine-login.mp4", contentType: "video/mp4" },
  "nerine-login-poster.webp": { path: "src/web/dashboard/assets/nerine-login-poster.webp", contentType: "image/webp" },
  "ren-login.mp4": { path: "src/web/dashboard/assets/ren-login.mp4", contentType: "video/mp4" },
  "ren-login-poster.webp": { path: "src/web/dashboard/assets/ren-login-poster.webp", contentType: "image/webp" },
  "aphel-login.mp4": { path: "src/web/dashboard/assets/aphel-login.mp4", contentType: "video/mp4" },
  "aphel-login-poster.webp": { path: "src/web/dashboard/assets/aphel-login-poster.webp", contentType: "image/webp" },
  "lilya-login.mp4": { path: "src/web/dashboard/assets/lilya-login.mp4", contentType: "video/mp4" },
  "lilya-login-poster.webp": { path: "src/web/dashboard/assets/lilya-login-poster.webp", contentType: "image/webp" },
  "locke-login.mp4": { path: "src/web/dashboard/assets/locke-login.mp4", contentType: "video/mp4" },
  "locke-login-poster.webp": { path: "src/web/dashboard/assets/locke-login-poster.webp", contentType: "image/webp" },
  "rina-login.mp4": { path: "src/web/dashboard/assets/rina-login.mp4", contentType: "video/mp4" },
  "rina-login-poster.webp": { path: "src/web/dashboard/assets/rina-login-poster.webp", contentType: "image/webp" },
  "navigation-icons.svg": { path: "src/web/dashboard/assets/navigation-icons.svg", contentType: "image/svg+xml" },
  "tomoribot_logo.png": { path: "src/web/assets/tomoribot_logo.png", contentType: "image/png" },
  "tomori_companion_logo.svg": {
    path: "src/web/assets/tomori_companion_logo.svg",
    contentType: "image/svg+xml",
  },
  "noto-sans-jp.ttf": { path: "assets/fonts/NotoSansJP-Regular.ttf", contentType: "font/ttf" },
  "noto-sans-jp-bold.ttf": { path: "assets/fonts/NotoSansJP-Bold.ttf", contentType: "font/ttf" },
  "tomori_texture5.png": { path: "src/web/assets/tomori_texture5.png", contentType: "image/png" },
} as const;

export function registerSiteRoutes(app: Hono, config: DashboardRuntimeConfig, sessions: DashboardSessionStore) {
  const site = new DashboardSiteService();
  app.get("/", (context) => context.redirect(BASE_PATH));
  app.get(BASE_PATH, (context) => context.html(renderDashboardHtml()));

  app.get(`${BASE_PATH}/api/site`, async (context) => {
    context.header("Cache-Control", "no-store");
    const entries = await site.list();
    const signedIn = getSession(context, config, sessions) !== null;
    return context.json({
      entries: entries
        .filter((entry) => entry.kind === "page" || entry.showOnLogin || signedIn)
        .map(({ id, kind, title, url, showOnLogin, showInSidebar }) => ({
          id,
          kind,
          title,
          url,
          showOnLogin,
          showInSidebar,
        })),
      copy: siteCopy(),
    });
  });
  app.get(`${BASE_PATH}/pages/:pageId`, async (context) => {
    context.header("Cache-Control", "no-store");
    const entries = await site.list();
    const copy = siteCopy();
    const page = entries.find((entry) => entry.kind === "page" && entry.id === context.req.param("pageId"));
    if (!page) return context.html(renderDashboardError(copy.missing), 404);
    const links = entries
      .filter((entry) => entry.kind === "page" || entry.showOnLogin)
      .map((entry) => {
        const href = entry.kind === "page" ? `${BASE_PATH}/pages/${entry.id}` : entry.url;
        const current = entry.id === page.id ? ' aria-current="page"' : "";
        return `<a href="${escapeHtml(href)}"${current}>${escapeHtml(entry.title)}</a>`;
      })
      .join("");
    return context.html(
      renderDashboardHtml(`<main class="app-main" data-public-page>
        <div class="stack" data-public-page-layout>
          <header class="banner compact">
            <div class="banner-info">
              <div class="row"><a class="button" href="${BASE_PATH}"><svg class="glyph" aria-hidden="true"><use href="${BASE_PATH}/assets/navigation-icons.svg#arrow-left"></use></svg>${escapeHtml(copy.back)}</a></div>
              <h1 id="public-page-title">${escapeHtml(page.title)}</h1>
            </div>
            <div class="banner-art" aria-hidden="true">
              <span class="sticker emblem"><img src="${BASE_PATH}/assets/tomori_companion_logo.svg" alt=""></span>
            </div>
          </header>
          <div class="stage">
            <article class="card" aria-labelledby="public-page-title"><div class="site-prose">${page.content}</div></article>
            <nav class="site-public-links" aria-label="${escapeHtml(copy.public_links)}">${links}</nav>
          </div>
        </div>
      </main>`),
    );
  });
  app.use(`${BASE_PATH}/api/site-admin/*`, async (context, next) => {
    const session = getSession(context, config, sessions);
    if (!session) return jsonError(context, new DashboardServiceError("auth_required", 401, siteCopy().forbidden));
    if (!config.globalAdminIds.includes(session.user.id))
      return jsonError(context, new DashboardServiceError("global_admin_required", 403, siteCopy().forbidden));
    if (context.req.method !== "GET") {
      const error = requireMutationCsrf(context, session);
      if (error) return error;
    }
    context.header("Cache-Control", "no-store");
    await next();
  });
  app.get(`${BASE_PATH}/api/site-admin/entries`, async (context) => context.json({ entries: await site.list(true) }));
  app.post(`${BASE_PATH}/api/site-admin/preview`, bodyLimit({ maxSize: 150_000 }), async (context) => {
    const parsed = z
      .object({ content: z.string().max(100_000) })
      .strict()
      .safeParse(await context.req.json());
    if (!parsed.success)
      return jsonError(context, new DashboardServiceError("invalid_site_entry", 422, siteCopy().invalid));
    return context.json({ content: cleanSiteHtml(parsed.data.content) });
  });
  app.put(`${BASE_PATH}/api/site-admin/entries/:id`, bodyLimit({ maxSize: 150_000 }), async (context) => {
    return context.json({ entry: await site.save(context.req.param("id"), await context.req.json()) });
  });
  app.delete(`${BASE_PATH}/api/site-admin/entries/:id`, async (context) => {
    await site.deleteLink(context.req.param("id"));
    return context.json({ success: true });
  });
  app.get(`${BASE_PATH}/assets/:assetName`, async (context) => {
    const assetName = context.req.param("assetName") as keyof typeof dashboardAssets;
    if (!Object.hasOwn(dashboardAssets, assetName)) return context.notFound();
    const asset = dashboardAssets[assetName];
    const file = Bun.file(resolve(process.cwd(), asset.path));
    if (!(await file.exists())) return context.notFound();
    context.header("Content-Type", asset.contentType);
    context.header(
      "Cache-Control",
      assetName === "controls.js" ||
        assetName === "setup.js" ||
        assetName === "site.js" ||
        assetName === "ui-kit.css" ||
        assetName === "dashboard.css" ||
        assetName === "controls.css" ||
        assetName === "collection.css" ||
        assetName === "design.js" ||
        assetName === "fx.js" ||
        assetName === "app.js" ||
        assetName === "dialogue-markdown.js" ||
        assetName === "tool-trigger-test.js" ||
        assetName === "natural-nudges.js" ||
        assetName === "navigation-icons.svg"
        ? "no-cache"
        : "public, max-age=86400",
    );
    if (asset.contentType === "video/mp4") {
      const size = file.size;
      context.header("Accept-Ranges", "bytes");
      const bytes = /^bytes=(\d*)-(\d*)$/i.exec(context.req.header("Range") ?? "");
      if (bytes && (bytes[1] || bytes[2])) {
        const [, first, last] = bytes;
        const start = first ? Number(first) : Math.max(0, size - Number(last));
        const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
        if (start > end) {
          context.header("Content-Range", `bytes */${size}`);
          return context.body(null, 416);
        }
        context.header("Content-Range", `bytes ${start}-${end}/${size}`);
        context.header("Content-Length", String(end - start + 1));
        return context.body(file.slice(start, end + 1).stream(), 206);
      }
      context.header("Content-Length", String(size));
      return context.body(file.stream());
    }
    return context.body(await file.arrayBuffer());
  });
}
