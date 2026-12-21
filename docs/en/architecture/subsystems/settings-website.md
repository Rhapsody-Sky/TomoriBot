---
title: "Settings Website"
---

# Settings Website

TomoriBot can host an optional Discord OAuth dashboard at `/settings` from the
same Bun process as the bot. The dashboard is an add-on: bot startup and command
handling do not depend on it.

When the dashboard is enabled, setup notices in Discord link to the wizard for
that server, DM workspace, or personal account. Discord sign-in returns to the
same wizard. The setup page opens on its own and sends the user to the dashboard
when setup completes. Server setup and provider recovery require current Manage
Server permission. DM setup uses the signed-in user's own workspace. Personal
provider setup saves to that user's account.

The web wizard uses the same setup transaction and provider operations as Discord.
The hosted deployment's policy confirmations still apply to first-time setup.
The Discord commands are available on installations with or without a dashboard.

## Current Coverage

The small language button beside **Your design** changes the dashboard in this
browser. Automatic follows the browser's preferred languages and falls back to
English. A manual choice sets the `tomori_dashboard_language` preference cookie
for one year under `/settings`. Selecting Automatic removes it. Changing languages
reloads the current address after a warning about unsaved edits.

The language middleware keeps the resolved locale local to the request. The
HTML includes the translated `interface_` strings in a JSON data block. API
responses use the same locale for labels, hints and errors. The search index
uses the translated field names. Keep the saved Discord language separate.
It still controls Discord messages and the persona presets offered during setup.
Server content, prompts and custom legal pages stay as their authors wrote them.
A failed session lookup offers a retry at the same address.
Only a 401 response opens Discord sign-in.

The sidebar opens with the selected server's workspace. `My account` holds
cross-server preferences and memories, and `Server administration` holds guild
management pages.

The dashboard keeps the selected workspace in the `guild` query parameter and
the page in the URL fragment. Reloading or following browser history restores
both, including links to `#channel-scoped-memory`. An inaccessible link offers
the workspace selector instead of opening a different server. If setup is
missing, the selector marks that server until the page reloads or the server
loads successfully. Only a manager or the DM owner gets the setup link.

The workspace selector also includes an initialized DM workspace owned by the
signed-in user. Its scope is the authenticated Discord user ID, never a supplied
recipient ID. The owner can manage its stored settings and memories. Channel
administration, persona creation/import, avatar changes, and test chat require a
Discord guild and are not offered in the DM workspace.

Instance administrators are designated through `WEB_SETTINGS_GLOBAL_ADMIN_IDS`, a
comma-separated list of Discord user IDs in the deployment environment. The default
is empty; changes take effect after restarting the bot. Only complete numeric IDs
of 17-20 digits are accepted. The authenticated session reports `user.isGlobalAdmin`
from this list, never from Discord guild permissions. This designation does not grant
access to guild data or other users' private memories.

Global Administration includes Pages & links, available even without a shared guild.
In Public pages, global administrators edit Imprint, Data protection, and Cookie
notice with a rich-text editor and preview. The link action applies a URL to
selected text or inserts the URL at the cursor. In External links, each link has its
own card. Each item saves independently and has a title, display order, and
visibility settings. Imprint and Data protection start empty and hidden.
The built-in Cookie notice is public until a global administrator replaces or hides it.
Published pages appear below the login and in the dashboard sidebar.
Hiding a page makes its public URL return 404 without deleting its draft. External
links have separate switches for the public navigation and the signed-in sidebar.
The public navigation appears below the login and on the public pages.

