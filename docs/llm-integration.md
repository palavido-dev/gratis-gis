# LLM integration

GratisGIS stays AGPL. Connecting a model is optional, and it is
off until an organization admin saves a provider and an API key
(or until a deploy bootstraps one from host env). The API does
not call a model before that save.

An earlier note in this file required self-hosted models only and
ruled out OpenAI and Anthropic. That decision is superseded.
Operators may connect a commercial model or a local
OpenAI-compatible server. The portal does not ship a default
provider, and it does not phone home on its own.

## Providers

| id | What it calls |
| --- | --- |
| `openai` | `https://api.openai.com/v1/chat/completions` |
| `anthropic` | `https://api.anthropic.com/v1/messages` |
| `xai` | `https://api.x.ai/v1/chat/completions` |
| `openai-compatible` | The admin's base URL, for Ollama or a proxy. Example: `http://127.0.0.1:11434/v1` |

Commercial providers always use those official hosts. A base URL
is accepted only for `openai-compatible`. Link-local and
cloud-metadata addresses are refused. A local or private address
is allowed on purpose so Ollama on the same machine, or another
container, can be used.

## What this slice does

Authenticated users who can already read an item can ask for a
**draft**. The model sees the item title, description, and
schema or field names. A draft does not include feature
geometries or row attribute values. Asking a layer, documented
below, is the separate call that sends a bounded sample of
attribute text. The draft response is structured JSON: a
suggested map filter, a short layer summary, and/or a
form-field list.

The server does not write the item. The user copies the draft.

