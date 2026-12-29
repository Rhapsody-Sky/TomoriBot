import { AsyncLocalStorage } from "node:async_hooks";
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { getSupportedLocales, initializeLocalizer, resolveSupportedLocale } from "@/utils/text/localizer";

const language = new AsyncLocalStorage<string>();

export async function withDashboardLocale<T>(locale: string, work: () => T): Promise<Awaited<T>> {
  await initializeLocalizer();
  return await language.run(resolveSupportedLocale(locale), work);
}

export const dashboardLocale = () => language.getStore() ?? "en-US";

function browserLanguage(header = "") {
  const languages = header.split(",").map((part) => {
    const [tag, weight = "1"] = part.trim().split(/;\s*q=/i);
    return { tag, weight: Number(weight) };
  });
  for (const { tag, weight } of languages.sort((a, b) => b.weight - a.weight)) {
    if (!(weight > 0) || weight > 1 || !/^[a-z]{2}(?:-[a-z0-9]{2,8})*$/i.test(tag)) continue;
    const canonical = tag.toLowerCase().replace(/-([a-z]{2})$/u, (region) => region.toUpperCase());
    if (/^zh-(Hant|HK|MO)\b/i.test(canonical)) return "zh-TW";
    if (/^zh(?:-(?:Hans|SG)\b|$)/i.test(canonical)) return "zh-CN";
    const locale = resolveSupportedLocale(canonical);
    if (locale !== "en-US" || canonical.split("-")[0] === "en") return locale;
  }
  return "en-US";
}

export const dashboardLanguage: MiddlewareHandler = async (context, next) => {
  if (context.req.path.startsWith("/settings/assets/")) return next();
  await initializeLocalizer();
  const choice = getCookie(context, "tomori_dashboard_language");
  const locale =
    choice && getSupportedLocales().includes(choice) ? choice : browserLanguage(context.req.header("Accept-Language"));
  context.header("Content-Language", locale);
  context.header("Cache-Control", "private, no-store");
  await language.run(locale, next);
};