`DashboardSiteRepository` stores these installation-wide entries in
`dashboard_site_entries`, created by migration `900_dashboard_site_entries` during
normal bot startup. The deployment-specific migration band runs on both fresh and
existing databases without adding dashboard tables to the upstream schema snapshot.
Migration `901_dashboard_link_visibility` copies each existing link's visibility to
both placements. It cannot be rolled back while any link has different settings for
the two placements. Include this table in database backups. The table's down migration
refuses to remove it while it contains pages or links, including hidden drafts.
`siteService.ts` validates writes and sanitizes rich text on both write and read.
The login navigation and `/settings/pages/:pageId` require no sign-in. Sidebar-only
links are returned only to signed-in users. The `/settings/api/site-admin/*` routes require
a configured global administrator; mutations also require the session CSRF token.
The editor assets are served locally and loaded only when opening administration.
Design changes, including the dashboard background, apply to the open page.
Each visit to the sign-in screen randomly selects a persona video.
With persona colors enabled, the sign-in button uses the selected character's
color. In colorful mode, the video fades into that color as well.
After sign-in, **Your design** offers the same persona backgrounds alongside the default.
Reduced motion shows a still from the selected loop.
The design menu stores them in the browser only when the user turns on
**Remember design on this device**. Turning it off clears the saved design
and leaves sign-in cookies untouched.

Every shared server member can:

- edit personal profile, name prefix and suffix, Discord language preference,
  privacy, trigger/tool mode, appearance, and quarter-hour timezone offsets;
- control cross-server short-term-memory sharing, natural-nudge targeting, and
  whether personal-provider failures may fall back to server providers;
- manage global personal memories (lineage `0`) from the personal workspace;
- check the number of active personal short-term memory entries and request
  their deletion across servers and DMs. The account-scoped endpoint uses the
  Discord count and clear operations. It returns no conversation content or
  shared server memory;
- manage their own channel spotlights on the selected server. The picker only
  offers Discord text channels the member can see. Spotlights cannot override
  server or persona permissions;
- open a persona workspace that groups their private persona memories with the
  server memories they taught for that same lineage;
- read serverwide lorebook collections and the selected persona's lorebook entries;
- import and export personal memory scopes;
- store encrypted personal provider credentials, switch assigned capabilities
  on or off across servers without losing their model selections, and manage
  personal custom endpoints and scoped OpenRouter models. The
  personal model randomizer requires at least one personal fallback.

Members with Manage Server or Administrator can additionally:

- manage the role allowlist and server blacklist, lift active persona mutes and
  blocks, and set text, image, and video quotas under **Moderation**. The page uses
  the same operations as Discord's `/moderation` and requires a current guild
  membership with Manage Server permission;
- view and manage all server memories;
- manage lorebook collections, entries, activation settings, and channel scopes,
  and import or export SillyTavern JSON;
- use the **+** menu on the Personas page to import a card, add an official
  preset, or create a new persona. A persona added from a preset follows the official catalog.
  Managers can also change or remove avatars and delete alter personas;
- export the selected persona as an importable JSON card or as a PNG with its
  avatar. Cards include persona lorebook entries but do not include memories or
  the sprite archive. DM owners can export their own persona;
- switch the main persona to an official preset or import a TomoriBot or
  SillyTavern PNG or JSON card. The review shows the destination lineage,
  whether existing memories will still be available to the main persona, and
  how many destination lorebook entries the card will replace. A preset uses
  its own lineage and leaves lorebooks unchanged. A card can reuse its lineage
  or start a new one. If it omits the lorebook, the destination keeps its entries;
  an explicitly empty lorebook clears them. Memories are not moved or copied.
- edit persona identity, trigger words, prompt, attributes and visibility,
  sample dialogues, context note, and appearance data from the same persona
  workspace as its memories;
- set a persona's default prefix, suffix, and address term for each addressing
  style under `Character` > `Identity`. Neutral, Masculine, and Feminine are
  visible together and save independently. Members choose their style in
  `My settings`, and their own prefix and suffix take precedence;
- upload a persona's image-generation reference under `Appearance` > `Images`;
- set NovelAI writing metadata under `Character` > `Behaviour` and resync a
  customized identity with its preset under `Identity`. Resync keeps the persona's lineage, including its
  memories and lorebooks;
