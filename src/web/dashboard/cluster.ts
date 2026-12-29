import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "discord.js";
import { z } from "zod";
import {
  clusterHolderId,
  getOwnerWorkSignal,
  hasShardLeaseOwnership,
  isPrimaryProcess,
} from "@/utils/cluster/shardLeases";
import { clusterLeaseRepository } from "@/utils/db/repositories/ClusterLeaseRepository";
import { getShardTopology } from "@/utils/discord/shardOwnership";
import { localizer } from "@/utils/text/localizer";
import { type CheckGuilds, localGuilds } from "./auth";
import { DashboardServiceError } from "./errors";
import { dashboardLocale, withDashboardLocale } from "./locale";
import type { DashboardRuntimeConfig } from "./runtimeConfig";

const id = z.string().regex(/^\d{17,20}$/);
const guild = z
  .object({
    id,
    name: z.string(),
    memberCount: z.number().int().nullable(),
    iconUrl: z.string().nullable(),
    isDirectMessage: z.boolean().optional(),
  })
  .strict();
const operation = z
  .object({
    kind: z.literal("operation"),
    actor: z.object({ id, name: z.string() }).strict(),
    guild,
    action: z.string(),
    params: z.record(z.string(), z.string()),
    query: z.string(),
    contentType: z.string(),
  })
  .strict();
const members = z.array(z.tuple([id, z.number().int().nullable()]));
const packet = z
  .object({
    source: z.uuid(),
    target: z.uuid(),
    nonce: z.uuid(),
    sent: z.number().int(),
    locale: z.string(),
    job: z.discriminatedUnion("kind", [operation, z.object({ kind: z.literal("guilds"), ids: z.array(id) }).strict()]),
  })
  .strict();
type Packet = z.infer<typeof packet>;
export type GuildOperation = z.infer<typeof operation>;
export type ExecuteOperation = (
  job: GuildOperation,
  body: ArrayBuffer | null,
  signal: AbortSignal,
) => Promise<Response>;

const DISPATCH_TTL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 180_000;
const MAX_ENVELOPE_BYTES = 64 * 1024;
const requestWork = new AsyncLocalStorage<{ signal: AbortSignal; owns: () => boolean }>();

export function dashboardUnavailable() {
  return new DashboardServiceError(
    "guild_unavailable",
    503,
    localizer(dashboardLocale(), "general.dashboard.message_server_unavailable"),
  );
}

export function checkDashboardWork(): void {
  const request = requestWork.getStore();
  if (request && (request.signal.aborted || !request.owns())) throw dashboardUnavailable();
}

export function dashboardSignal() {
  return requestWork.getStore()?.signal;
}

export function runDashboardWork<T>(signal: AbortSignal, owns: () => boolean, work: () => T): T {
  return requestWork.run({ signal, owns }, () => {
    checkDashboardWork();
    return work();
  });
}

