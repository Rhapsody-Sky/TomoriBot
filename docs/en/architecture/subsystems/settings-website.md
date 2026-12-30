---
title: "Settings Dashboard"
---

The dashboard adds a second entry point to bot operations. It starts after Discord is ready. With `WEB_SETTINGS_ENABLED` off, `src/web/index.ts` skips the HTTP server and the worker transport. Discord setup links and `/dashboard` read the same runtime configuration.

## Request ownership

`src/web/dashboard/server.ts` mounts the public site, Discord sign-in, personal profile, setup and server routes. The primary process holds OAuth state, sessions and CSRF tokens in memory. It signs the session ID in the cookie. The browser never supplies a trusted actor ID. An expired session or token requires a new sign-in.

The shared-server list intersects the user's Discord memberships with the bot's current guilds. `auth.ts` groups membership checks by shard owner, coalesces concurrent refreshes and retains the last complete cache when only some owners respond. The list includes guilds that still need setup. A DM workspace uses the signed-in user's own Discord ID. Display permissions in this list are navigation hints.

`gateway.ts` registers the allowed server actions from the same route definitions used by the local handlers. A direct request stays in the process if it owns the guild. For a remote guild the primary checks the session and CSRF, then sends the selected action, path parameters, query, content type, payload and a limited actor and guild description. Worker requests contain no browser cookies or Discord OAuth token. The internal setup action is available only through the wizard.

The receiving process checks current membership and permissions with Discord before using the server snapshot. A manager may change server configuration. Replacing a persona requires administrator permission on a server and is unavailable in a DM. Personal operations scope records to the signed-in user. Public page editing uses the separate instance administrator list.

Provider copies run on the destination owner. The shared Discord source lookup refreshes the source membership even if another shard owns that server. Both preview and confirmation check management rights on both servers. `ProviderCopyRepository` checks credential ownership and the selected revisions when applying the copy. Older keys can be claimed by confirming the stored secret with `ProviderOwnershipRepository`.

Skill edits and deletes use the repository's revision guard. The short-term memory editor loads the selected channel from storage and binds its revision to the persona, scope and category definitions. A save changes only that snapshot's summary or categories, preserving the message history and unrelated entries. The write queue and database locks coordinate with the summarizer. After commit, the writer updates the local entry and other processes evict the matching cache key.

## Shards and failures

[Shard coordination](/architecture/subsystems/sharding/) supplies the owner's lease, work signal and cache invalidation bus. A process owning every shard needs no socket. In a split deployment only the holder of shard 0 accepts browser traffic. Other owners bind an installation-specific Unix socket under the OS temporary directory. The private directory is owned by the bot user. Socket filenames include the current lease holder ID.

`cluster.ts` authenticates the envelope and body together with an installation-specific HMAC. The worker checks the source and destination leases, freshness, nonce and guild ownership. Each request has a bounded lifetime. Lost ownership cancels work and outstanding chat generation. A missing reply can mean that the worker stopped after a write committed. The primary returns an unavailable result and never automatically repeats a mutation.

## Changing a feature

Keep authentication and HTTP translation in `routes/`. Reuse Discord operations or repository transactions for validation, persistence and cache invalidation. Add a guild action to the appropriate route group so local and remote execution share the same checks. Keep session, cookie and OAuth operations on the primary. Do not send secrets to the browser or store request bodies in the cache bus or logs.

`settingsCatalog.ts` describes editable settings and validates section patches. The dashboard text uses the web locale independently of bot preferences. User-authored pages and prompts retain their original language.

The dashboard builds the search index from the current user's navigation, the settings catalog and the forms available in that workspace. Keep hidden settings attached to their controlling field. Add comma-separated synonyms to `data-search-alias` on the field or panel. Set `data-search-priority` to `high` for a common destination or `low` for a specialized one. The closest priority wins and the default is `normal`. For catalog fields, set `searchAlias` and `searchPriority` in `settingsCatalog.ts` so search can read them before the form opens. Each page forms one collapsible group, ranked by its strongest match. Search keeps all matching destinations.

`DashboardSiteRepository` owns the installation-wide pages and links. Fresh databases use the final schema. Upgrades add only missing columns and fill unset visibility flags. An existing placement choice survives subsequent starts. The downgrade refuses to flatten different login and sidebar choices or drop populated pages.

For deployment, see [Settings Dashboard](/self-hosting/dashboard/). For a change that touches routing, test a local guild, a remote guild, a DM and a lost permission in the same session.