- choose a voice description, server sample or ElevenLabs voice, and source
  priority under `Voice`. The owner of a DM workspace can also edit its voice;
- review and remove history entries under `Character` > `Reward & Punishment`
  for a persona on the selected server;
- test a selected persona against the configured text model in an isolated,
  request-local preview chat, with sprite portraits and identity names for each
  part of the response;
- manage persona sprites, including image uploads, names, usage instructions,
  identity mode, deletion, and ZIP import/export;
- edit server settings in task-based panels, including chat behavior,
  model sampling, cooldowns, capabilities, memory policy, channels, autochat,
  speech, NovelAI defaults, BYOK policy, welcome messages, notices, and text
  workarounds;
- edit the short-term memory summary interval, rendering mode, retained message
  count, content depth, and automatic summarizer instructions.
- configure response prefill, draft-review context and instructions, the
  reviewer model, and an optional compatible workspace rule checker;
- manage server Logit Bias under `Server settings` > `Models & sampling`;
- choose a system prompt preset as an editable draft, or restore the built-in
  prompt. An active SillyTavern preset locks the server prompt;
- configure tool capabilities and notices, and manage custom phrases and regular
  expressions for Deliberate Tool Mode under `Server settings` > `Tools & media`.
  The regular expression test runs locally in the browser;
- manage scheduled triggers in visible text channels. Editing keeps the channel
  and persona and restarts the interval. The existing scheduler delivers them;
- set server response cooldowns and channel overrides using the scopes offered
  in Discord. Existing legacy values stay in place until explicitly changed;
  slash-command category cooldowns are set by the deployment;
- manage server provider credentials, custom endpoints, scoped OpenRouter
  models, and the ordered fallback chain. `Primary models` also lets managers
  select a registered Decision model and separate targets for speech design and
  cloning. Each speech target can be a hosted model or a compatible endpoint.

The dashboard validates new and replacement API keys with their provider before
storing them. Server managers can also manage a Brave Search key and a provider's
rotation pool without viewing saved secrets. Endpoint model edits apply to one
registered model; connection edits apply to all models that use it.
Saving a personal endpoint model follows the Discord editor's routing rules and
can enable that provider for the model's capability.

The `/dashboard` command returns the configured public dashboard link. The URL
comes only from `WEB_SETTINGS_PUBLIC_URL`; there is no second database override.

## Settings Navigation

The sidebar and search put the active page in the URL fragment. Opening that URL
applies the same access checks as the sidebar.
Search builds paths from the sidebar, the settings catalog, and the forms and
panels rendered by each page. A field follows its tab and panel when its placement
changes. Search highlights the first visible target in order of specificity. A
hidden field can point to its controlling setting or its panel.
Forms can link a conditional field to its controller with `data-search-parent`.
When providers or Natural Nudges finish loading, search keeps keyboard focus on
the current result if it is still visible. The voice assignment result accepts
both field labels, `Server voice sample` and `ElevenLabs voice`.

Each page handles opening its tab, dialog, or editor before search resolves the
target. Channel settings keeps the current channel selection and waits for its
settings to load. With no selection, search highlights the channel picker and
resumes after the user picks a channel.

Channel selectors follow the server channel allowlist. The allowlist editor itself
shows every channel. Saved selections outside the allowlist are preserved when
editing other fields; filtering the choices does not delete stored assignments.
Desktop tab bars keep the tabs that fit and offer the remainder through More.
At the mobile breakpoint, the section picker shows all tabs.

All signed-in workspaces use the Collection frame. The dashboard loads the shared
kit's `ui-kit.css`, `controls.css`, and `collection.css`. Both kit enhancers run
after rendering a workspace or replacing asynchronous content.
`TomoriControls` preserves native form fields for the existing handlers.
`TomoriFX` controls when a Collection card shows Save and Discard, and the
application marks the card saved after its write succeeds.
On Personas, the banner, dock and chat stay mounted during section changes.
The application updates the selected controls and replaces the stage content.
Switching personas keeps the section selected and updates the banner and chat.
Leaving a Persona section with unsaved edits asks whether to discard them.