function socketDirectory(clientId: string): string {
  if (!id.safeParse(clientId).success || !process.getuid)
    throw new Error("Dashboard workers need a bot ID and a private Unix runtime directory");
  const uid = process.getuid();
  const directory = join(tmpdir(), `tomori-web-${uid}-${clientId}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
    throw new Error("Unsafe dashboard runtime directory");
  return directory;
}

export class DashboardCluster {
  private readonly topology = getShardTopology();
  private readonly directory: string;
  private readonly seen = new Map<string, number>();
  private readonly key: Buffer;

  constructor(
    private readonly client: Client,
    config: DashboardRuntimeConfig,
  ) {
    const clientId = client.user?.id ?? config.clientId;
    this.directory = socketDirectory(clientId);
    this.key = createHmac("sha256", config.sessionSecret).update(`tomori-dashboard/1:${clientId}`).digest();
  }

  private path(holder: string) {
    if (!z.uuid().safeParse(holder).success) throw dashboardUnavailable();
    const path = join(this.directory, `${holder}.sock`);
    if (Buffer.byteLength(path) >= 108) throw new Error("Shorten TMPDIR for dashboard sockets");
    return path;
  }

  private signature(header: Uint8Array, body: Uint8Array) {
    return createHmac("sha256", this.key).update(header).update(body).digest();
  }

  private async send(target: string, job: Packet["job"], body: ArrayBuffer | null, signal: AbortSignal) {
    if (!isPrimaryProcess() || signal.aborted) throw dashboardUnavailable();
    const data: Packet = {
      source: clusterHolderId,
      target,
      nonce: randomUUID(),
      sent: Date.now(),
      locale: dashboardLocale(),
      job,
    };
    const meta = Buffer.from(JSON.stringify(data));
    if (meta.length > MAX_ENVELOPE_BYTES) throw dashboardUnavailable();
    const header = Buffer.allocUnsafe(4 + meta.length);
    header.writeUInt32BE(meta.length);
    meta.copy(header, 4);
    const bytes = body ? new Uint8Array(body) : new Uint8Array();
    const signature = this.signature(header, bytes);
    try {
      const result = await fetch("http://localhost/dispatch", {
        unix: this.path(target),
        method: "POST",
        headers: { "X-Tomori-Dispatch": signature.toString("hex") },
        body: new Blob([header, bytes]),
        signal,
        keepalive: false,
        redirect: "manual",
      });
      if (result.headers.get("X-Tomori-Dispatch") !== data.nonce) {
        await result.body?.cancel();
        throw dashboardUnavailable();
      }
      const headers = new Headers(result.headers);
      for (const name of [
        "X-Tomori-Dispatch",
        "connection",
        "keep-alive",
        "transfer-encoding",
        "set-cookie",
        "content-encoding",
        "content-length",
      ])
        headers.delete(name);
      return new Response(result.body, { status: result.status, headers });
    } catch {
      throw dashboardUnavailable();
    }
  }

  readonly checkGuilds: CheckGuilds = async (ids) => {
    const membersHere = localGuilds(
      this.client,
      ids.filter((guildId) => this.topology.ownsServer(guildId, false)),
    );
    const unavailable = new Set<string>();
    const owners = await clusterLeaseRepository.shardOwners().catch(() => new Map<number, string>());
    const batches = new Map<string, string[]>();
    for (const guildId of ids) {
      if (this.topology.ownsServer(guildId, false)) continue;
      const owner = owners.get(this.topology.shardForServer(guildId, false));
      if (!owner || owner === clusterHolderId) unavailable.add(guildId);
      else {
        const batch = batches.get(owner) ?? [];
        batch.push(guildId);
        batches.set(owner, batch);
      }
    }
    await Promise.all(
      [...batches].map(async ([owner, guildIds]) => {
        try {
          const signal = AbortSignal.any([getOwnerWorkSignal(), AbortSignal.timeout(4_000)]);
          const response = await this.send(owner, { kind: "guilds", ids: guildIds }, null, signal);
          const entries = members.parse(await response.json());
          const allowed = new Set(guildIds);
          for (const [guildId, count] of entries) if (allowed.has(guildId)) membersHere.set(guildId, count);
        } catch {
          for (const guildId of guildIds) unavailable.add(guildId);
        }
      }),
    );
    return { members: membersHere, unavailable };
  };

  remote(guild: GuildOperation["guild"]) {
    return !this.topology.ownsServer(guild.id, !!guild.isDirectMessage);
  }

  async dispatch(job: GuildOperation, body: ArrayBuffer | null, signal: AbortSignal) {
    const current = AbortSignal.any([signal, getOwnerWorkSignal(), AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    if (!isPrimaryProcess() || current.aborted) throw dashboardUnavailable();
    if (!this.remote(job.guild)) throw dashboardUnavailable();
    const owners = await clusterLeaseRepository.shardOwners().catch(() => null);
    const target = owners?.get(this.topology.shardForServer(job.guild.id, false));
    if (!target || target === clusterHolderId || owners?.get(0) !== clusterHolderId) throw dashboardUnavailable();
    return this.send(target, job, body, current);
  }

  listen(execute: ExecuteOperation, maxBodyBytes: number) {
    const path = this.path(clusterHolderId);
    const server = Bun.serve({
      unix: path,
      maxRequestBodySize: maxBodyBytes + MAX_ENVELOPE_BYTES + 4,
      fetch: async (request, listener) => {
        listener.timeout(request, 180);
        try {
          if (request.method !== "POST" || new URL(request.url).pathname !== "/dispatch" || !hasShardLeaseOwnership())
            return new Response(null, { status: 403 });
          const current = AbortSignal.any([
            request.signal,
            getOwnerWorkSignal(),
            AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ]);
          const bytes = Buffer.from(await request.arrayBuffer());
          const offset = bytes.readUInt32BE(0) + 4;
          if (offset > MAX_ENVELOPE_BYTES + 4 || offset > bytes.length) throw dashboardUnavailable();
          const body = bytes.subarray(offset);
          const signature = Buffer.from(request.headers.get("X-Tomori-Dispatch") ?? "", "hex");
          if (signature.length !== 32 || !timingSafeEqual(signature, this.signature(bytes.subarray(0, offset), body)))
            return new Response(null, { status: 403 });
          const data = packet.parse(JSON.parse(bytes.subarray(4, offset).toString()));
          const now = Date.now();
          for (const [nonce, expires] of this.seen) if (expires < now) this.seen.delete(nonce);
          if (
            data.target !== clusterHolderId ||
            Math.abs(now - data.sent) > DISPATCH_TTL_MS ||
            this.seen.has(data.nonce)
          )
            return new Response(null, { status: 403 });
          this.seen.set(data.nonce, data.sent + DISPATCH_TTL_MS);
          const owners = await clusterLeaseRepository.shardOwners();
          if (owners.get(0) !== data.source) throw dashboardUnavailable();
          const job = data.job;
          const ids = job.kind === "guilds" ? job.ids : [job.guild.id];
          if (job.kind === "operation" && job.guild.isDirectMessage) throw dashboardUnavailable();
          if (
            !ids.every(
              (key) =>
                this.topology.ownsServer(key, false) &&
                owners.get(this.topology.shardForServer(key, false)) === clusterHolderId,
            )
          )
            throw dashboardUnavailable();
          const reply = await withDashboardLocale(data.locale, () =>
            runDashboardWork(current, hasShardLeaseOwnership, () => {
              if (job.kind === "guilds") return Response.json([...localGuilds(this.client, job.ids)]);
              return execute(job, body.length ? new Uint8Array(body).buffer : null, current);
            }),
          );
          if (current.aborted || !hasShardLeaseOwnership()) throw dashboardUnavailable();
          const headers = new Headers(reply.headers);
          headers.set("X-Tomori-Dispatch", data.nonce);
          return new Response(reply.body, { status: reply.status, headers });
        } catch {
          return new Response(null, { status: 503 });
        }
      },
    });
    try {
      chmodSync(path, 0o600);
    } catch (error) {
      void server.stop(true);
      throw error;
    }
    return async () => {
      await server.stop(true);
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    };
  }
}
