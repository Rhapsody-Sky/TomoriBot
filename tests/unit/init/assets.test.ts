import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureAssets, type parseAssetManifest } from "@/init/assets";
import * as remote from "@/utils/security/userRemoteFetch";

let root: string;
const marker = ".tomori-assets.json";
const personaPath = "src/db/seed/catalog/personas";
const avatar = `${personaPath}/default/default.png`;
const regular = "assets/fonts/NotoSansJP-Regular.ttf";
const dashboardPath = "src/web/dashboard/assets";
const dashboardFiles = {
  "aphel-login.mp4": "aphel",
  "lilya-login.mp4": "lilya",
  "locke-login.mp4": "locke",
  "nerine-login.mp4": "nerine",
  "ren-login.mp4": "ren",
  "rina-login.mp4": "rina",
  "tomori-login.mp4": "tomori",
  "zaya-login.mp4": "zaya",
};
type Manifest = ReturnType<typeof parseAssetManifest>;
const archives = new Map<string, Uint8Array>();
const requests: string[] = [];
let restore: () => void;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomori-assets-"));
  const fetch = spyOn(remote, "fetchUserRemoteUrl").mockImplementation(async (url) => {
    requests.push(String(url));
    const bytes = archives.get(String(url));
    return bytes ? new Response(Buffer.from(bytes)) : new Response(null, { status: 404 });
  });
  restore = () => fetch.mockRestore();
});

afterEach(() => {
  restore();
  archives.clear();
  requests.length = 0;
  rmSync(root, { recursive: true, force: true });
});