Moderation uses the Collection dock for the role allowlist, server blacklist,
persona restrictions, and quotas. Refresh reloads the selected section and keeps
its search filters. Each quota type saves independently.

`Your design` keeps preferences in browser storage when the user chooses to
remember them on that device. Stored settings apply before the dashboard paints.
Persona colors affect the persona banner and test chat.

The character prompt under `Character` > `Identity` provides instructions for chat.
`Appearance` > `Images` shows appearance attributes alongside the image generation tags and
character reference. Edit the underlying attributes in `Identity`.
Persona attributes and sample dialogues open in place. Sprite tiles open an
editor dialog. Click the image preview or drop a file on it to stage a new image
until Save. A hold button deletes the sprite. A failed write keeps the editor
open with its input intact.
Server lorebooks show the book list beside searchable entry previews. Both
server and persona previews show content, activation and channel scope. They
open a full-width editor with separate cards for content, triggers and advanced
rules. Server entries inherit the book's channels, which are edited in Lorebook
settings. Persona entries have their own channel card. Returning to the list
restores the filter and asks about unsaved edits.

Overview shows the persona count in the server banner and ranks personas by
interactions in the selected period. The Personas shortcut opens the workspace,
where the searchable picker switches between personas. Statistics
stay scoped to the selected server and period. Model usage separates input and
output tokens and groups models outside the top five as Other models when all
models are selected. The model filter applies to token totals, chart, shares and
exact-value tables. Server activity counts remain serverwide and are labelled
separately. Costs use the repository's catalog-price estimate, with missing
prices counted as zero. A selected model outside the top five has no available
cost estimate. Costs are not provider invoices.
The usage chart reads daily token totals through `StatRepository`, filling days
without counters with zero. Periods longer than 62 days are displayed as monthly
totals; the highest-usage day remains visible separately. The model filter uses
the token counters' model keys. UTC day buckets cannot
provide an hourly breakdown. Hovering, focusing or selecting a bar shows its
values, which are also available in an expandable table. Changing the period
refreshes the statistics below the period controls. Overview opens on 30 days.
The period bar moves options into More when they cannot all fit. The tiles show
trends for periods spanning at least seven days, using up to 30 buckets across
the selected period. The cost trend uses the same catalog pricing as the total.
Custom ranges include both selected UTC dates and apply the same bounds to
totals, rankings, costs and token history.
Editing or cancelling a range leaves the active period unchanged until Apply.

The overview API filters the channel inventory and allowlist IDs by the signed-in
member's Discord permissions. A visible channel under a hidden category has no
category label. An active allowlist stays active even if none of its channels are
visible.