| Method | Path | Who |
| --- | --- | --- |
| `GET` | `/api/admin/ai` | Org admin. Config only: provider, model, base URL, flags, and whether a key is saved. The key itself is never returned. |
| `PUT` | `/api/admin/ai` | Org admin. Save or replace the provider. Omit the key to keep the one already stored. Refused when AI config is locked. |
| `DELETE` | `/api/admin/ai` | Org admin. Remove the provider and the key. Refused when AI config is locked. |
| `GET` | `/api/ai/status` | Any signed-in user. `{ configured, buildDisabled, configLocked, quota }`. |
| `POST` | `/api/ai/draft` | Any signed-in user who can read the item. Body: `{ "itemId", "instruction" }`. |
| `POST` | `/api/ai/build/preview` | A contributor or admin. Body: `{ "instruction", "answers"? }`. Asks the model for a plan and returns `{ kind: "plan", plan, notes }`, or `{ kind: "questions", questions }` when the request is too open to plan (one to three questions, each with up to five suggested choices). Send the questions back as `answers` (`{ question, answer }`, at most three) to get the plan; once answers are sent the model is told not to ask again. Creates nothing. Spends one use of the AI allowance. |
| `POST` | `/api/ai/build/approve` | A contributor or admin. Body: `{ "plan" }`, the plan from a preview, edited or not. Checks it again as the caller and creates the items. A plan whose `version` differs from the current one is refused with code `ai_plan_version`. Each layer it reuses is checked by direct access, so any layer the caller can read can be reused, not only the most recent ones. No model call. |
| `POST` | `/api/ai/revise/preview` | A contributor or admin with edit access to the map. Body: `{ "itemId", "instruction" }`. Asks the model for a change to an existing map (layer style, color, 3D, camera, title) or app (tools, title) and returns `{ itemId, baseUpdatedAt, revision, changes, notes }`, where `changes` lists every change, one entry per setting per layer (title, tilt, rotation, and per layer: color, style, 3D height), with the layer's title. The list is never cut off. Changes nothing. Spends one use of the AI allowance. |
| `POST` | `/api/ai/revise/approve` | Same access. Body: `{ "itemId", "revision", "baseUpdatedAt" }`, where `baseUpdatedAt` comes from the preview and is required. The reply carries the `changes` actually written, which can differ from the preview if the data changed in between (class breaks are measured again). Reads the change again as the caller and writes it to the same map, so its id, links and shares stay. A map saved by someone else since the preview is a 409. No model call. Works on maps and on viewer and custom apps. For an app the model may add or remove tools from the fixed list (what's here, search, legend, layer list, attribute table, measure, print, basemap gallery) and rename the app. A plain viewer holds only legend, attribute table, measure and print. A custom app takes the others, placed in a free row under what is already there, so nothing is moved. Only the first page of a multi-page app is read and changed, and tools inside containers and tabs count. An app saved in an older grid is brought to the current grid first. Adding an attribute table to a custom app, and any other template, is not done from here. |
| `POST` | `/api/ai/revise/undo` | Same access. Body: `{ "itemId", "snapshotId", "baseUpdatedAt" }`, the `snapshotId` and `updatedAt` an approve returned. Puts the item back as it was before that one change: its data exactly as saved, and its title. Only a snapshot an AI change took counts, and only while nothing has saved the item since (otherwise a 409, and the change is then made by hand in the editor). The undo is itself snapshotted first. No model call, so it still works when AI build has been turned off. |
| `POST` | `/api/ai/build` | A contributor or admin. Body: `{ "instruction" }`. Plans and creates in one step, for scripts. May be disabled on the public demo. |
| `POST` | `/api/ai/features` | Any signed-in user who can read the data layer. Body: `{ "itemId", "question", "layerId"? }`. Answers from a sample of attribute text. |

Viewers and contributors cannot save a provider. API keys cannot
call `/api/admin/*` (the same `AdminGuard` as the rest of the
admin API). When nothing is saved, `/api/ai/draft` returns 409
with `code: "ai_not_configured"`. An item the caller cannot read
is a 404 from the same sharing check as `GET /api/items/:id`.

The key is encrypted with `CREDENTIAL_ENCRYPTION_KEY`, the same
AES-256-GCM cipher used for other stored credentials. The browser
never sees the key: every model call is a server-side proxy to a
fixed official host (or an admin-chosen OpenAI-compatible base).

## Configuring a key

### Normal (private) deploy

1. The API process needs `CREDENTIAL_ENCRYPTION_KEY` (32 bytes,
   base64). Generate one with
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
   if this deployment does not already have one. The same value
   has to stay stable or previously saved secrets will not decrypt.
2. Sign in as an organization admin.
3. Open **Admin → AI assistant** (`/admin/ai`).
4. Choose a provider and type the model id from that provider.
   For Ollama or another local server, choose
   OpenAI-compatible and set the base URL. If that server does
   not check a key, any non-empty placeholder still has to be
   saved: no model call runs until a secret is stored.
5. Save. Clear removes the row. Leaving the key field blank on
   a later save keeps the stored key.

### Public demo / public-testing deploy

Shared tester passwords are printed on the sign-in page, so the
Admin → AI form must not be the way the key is managed: anyone
signed in as `tester-admin` could replace or clear it. Instead:

1. Put a **dedicated, low-limit** provider project key in
   `infra/.env.prod` as `PORTAL_AI_BOOTSTRAP_API_KEY` (never commit
   that file). Prefer a cheap model via
   `PORTAL_AI_BOOTSTRAP_PROVIDER` / `PORTAL_AI_BOOTSTRAP_MODEL`
   (defaults: `openai` / `gpt-4o-mini`).
2. Keep `PORTAL_LOCK_ADMIN_TIER=1` on the demo. That also locks
   AI config save/clear and disables AI build unless you
   explicitly set `PORTAL_LOCK_AI_CONFIG=0` or
   `PORTAL_AI_DISABLE_BUILD=0`.
3. Redeploy / restart `portal-api`. On boot,
   `AiBootstrapService` encrypts the bootstrap key into
   `org_ai_provider` for `DEFAULT_ORG_SLUG` (or
   `PORTAL_AI_BOOTSTRAP_ORG_SLUG`). The nightly golden restore
   wipes the DB row; the next API boot writes it back from env,
   so the secret stays out of the golden dump.
4. Set a hard monthly budget and alert on the provider project
   itself as the backstop if app quotas fail.

Cursor / this agent cannot mint or attach a vendor API key, and
Cursor’s own models are not a drop-in provider for the portal.
You supply an OpenAI, Anthropic, xAI, or local-compatible key.

## Spend caps and hijack resistance

Before every outbound model call the API:

- Requires a signed-in user in the org that owns the key.
- Enforces item sharing (draft / ask) or `can_publish_items` (build).
- Applies Nest per-IP `@Throttle` on the AI routes.
- Applies a per-user sliding one-minute cap
  (`PORTAL_AI_USER_MINUTE_CALL_LIMIT`; default 6 under
  public-testing hardening, else 12).
- Increments shared Postgres daily counters and refuses with
  429 `ai_quota_exceeded` when the org or user day cap would be
  exceeded (`PORTAL_AI_ORG_DAILY_CALL_LIMIT` /
  `PORTAL_AI_USER_DAILY_CALL_LIMIT`; defaults 100 / 20 under
  public-testing hardening, else unlimited).
- Caps model output at 1200 tokens and keeps prompts structured
  (no free-form general chat proxy).

| Env | Effect |
| --- | --- |
| `PORTAL_LOCK_ADMIN_TIER` | Public-testing hardening; also locks AI config and disables build unless overridden. |
| `PORTAL_LOCK_AI_CONFIG` | Force lock (`1`) or unlock (`0`) Admin → AI writes. |
| `PORTAL_AI_DISABLE_BUILD` | Force disable (`1`) or allow (`0`) `POST /api/ai/build`. |
| `PORTAL_AI_ORG_DAILY_CALL_LIMIT` | Org-wide calls per UTC day (`0` = unlimited). |
| `PORTAL_AI_USER_DAILY_CALL_LIMIT` | Per-user calls per UTC day (`0` = unlimited). |
| `PORTAL_AI_USER_MINUTE_CALL_LIMIT` | Per-user calls per rolling minute (`0` = unlimited). |
| `PORTAL_AI_BOOTSTRAP_*` | Provider, model, API key, optional base URL / org slug; applied on API boot. |

## Building from a description

`POST /api/ai/build` asks the model for a plan, checks it, and
then creates the items. The model sees the titles, geometry,
field names and field types of up to 30 data layers the caller can
already read. It does not see feature rows. A plan may reuse one of those
layers by id. Any other id is refused. New layers are empty:
the builder does not invent geometries.

What a plan can set:

- **Map layer style.** One color, class breaks on a number field
  (2 to 9 classes; natural breaks, quantile or equal interval; a
  color ramp from the map editor's list), or unique values (up to
  12). The model names the field and the count. The server measures
  the break values and the values to color from the layer's rows,
  within the caller's share limits (geographic limit, own rows
  only). A layer the build creates is empty, so it keeps one color
  and the result says so.
