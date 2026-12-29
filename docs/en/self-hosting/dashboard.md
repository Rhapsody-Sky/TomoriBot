---
title: "Settings Dashboard"
description: "Connect a self-hosted TomoriBot dashboard to Discord and open setup from a server or a DM."
sidebar:
  order: 6
---

The optional dashboard runs alongside the bot. Members can manage their own preferences, memories and providers. Server managers can also edit shared settings and personas. Discord commands remain available with the dashboard turned off.

## Connect Discord

1. Decide which address people will visit. For a local test, use `http://127.0.0.1:3001`. For a public installation, use an HTTPS origin such as `https://bot.example.org`. Have the reverse proxy forward `https://bot.example.org/settings` and all paths below it to the dashboard, including uploads and the OAuth callback.
2. Open the bot application in the [Discord Developer Portal](https://discord.com/developers/applications). Under **OAuth2**, register the exact redirect URI. For the HTTPS example, enter `https://bot.example.org/settings/oauth/callback`. For the local test, use `http://127.0.0.1:3001/settings/oauth/callback`.
3. Put the application ID and OAuth2 client secret in the bot's private environment. Use the OAuth2 secret here. Keep the bot token in its existing setting. Generate a separate session secret, for example with `openssl rand -hex 32`.

```dotenv
WEB_SETTINGS_ENABLED=true
WEB_SETTINGS_HOST=127.0.0.1
WEB_SETTINGS_PORT=3001
WEB_SETTINGS_PUBLIC_URL=https://bot.example.org
WEB_SETTINGS_DISCORD_CLIENT_ID=
WEB_SETTINGS_DISCORD_CLIENT_SECRET=
WEB_SETTINGS_SESSION_SECRET=
```

Fill the blank values before starting the bot. `WEB_SETTINGS_PUBLIC_URL` is the origin only. The bot appends `/settings/oauth/callback` automatically. Set `WEB_SETTINGS_DISCORD_REDIRECT_URI` only if a proxy exposes that route under a different address. The redirect must exactly match Discord.

The dashboard can reuse `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`. With no explicit client ID it uses the connected bot's application ID. If you omit the session secret, it uses `CRYPTO_SECRET`. A dedicated session secret lets you rotate it independently. Leave `WEB_SETTINGS_COOKIE_SECURE` unset to use secure cookies automatically on HTTPS.

## Start and verify

Restart the bot from the project directory. `bun run build` compiles the entry point. Keep `src/`, `tsconfig.json`, the installed assets and dependencies alongside `dist/` for `bun run start`. Bun loads native modules, commands, providers and migrations from their original locations.

Visit the dashboard URL (for example `https://bot.example.org/settings`) or run `/dashboard` in Discord. Sign in with an account that shares a server with the bot. Discord requests identity and server-list access. Confirm that the server appears and that a regular member cannot open its administration pages.

Setup notices link directly to the appropriate server, DM or personal wizard. If Discord asks you to sign in, you return to that wizard. Completing it opens the dashboard. For a new DM workspace, follow the link from the bot's DM setup notice.

With [Docker Compose](/self-hosting/docker-compose/), use the extra file for the dashboard port. It binds the host side to loopback. Keep the public reverse proxy on that host.

```sh
docker compose -f docker-compose.yaml -f docker-compose.dashboard.yaml up -d --build
```

The eight login backgrounds work as still images. To install optional videos, run `bun run setup:assets -- --dashboard` before restarting. For Compose, build with `docker compose -f docker-compose.yaml -f docker-compose.dashboard.yaml build --build-arg DASHBOARD_VIDEOS=true tomoribot` and run the previous `up` command without `--build`. Changing a background in **Your design** affects only that browser.

For preset avatars, sprites and character references, the default `RUN_ENV=development` stores files under `data/avatars/`. Keep `data/` across upgrades. If you run with `RUN_ENV=production`, set `AVATAR_S3_BUCKET` or `AVATAR_GCS_BUCKET` and give the bot permission to write to that bucket. Without it, the dashboard can load the login backgrounds while preset images are missing. Check a preset in **Personas** after startup.

## Publish pages and links

Set `WEB_SETTINGS_GLOBAL_ADMIN_IDS` to a comma-separated list of trusted Discord user IDs and restart. These users can edit **Pages & links**. The list grants no additional control over individual servers. Leave it empty to disable editing. Preview the public pages while signed out and check the login and sidebar placements for each external link.

## Multiple shard processes

A single process needs no extra dashboard configuration, even when it owns several shards. When processes split a bot on the same Linux host, give them the same dashboard settings, database, bot identity and private runtime directory. They must use the same OS user. Publish only the port of the process that owns shard 0.

For separate containers on that host, mount the same private directory at a short path such as `/run/tomori` and set `TMPDIR=/run/tomori` in every bot container. Give only the bot user access. Allocate a different directory per installation. Workers communicate through Unix sockets. Processes on separate machines cannot use this transport.

If an operation fails during a restart, reopen the affected setting and check its saved value before submitting the change again. A restart of the process serving the browser also ends its sessions.