My settings uses a Collection dock for profile and appearance, privacy and memory,
and conversation. Each card saves independently. The character reference uploads
as soon as you choose an image. Personal provider
fallback belongs to My providers; server BYOK policy belongs to Server providers.
Both provider pages use the Collection dock for Connections, Primary models, and
Fallbacks. The personal model and fallback tabs appear once the member has a
connection. Each scope keeps its selected tab.
Personal model choices share one save action. Only changed choices are sent to
the existing per-capability operation, which enables those capabilities. If a
request fails, retrying skips choices already saved by that action.
Under `Primary models`, server managers can choose a hosted transcription model,
select a registered transcription endpoint, or turn off server transcription.
Members can select a hosted transcription model for their own audio attachments.
Adding a provider key can fill an empty transcription slot with that provider's
default, as in Discord. Replacing a key leaves the selection unchanged.
Turning off `Post speech transcripts in Discord` hides them from the channel
without disabling transcription or removing transcripts from Tomori's context.
OpenRouter's `Add model` dialog registers a model for a selected capability.
Registering a transcription model also selects it for that workspace and
requires a saved OpenRouter key.
Under `Character` > `Behaviour`, the Humanizer can inherit the server settings or use
custom delivery switches for that persona.
Persona-specific naming stays under Personas > My preferences and affects only
the signed-in member. For regular members the overview sends only persona and
lineage IDs, name, main or alternate status, avatar URL, triggers and the first
public attribute. Server managers and the owner of a DM workspace receive the
editor fields, including prompts, private attributes and sample dialogues.
`Server lorebooks` opens serverwide collections. `Personas` > `Knowledge` >
`Persona lorebooks` opens the selected persona lineage. Members can read both
scopes. Only server managers can write. The collection list shows each book's
entry count. Collection settings, book creation, and import use dialogs.
Content-only edits preserve activation settings, including Always on. Keyword
edits use the shared Discord operation, which enables Always on for an empty list.
Narrow screens place the collection list above the entries. Compact tab menus
and the mobile navigation drawer move the existing navigation elements rather
than maintaining a second set of links.
Channel-scope help links open the Memory settings group and focus Channel-scoped
memory on the selected server.
Server managers open the private test chat from the persona page. The dock stays
available while switching sections. Each persona has its own history for the
current workspace session. Reset clears that history immediately and discards
any late reply. It does not cancel a request already sent to a provider.
Test messages use the persona's saved configuration and configured text model.

Attribute and sample-dialogue editing uses the existing preset import limits in
`src/types/preset/presetExport.ts`. This keeps imported personas editable even
when their content exceeds the smaller manual-entry limits used by Discord.
These limits are defined in code and are not server settings. Writes still use
the persona repository and invalidate the server's persona cache after success.

Each settings card saves independently. The browser sends only fields that
differ from the saved form, grouping related checkboxes by name. Two editors
can change different fields without resubmitting each other's old values.
Concurrent changes to the same scalar setting still use the last saved value.

The persona prompt and triggers save independently. Renaming a persona adds
its name to the current triggers when possible. Before replacing attributes,
trigger words or appearance tags, the dashboard supplies the list it edited.
The repository compares that list inside the write transaction. A mismatch
returns HTTP 409 and the editor keeps the draft for review.

Channel settings uses the Collection channel picker on both dock tabs.
The Allowlist tab manages which channels Tomori can use. A nonempty allowlist limits
the settings picker to those channels; an empty stored allowlist allows all channels
and is displayed with every channel selected. The dashboard rejects an empty selection.
Selecting one channel shows its editable values directly. Multiple selections use
explicit batch changes; omitted settings retain each channel's value. The panels
include autochat enablement and persona,
private memory, outgoing context restrictions, roleplay suppression, text-model and
prompt overrides, context notes, channel allowlists and cooldowns, and persona channel
restrictions. Each persona's allowlist specifies the channels where it may respond.
An empty persona allowlist removes that persona's restriction.
The persona's Allowed channels tab and the channel's Allowed personas editor update
the same list. Unrestricted personas appear selected in every channel. Deselecting one
limits it to the remaining existing channels; future channels are then excluded.
Selecting all channels restores unrestricted access. Both editors and the dashboard API
reject removing the final allowed channel. Multi-channel edits preserve untouched personas.
Channel cooldown overrides require a channel allowlist entry. Writes reuse the owning
repositories and text-model operations, with their cache invalidation. Batch writes
run sequentially. If a write fails, earlier writes stay saved.

Other channel fields, including welcome and thought-log destinations and lorebook
scopes, use the same categorized, searchable picker. Multi-selection provides select
and deselect actions for the filtered channels without changing hidden selections.

The Server settings dock switches between conversation, models and sampling, channels
and automation, memory, tools and media, and notices and diagnostics. Each card
shows Save and Discard when its fields change. Memory contains learning
permissions, channel-memory enablement, STM behavior and category definitions. Response
review belongs to Conversation > Draft review; thought logs and prompt snapshots belong
to Notices & diagnostics.

