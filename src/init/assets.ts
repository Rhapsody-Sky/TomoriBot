import { createHash, randomUUID } from "node:crypto";
import { type Stats, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { readBoundedResponse } from "@/utils/security/boundedResponse";
import { fetchUserRemoteUrl } from "@/utils/security/userRemoteFetch";

const MARKER = ".tomori-assets.json";
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const archive = z.strictObject({ url: z.string(), sha256: digest });
const dashboardArchive = archive.extend({
  target: z.literal("src/web/dashboard/assets"),
  files: z.strictObject({
    "aphel-login.mp4": digest,
    "lilya-login.mp4": digest,
    "locke-login.mp4": digest,
    "nerine-login.mp4": digest,
    "rina-login.mp4": digest,
    "ren-login.mp4": digest,
    "tomori-login.mp4": digest,
    "zaya-login.mp4": digest,
  }),
});
const manifestSchema = z.strictObject({
  version: z.string().regex(/^assets-v[1-9][0-9]*$/),
  personas: archive.extend({
    target: z.literal("src/db/seed/catalog/personas"),
    files: z
      .record(
        z.union([
          z.string().regex(/^[a-z0-9_-]+\/(?:(?:sprites|character-reference)\/)?[a-z0-9_-]+\.png$/),
          z.string().regex(/^[a-z0-9_-]+\/voice\/[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*\.(?:wav|flac)$/),
        ]),
        digest,
      )
      .refine((files) => Object.keys(files).length > 0),
  }),
  fonts: archive.extend({
    target: z.literal("assets/fonts"),
    files: z.strictObject({
      "NotoSansJP-Regular.ttf": digest,
      "NotoSansJP-Bold.ttf": digest,
      "OFL.txt": digest,
    }),
  }),
  dashboard: dashboardArchive.optional(),
});

type Manifest = z.infer<typeof manifestSchema>;
type DashboardArchive = z.infer<typeof dashboardArchive>;
type AssetBundle = { url: string; sha256: string; target: string; files: Record<string, string> };
type AssetGroupName = "personas" | "fonts" | "dashboard";
type InstalledMarker = { text: string; manifest: Manifest; dashboard?: DashboardArchive };
const requiredGroups = ["personas", "fonts"] as const;
const markerSchema = z.strictObject({
  formatVersion: z.literal(1),
  manifest: z.string(),
  dashboard: dashboardArchive.nullable(),
});

function assertBundleUrl(version: string, group: AssetGroupName, url: string) {
  const expected = `https://github.com/Bredrumb/TomoriAssets/releases/download/${version}/${group}.tar.gz`;
  if (url !== expected) throw new Error(`Unexpected ${group} bundle URL`);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function parseAssetManifest(text: string): Manifest {
  const manifest = manifestSchema.parse(JSON.parse(text));
  for (const group of requiredGroups) assertBundleUrl(manifest.version, group, manifest[group].url);
  if (manifest.dashboard) assertBundleUrl(manifest.version, "dashboard", manifest.dashboard.url);
  return manifest;
}

function parseMarker(text: string): InstalledMarker {
  const value: unknown = JSON.parse(text);
  if (typeof value === "object" && value !== null && "formatVersion" in value) {
    const marker = markerSchema.parse(value);
    const manifest = parseAssetManifest(marker.manifest);
    if (marker.dashboard) {
      const version =
        /^https:\/\/github\.com\/Bredrumb\/TomoriAssets\/releases\/download\/(assets-v[1-9][0-9]*)\/dashboard\.tar\.gz$/.exec(
          marker.dashboard.url,
        )?.[1];
      if (!version) throw new Error("Unexpected dashboard bundle URL in asset marker");
      assertBundleUrl(version, "dashboard", marker.dashboard.url);
    }
    return { text: marker.manifest, manifest, dashboard: marker.dashboard ?? undefined };
  }
  return { text, manifest: parseAssetManifest(text) };
}

function addBundleFiles(files: Map<string, string>, bundle: AssetBundle) {
  for (const [name, hash] of Object.entries(bundle.files)) files.set(`${bundle.target}/${name}`, hash);
}

function localFiles(manifest: Manifest, dashboard?: DashboardArchive) {
  const files = new Map<string, string>();
  for (const group of requiredGroups) addBundleFiles(files, manifest[group]);
  if (dashboard) addBundleFiles(files, dashboard);
  return files;
}

function inspectFile(root: string, path: string) {
  let current = root;
  let info: Stats | undefined;
  for (const part of path.split("/")) {
    current = join(current, part);
    info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) return undefined;
    if (info.isSymbolicLink()) throw new Error(`Refusing a link in ${path}`);
  }
  if (!info?.isFile()) throw new Error(`Expected a file at ${path}`);
  return info;
}

async function download(bundle: AssetBundle, group: AssetGroupName, archiveDirectory?: string) {
  let bytes: Uint8Array;
  if (archiveDirectory) {
    const path = join(archiveDirectory, `${group}.tar.gz`);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info || info.isSymbolicLink() || !info.isFile()) throw new Error(`Missing local asset archive ${path}`);
    if (info.size > MAX_ARCHIVE_BYTES) throw new Error(`Local asset archive exceeds the size limit: ${path}`);
    bytes = readFileSync(path);
  } else {
    const signal = AbortSignal.timeout(60_000);
    const response = await fetchUserRemoteUrl(bundle.url, { signal }, { strict: true }).catch(() => {
      throw new Error(`Could not download ${bundle.url}`);
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status} for ${bundle.url}`);
    }
    bytes = await readBoundedResponse(response, MAX_ARCHIVE_BYTES, signal);
  }
  if (sha256(bytes) !== bundle.sha256) throw new Error(`Checksum mismatch for ${bundle.url}`);
  const entries = await new Bun.Archive(bytes).files();
  if (entries.size !== Object.keys(bundle.files).length) throw new Error(`Unexpected files in ${bundle.url}`);
  const verified = new Map<string, Uint8Array>();
  for (const [name, hash] of Object.entries(bundle.files)) {
    const data = await entries.get(name)?.bytes();
    if (!data?.length || sha256(data) !== hash) throw new Error(`Missing or invalid asset ${name}`);
    verified.set(`${bundle.target}/${name}`, data);
  }
  return verified;
}

function replaceFile(path: string, data: Uint8Array | string) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, data, { flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export async function ensureAssets(
  mode: "production" | "development" | "setup",
  root = process.cwd(),
  options: { dashboard?: boolean; archiveDirectory?: string } = {},
): Promise<void> {
  const text = readFileSync(join(root, "assets.manifest.json"), "utf8");
  const manifest = parseAssetManifest(text);
  const marker = join(root, MARKER);
  const previous = inspectFile(root, MARKER) ? parseMarker(readFileSync(marker, "utf8")) : undefined;
  const includeDashboard = mode !== "production" && options.dashboard === true;
  if (includeDashboard && !manifest.dashboard) throw new Error("No dashboard asset group is pinned in the manifest");
  const expected = localFiles(manifest, includeDashboard ? manifest.dashboard : undefined);
  if (mode === "production" && previous?.text !== text) {
    throw new Error("Missing or outdated assets. Rebuild the image.");
  }
  if (mode === "production") {
    for (const [path, hash] of expected) {
      if (!inspectFile(root, path)?.size || sha256(readFileSync(join(root, path))) !== hash) {
        throw new Error(`Invalid asset ${path}. Rebuild the image.`);
      }
    }
    return;
  }

  const manageDashboard = includeDashboard || !manifest.dashboard;
  const installed = previous
    ? localFiles(previous.manifest, manageDashboard ? previous.dashboard : undefined)
    : new Map<string, string>();
  const dashboardMatches =
    !includeDashboard || JSON.stringify(previous?.dashboard ?? null) === JSON.stringify(manifest.dashboard ?? null);
  if (
    previous?.text === text &&
    dashboardMatches &&
    [...expected.keys()].every((path) => inspectFile(root, path)?.size)
  ) {
    return;
  }
  const changes = new Map<string, string | undefined>();
  for (const path of new Set([...expected.keys(), ...installed.keys()])) {
    const hash = inspectFile(root, path) ? sha256(readFileSync(join(root, path))) : undefined;
    if (hash === expected.get(path)) continue;
    if (hash && hash !== installed.get(path)) {
      throw new Error(`Move your edited file ${path} aside before updating assets.`);
    }
    changes.set(path, hash);
  }
  const pending = new Map<string, Uint8Array>();
  const bundles: Array<{ name: AssetGroupName; bundle: AssetBundle }> = [
    { name: "personas", bundle: manifest.personas },
    { name: "fonts", bundle: manifest.fonts },
  ];
  if (includeDashboard && manifest.dashboard) bundles.push({ name: "dashboard", bundle: manifest.dashboard });
  for (const { name, bundle } of bundles) {
    if (Object.keys(bundle.files).some((fileName) => changes.has(`${bundle.target}/${fileName}`))) {
      for (const [path, data] of await download(bundle, name, options.archiveDirectory)) {
        if (changes.has(path)) pending.set(path, data);
      }
    }
  }
  for (const [path, before] of changes) {
    const file = join(root, path);
    const current = inspectFile(root, path) ? sha256(readFileSync(file)) : undefined;
    if (current !== before) throw new Error(`Asset changed during download at ${path}. Retry setup.`);
    const data = pending.get(path);
    if (data) replaceFile(file, data);
    else if (!expected.has(path)) rmSync(file);
  }
  const dashboard = manifest.dashboard ? (includeDashboard ? manifest.dashboard : previous?.dashboard) : undefined;
  if (previous?.text !== text || JSON.stringify(previous.dashboard ?? null) !== JSON.stringify(dashboard ?? null)) {
    replaceFile(marker, JSON.stringify({ formatVersion: 1, manifest: text, dashboard: dashboard ?? null }));
  }
}