function hash(data: string | Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

async function release(
  version = "assets-v1",
  name = "default/default.png",
  options: { dashboard?: boolean; archiveDirectory?: string; dashboardContent?: Record<string, string> } = {},
): Promise<Manifest> {
  async function pack(group: string, target: string, content: Record<string, string>) {
    const url = `https://github.com/Bredrumb/TomoriAssets/releases/download/${version}/${group}.tar.gz`;
    const bytes = await new Bun.Archive(content, { compress: "gzip" }).bytes();
    archives.set(url, bytes);
    if (options.archiveDirectory) {
      mkdirSync(options.archiveDirectory, { recursive: true });
      writeFileSync(join(options.archiveDirectory, `${group}.tar.gz`), bytes);
    }
    const files = Object.fromEntries(Object.entries(content).map(([key, value]) => [key, hash(value)]));
    return { url, target, files, sha256: hash(bytes) };
  }
  const manifest = {
    version,
    personas: (await pack("personas", personaPath, { [name]: version })) as Manifest["personas"],
    fonts: (await pack("fonts", "assets/fonts", {
      "NotoSansJP-Regular.ttf": "regular",
      "NotoSansJP-Bold.ttf": "bold",
      "OFL.txt": "license",
    })) as Manifest["fonts"],
    ...(options.dashboard
      ? {
          dashboard: (await pack(
            "dashboard",
            dashboardPath,
            options.dashboardContent ?? dashboardFiles,
          )) as NonNullable<Manifest["dashboard"]>,
        }
      : {}),
  } as Manifest;
  writeFileSync(join(root, "assets.manifest.json"), JSON.stringify(manifest));
  return manifest;
}

it("keeps development edits offline and refuses missing, edited or outdated production assets without fetching", async () => {
  await release();
  await expect(ensureAssets("production", root)).rejects.toThrow();
  expect(requests).toEqual([]);
  await ensureAssets("setup", root);
  requests.length = 0;
  await ensureAssets("production", root);
  writeFileSync(join(root, avatar), "local");
  await ensureAssets("development", root);
  await expect(ensureAssets("production", root)).rejects.toThrow();
  await release("assets-v2");
  await expect(ensureAssets("production", root)).rejects.toThrow();
  await expect(ensureAssets("development", root)).rejects.toThrow();
  expect(readFileSync(join(root, avatar), "utf8")).toBe("local");
  expect(requests).toEqual([]);
});

it("repairs missing files and removes an obsolete avatar without touching local additions", async () => {
  const initial = await release();
  await ensureAssets("development", root);
  const extra = join(root, personaPath, "default/local.png");
  writeFileSync(extra, "local");
  rmSync(join(root, regular));
  requests.length = 0;
  await ensureAssets("development", root);
  expect(requests).toEqual([initial.fonts.url]);
  const next = await release("assets-v2", "default/new.png");
  requests.length = 0;
  await ensureAssets("development", root);
  expect(requests).toEqual([next.personas.url]);
  expect(existsSync(join(root, avatar))).toBeFalse();
  expect(readFileSync(extra, "utf8")).toBe("local");
  await ensureAssets("production", root);
});

it("installs preset voice clips and checks them offline in production", async () => {
  for (const file of ["default/voice/en-US.wav", "default/voice/ja.flac"]) {
    const manifest = await release("assets-v2", file);
    await ensureAssets("setup", root);
    requests.length = 0;
    await ensureAssets("production", root);
    const clip = join(root, personaPath, file);
    expect(readFileSync(clip, "utf8")).toBe(manifest.version);
    writeFileSync(clip, "edited");
    await expect(ensureAssets("production", root)).rejects.toThrow();
    expect(requests).toEqual([]);
    rmSync(clip);
  }
});

it("rejects corrupted or unavailable archives before installing any files", async () => {
  const manifest = await release();
  archives.set(manifest.fonts.url, new Uint8Array([0]));
  await expect(ensureAssets("setup", root)).rejects.toThrow();
  archives.delete(manifest.fonts.url);
  await expect(ensureAssets("setup", root)).rejects.toThrow();
  expect(existsSync(join(root, avatar))).toBeFalse();
  expect(existsSync(join(root, marker))).toBeFalse();
});

it("rejects a wrong file digest even when the archive digest is valid", async () => {
  const manifest = await release();
  manifest.personas.files["default/default.png"] = hash("wrong");
  writeFileSync(join(root, "assets.manifest.json"), JSON.stringify(manifest));
  await expect(ensureAssets("setup", root)).rejects.toThrow();
  expect(existsSync(join(root, marker))).toBeFalse();
});

it("rejects unexpected origins and traversal in a manifest before downloading", async () => {
  const manifest = await release();
  manifest.personas.url = "https://example.com/personas.tar.gz";
  writeFileSync(join(root, "assets.manifest.json"), JSON.stringify(manifest));
  await expect(ensureAssets("setup", root)).rejects.toThrow();
  for (const path of ["../outside.png", "default/voice/../en-US.wav", "default/voice/ja.mp3", "default/ja.flac"]) {
    await release("assets-v2", path);
    await expect(ensureAssets("setup", root)).rejects.toThrow();
  }
  expect(requests).toEqual([]);
});

it("upgrades a legacy v2 marker without downloading the optional dashboard group", async () => {
  const v2 = await release("assets-v2");
  await ensureAssets("setup", root);
  writeFileSync(join(root, marker), JSON.stringify(v2));
  const v3 = await release("assets-v3", "default/default.png", { dashboard: true });
  requests.length = 0;
  await ensureAssets("setup", root);
  expect(requests).toEqual([v3.personas.url]);
  const upgraded = JSON.parse(readFileSync(join(root, marker), "utf8")) as {
    formatVersion: number;
    manifest: string;
    dashboard: unknown;
  };
  expect(upgraded.formatVersion).toBe(1);
  expect(upgraded.manifest).toBe(JSON.stringify(v3));
  expect(upgraded.dashboard).toBeNull();
  await ensureAssets("production", root);
  expect(requests).toEqual([v3.personas.url]);
});

it("installs dashboard videos only on request from local archives and keeps production optional", async () => {
  const archiveDirectory = join(root, "archives");
  const manifest = await release("assets-v3", "default/default.png", { dashboard: true, archiveDirectory });
  rmSync(join(archiveDirectory, "dashboard.tar.gz"));
  await ensureAssets("setup", root, { archiveDirectory });
  expect(requests).toEqual([]);
  expect(existsSync(join(root, dashboardPath))).toBeFalse();
  const dashboardBundle = manifest.dashboard;
  if (!dashboardBundle) throw new Error("Dashboard bundle missing from test manifest");
  const dashboardArchive = archives.get(dashboardBundle.url);
  if (!dashboardArchive) throw new Error("Dashboard archive missing from test fixture");
  writeFileSync(join(archiveDirectory, "dashboard.tar.gz"), Buffer.from(dashboardArchive));
  await ensureAssets("setup", root, { dashboard: true, archiveDirectory });
  expect(requests).toEqual([]);
  for (const [name, content] of Object.entries(dashboardFiles)) {
    expect(readFileSync(join(root, dashboardPath, name), "utf8")).toBe(content);
  }
  await ensureAssets("production", root);
  rmSync(join(root, dashboardPath), { recursive: true, force: true });
  await ensureAssets("production", root);
  expect(requests).toEqual([]);
});

it("retains the installed dashboard bundle version until an explicit update", async () => {
  const v3Archives = join(root, "v3-archives");
  const v3 = await release("assets-v3", "default/default.png", { dashboard: true, archiveDirectory: v3Archives });
  await ensureAssets("setup", root, { dashboard: true, archiveDirectory: v3Archives });
  const v4Archives = join(root, "v4-archives");
  const v4 = await release("assets-v4", "default/default.png", {
    dashboard: true,
    archiveDirectory: v4Archives,
    dashboardContent: Object.fromEntries(Object.entries(dashboardFiles).map(([name, value]) => [name, `${value}-v4`])),
  });
  await ensureAssets("setup", root, { archiveDirectory: v4Archives });
  let markerData = JSON.parse(readFileSync(join(root, marker), "utf8")) as {
    manifest: string;
    dashboard: { sha256: string } | null;
  };
  expect(markerData.manifest).toBe(JSON.stringify(v4));
  expect(markerData.dashboard?.sha256).toBe(v3.dashboard?.sha256);
  await ensureAssets("setup", root, { dashboard: true, archiveDirectory: v4Archives });
  markerData = JSON.parse(readFileSync(join(root, marker), "utf8")) as {
    manifest: string;
    dashboard: { sha256: string } | null;
  };
  expect(markerData.dashboard?.sha256).toBe(v4.dashboard?.sha256);
  expect(readFileSync(join(root, dashboardPath, "aphel-login.mp4"), "utf8")).toBe("aphel-v4");
});

it("rejects a corrupt local dashboard archive without falling back to a remote download", async () => {
  const archiveDirectory = join(root, "archives");
  await release("assets-v3", "default/default.png", { dashboard: true, archiveDirectory });
  writeFileSync(join(archiveDirectory, "dashboard.tar.gz"), "invalid");
  await expect(ensureAssets("setup", root, { dashboard: true, archiveDirectory })).rejects.toThrow();
  expect(requests).toEqual([]);
  expect(existsSync(join(root, avatar))).toBeFalse();
  expect(existsSync(join(root, marker))).toBeFalse();
});