The mobile navigation drawer uses the same permitted destinations as the desktop
sidebar. On Personas, the dock keeps the current section visible and puts sections
that do not fit under More. Knowledge, Character, and Appearance use the
segmented control below the dock.
Navigation icons are bundled Lucide assets with their license alongside them;
the dashboard does not fetch icons from an external service.

Saving one persona card preserves unsaved edits on its neighbors. Persona
drafts are scoped by workspace, persona and editor. Leaving the section asks
before discarding them. Profile panels, server settings, STM categories and persona
naming retain unsaved edits in page-local memory when switching views or servers. They are not persisted
to browser storage. Discard and explicit refresh ask for confirmation; closing or
reloading the page uses the browser's unsaved-changes warning. Saving disables the
form and temporarily blocks workspace navigation. Only the latest overview
request for the current workspace can update the page or report a failure.
Returning to a server starts a new request even if an earlier one is pending.
Failed saves retain the edits
and show an inline recovery message. A panel spanning multiple repository domains
saves them in sequence; successful writes are retained if a later write fails,
and the error identifies the partial save. These writes are not transactional.

## Memory Ownership

The two memory tables intentionally have different rules:

- `personal_memories` belongs to one Tomori user. Server administrators do not
  gain access to another user's rows. Lineage `0` is global across personas;
  other rows belong to a persona lineage.
- `server_memories` belongs to the server and a persona lineage. `user_id`
  records who taught the memory. Members can edit or delete only their own
  taught rows. Server managers can manage all rows.
- `personal_memories_enabled` controls whether personal memories are used in
  that server. It does not transfer ownership to server administrators.
- `server_memteaching_enabled` gates member writes. Server managers retain the
  administrative override.

Repository writes include exact owner, server, and lineage guards. The
dashboard never relies only on a row ID supplied by the browser.

`My memories` searches saved personal memories by text and tags. Refresh,
import, and export are in the saved-memory actions menu. The short-term
memory card shows the account-wide entry count and lets users request deletion
of those entries.

Server memories no longer accept keyword tags. Upstream migrations move tagged
server memories into lorebooks; personal memory tags are unchanged. The server
memory editor offers visible, allowlisted text and announcement channels. Text
edits preserve the saved channel scope, including unavailable channels and
unresolved legacy restrictions. Changing scope uses the Discord memory operation.
Personal memories accept up to five distinct tags. The editor keeps extra
tags visible and asks the user to remove them before saving. Full opt-out
disables creation and import in both personal scopes.

The personal memory importer confirms the file, number of entries and destination
before writing. Leaving the original memory view before confirmation cancels
the import. Export filenames use the scope selected when the download began.

The importer reads existing contents once per batch and adds each successful
write to its duplicate check. Invalid entries and failed writes do not
reserve a place in that set. Within one dashboard process, writes to the
same user and persona lineage run in order. Other users and lineages can
write concurrently. Discord commands and other processes do not share
this queue.

Server-memory import and export are disabled in the dashboard because its transfer format does not preserve channel scopes
and unresolved legacy channel restrictions. Use Discord for those transfers.

Lorebook entry edits use the shared Discord operations. Collection writes use the
owning lorebook repository, with server, persona, book, and channel checks at the
dashboard boundary. Content edits preserve imported placement and unchanged legacy
channel restrictions. Imports use the shared converter and atomic repository
append or replacement, and return conversion warnings. SillyTavern exports contain
entry content and activation settings. Use a server backup to retain Discord
channel restrictions and book settings.

Short-term memory settings control server configuration. Manual summaries and
recent raw messages can still appear in context when automatic summaries are off.

## Runtime

The website is disabled by default:

```env
WEB_SETTINGS_ENABLED=true
WEB_SETTINGS_HOST=127.0.0.1
WEB_SETTINGS_PORT=3001
WEB_SETTINGS_PUBLIC_URL=http://localhost:3001
WEB_SETTINGS_DISCORD_CLIENT_ID=your_discord_application_id
WEB_SETTINGS_DISCORD_CLIENT_SECRET=your_discord_application_secret
WEB_SETTINGS_SESSION_SECRET=use_a_long_random_value
WEB_SETTINGS_COOKIE_SECURE=false
```