- **3D.** Map pitch and bearing, and for a polygon layer a height
  field (meters or feet) that raises each shape.
- **App widgets.** From a fixed list: What's Here, search, legend,
  layer list, attribute table, measure, print, basemap gallery. An
  app with none of them is the plain viewer. What's Here, search,
  the layer list and the basemap gallery only exist in a custom
  app, so asking for one makes the app a custom app (and the
  measure tool cannot be added to one yet).
- **Could not do.** The plan has a `notDone` list for anything it
  could not express, and the build adds its own notes (an empty
  layer, values that do not vary, fewer classes than asked). The
  response carries both as `notDone` and the page shows them.

A style, 3D setting or app tool that names a field the layer lacks,
class breaks on a field that is not a number, a class count outside
2 to 9, or a widget, ramp, method or unit that is not in the lists
above is left out of the plan with a note (source `server`), and the
layer keeps one color. A plan that reuses a layer the caller cannot
read, or has no layer or form, is refused (502 `ai_plan_unusable`
from the model, 400 from `approve`) and nothing is created.

**Preview and approve.** The web page asks for a preview first and
shows the plan to edit. `approve` receives the plan back and reads
it like model text: the same parser, against the layers the caller
can read at that moment. The server keeps nothing between the two
calls, so there is no pending plan to expire or to leak between
people, and an edited plan can reach nothing the model could not.
Plans larger than 60,000 characters are refused. Each plan carries a
`version` (1), so a plan kept by a later feature can be read after the
shape changes.

The portal page is **Build** (`/assistant`). The Speak button uses
the browser's speech recognition and only fills the text box.
Choose **Build it** to create the items.

A viewer cannot call this endpoint. When no provider is saved
the response is 409 `ai_not_configured`, the same as drafts.
When build is disabled the response is 403 `ai_build_disabled`.

## Asking a layer

`POST /api/ai/features` answers a question about rows on a data
layer the caller can already read. The same page, **Build**
(`/assistant`), has an **Ask a layer** section. Speak fills the
question box the same way it fills a build description.

The server does not embed the layer. It searches attribute text
for a few words from the question, adds a short sample of rows
the caller can read (row scope and any geographic limit
included), and sends that attribute text to the provider.
Geometries are left out. The model may only name ids from that
sample; any other id is dropped. A layer with no readable rows
is answered without a model call.

This is a bounded sample, not a search of every row. A question
about a value that is not in the matched sample will not see
that row.

## Not in this slice

Vector embeddings are not stored, and a draft of an existing
item is still a suggestion the server does not write back.