Register this exact local redirect URI in the Discord Developer Portal:

```text
http://localhost:3001/settings/oauth/callback
```

For a reverse proxy, bind to `0.0.0.0`, set `WEB_SETTINGS_PUBLIC_URL` to the
external HTTPS origin, and set `WEB_SETTINGS_COOKIE_SECURE=true`. The redirect
URI becomes `<public origin>/settings/oauth/callback`.

Sessions are intentionally process-local. Restarting TomoriBot signs dashboard
users out.

## Plugin Boundary

The integration is isolated under `src/web`:

- `src/web/index.ts` is the single bot startup hook.
- `src/web/dashboard/server.ts` owns HTTP routes and authorization.
- `src/web/dashboard/auth.ts` owns OAuth, signed cookies, sessions, CSRF, and
  Discord guild permission checks.
- `src/web/dashboard/core.ts` is the gateway to TomoriBot repositories, cache
  invalidation, encryption, and provider domain services.
- `memoryService.ts`, `settingsService.ts`, `personaService.ts`, `spriteService.ts`,
  `personaChatService.ts`, and `providerService.ts` contain dashboard policy
  and request validation without direct SQL.
- `settingsCatalog.ts` defines validated fields for each split config domain.
  The frontend groups those fields into task-based panels and sends partial
  patches to the existing domain endpoints.
- STM settings use `ShortTermMemoryRepository`, including its upsert path for
  servers without a stored STM configuration. Other settings use their owning
  repositories. The dashboard's installation-wide pages and links use the
  `dashboard_site_entries` migrations described above.
- Model selection uses the same config model operations as Discord, including
  provider ownership and embedding-family changes. `Edit connection` in both
  provider workspaces uses the Discord provider operation to update the whole
  named connection while preserving its models. A blank token keeps the stored
  credential. Removing a connection removes its models; switch away from an
  active text connection before removing it.
- The Connections submenu on both provider pages selects the connection to manage.
  Choose `Other provider` in `Add provider` to register a custom endpoint.
  For an existing connection, `Add model` uses the saved URL, protocol, and
  credential. Image and video models on ComfyUI need a workflow file.
  Registered models and provider parameters appear below the connection. Primary models
  and the fallback chain have their own sections. Removing a saved provider uses the Discord operation. The
  active text provider is protected. Removing another provider also removes its
  saved credential, rotation keys, and server-specific model registrations.
- Sprite routes require server management permission, including image previews
  and exports. Mutations use the shared Discord sprite operations for validation,
  quotas, preset-pointer materialization, cache invalidation and image cleanup.
  Browser uploads pass bounded `File` objects; Discord attachments retain their
  safe-download path. ZIP import reports created, replaced and failed entries;
  export reports unreadable images that were skipped.
- `assets/app.js` renders the dependency-free browser UI using the shared kit.

### Updating the UI kit

The [Tomori UI kit](https://github.com/Rhapsody-Sky/Tomori-UI) owns the shared
components. TomoriBot integrated the Collection patch in `a8e906fbf`.
Kit updates have landed individually since then, including overflow tabs in
`ab2fc65ca` and tooltip behavior in `e43824771`. The assets follow individual
updates across the two repositories.

Use the kit's `proposals/IMPLEMENTATION.md` and `kit/UPSTREAM.json` to identify
the source files. Compare the kit revision with the matching files under
`src/web/dashboard/assets` before applying an update. For a Collection patch,
run `bun run build:patch` in the kit checkout and review the generated changes
against TomoriBot's copy. Keep dashboard-specific styles in `dashboard.css` and
check the affected components in the browser at both desktop and mobile widths.

There is no dashboard raw-SQL exemption. `bun run audit-sql` must continue to
report no SQL below `src/web`.

## Security

- The browser receives a signed opaque session cookie. Discord OAuth tokens and
  decrypted provider credentials are never sent to it.
- Mutating routes require the session CSRF token.
- The server picker uses a cached OAuth list. For each guild request the bot
  fetches the signed-in member from Discord and checks permissions on that
  member. A missing guild, missing member or failed lookup blocks access.
  DM workspaces are restricted to their owner.
- Server administration requires Manage Server. Replacing a persona also
  requires Administrator. A change in management access resets the workspace
  when the browser next loads its overview.
- API payloads are strict Zod schemas; unknown fields are rejected.
- Persona uploads reuse the bot's production memory guard and persona, import,
  and avatar quotas.
- Persona test chat disables tools, media generation, message management,
  self-teaching, humanization, and post-turn effects. Its history lives in the
  browser and no Discord message or memory write is performed.
  It collects the stream's held response without calling its delivery function.
  Sprite presentation comes from the shared stream parser, including changes
  across lines and plain-label resets. Images use the permission-gated sprite
  proxy; only text and roles are submitted as history on the next turn.
- Custom endpoint registration uses the same reachability and remote-URL policy
  as the slash commands before anything is persisted.
- API keys are validated when requested and encrypted through TomoriBot's
  current crypto service.
- Responses expose only whether a key exists, never the stored key bytes.

## Route Groups

- `/settings/login`, `/settings/oauth/callback`, `/settings/logout`
- `/settings/api/session` and `/settings/api/profile`
- `/settings/api/guilds/:guildId/overview`
- `/settings/api/guilds/:guildId/memories/{personal|server}`
- `/settings/api/guilds/:guildId/memories/{import|export}`
- `/settings/api/guilds/:guildId/settings/:sectionId`
- `/settings/api/guilds/:guildId/personas`
- `/settings/api/guilds/:guildId/personas/import`
- `/settings/api/guilds/:guildId/personas/test-chat`
- `/settings/api/guilds/:guildId/personas/:personaId/{avatar|attributes|dialogues}`
- `/settings/api/guilds/:guildId/personas/:personaId/:section`
- `/settings/api/guilds/:guildId/providers/{personal|server}/...`

## Local Verification

1. Configure the environment values above and the Discord redirect URI.
2. Run `bun run check`.
3. Run `bun --no-env-file test tests/unit/web` for dashboard unit and HTTP tests.
4. Run `bun run audit-sql`.
5. Start TomoriBot with `bun run dev`.
6. Open `http://localhost:3001/settings` or run `/dashboard` in Discord.
7. Test with one regular member and one user with Manage Server permission.

On a disposable local development database, set
`TOMORI_AUTO_BACKUP_ENABLED=false` if PostgreSQL client tools such as
`pg_dump` are not installed. Keep the startup backup enabled for real data.

For repository-level memory regression tests, configure a disposable local
Postgres instance and run:

```sh
bun run test tests/regression/db/memory.regression.test.ts
```

The unit tests do not verify production database upgrades or live provider
requests. Before upgrading an existing deployment, back up its database and
stored avatar files and test the upstream migration sequence on a restored copy.
Server settings > Memory includes an admin-only STM category editor with up to
five categories. Names use the shared slug rules, and each name plus description
must fit Discord's 1,000-character input limit. Empty slots are omitted; clearing
all slots or restoring defaults saves the standard summary category. Category
changes do not delete or migrate stored STM contents, so changing category keys
can hide older values until a later model update.

Personas > My preferences lets each member set their own nickname, prefix and
suffix for the selected persona lineage. These preferences follow the lineage
across servers. The API derives both the user and lineage from the authenticated
session and the selected server's persona list. Inherit saves null; None saves
an explicit empty prefix or suffix. Reset removes all three overrides through
the existing personal configuration operation, including user cache invalidation.
Administrators do not receive access to other members' naming preferences.

Stored STM content and advanced natural-nudge schedules use the Discord panels.
