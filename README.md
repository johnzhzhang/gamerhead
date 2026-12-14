# GamerHeads — AI Gaming-Streamer Video Generation

**GamerHeads** turns a gameplay recording into a promo video fronted by an AI gaming streamer. You give it a game title, a store link and a call to action; it writes the script, generates the streamer's avatar (including native transparent cutouts), renders talking-head clips with Gemini Omni 1.2 Flash (with Veo 3.1 Fast as a safety net), runs automated audio/visual QC, and composites them over your gameplay footage — all inside your own Google Cloud project.

Every AI call runs server-side through Vertex AI with Application Default Credentials. **No API keys anywhere.**

---

## Table of contents

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Authentication modes](#authentication-modes)
- [Environment variables](#environment-variables)
- [The deploy script](#the-deploy-script)
- [Upgrading an existing deployment](#upgrading-an-existing-deployment)
- [Video generation models](#video-generation-models)
- [Removing the streamer's background](#removing-the-streamers-background)
- [Autopilot: batch production](#autopilot-batch-production)
- [User workflow](#user-workflow)
- [Project history](#project-history)
- [Exports and previews](#exports-and-previews)
- [Admin dashboard](#admin-dashboard)
- [Data model](#data-model)
- [HTTP API reference](#http-api-reference)
- [Local development](#local-development)
- [Project layout](#project-layout)
- [Cost notes](#cost-notes)
- [Troubleshooting](#troubleshooting)
- [Security notes](#security-notes)

---

## What it does

| Capability | Detail |
|---|---|
| **Script generation** | `gemini-4-hydrogen` (GA; switchable to `gemini-4-argon` via `SCRIPT_MODEL`) reads your gameplay video plus the project details and returns a timed shot list (start/end, duration, `sceneMood`, `vocalTone`, `facialExpression`, streamer action, dialogue) as structured JSON. Both Interactive Studio and Autopilot enforce deterministic shot planning (3–10 s default on Omni 1.2, overridable up to 15 s) and a two-sided word/syllable budget gate before rendering clips. Optional Google Search grounding pulls in real facts about the game. |
| **Avatar generation** | `gemini-nano-banana-3` (GA Dec 8, 2026; overridable via `AVATAR_MODEL`) renders the streamer at the exact aspect ratio the layout needs (~2.5× faster than 2.1 at the same 1K price), prioritizing the user's requested scene/props with an emotionally neutral default expression and strict phone-back-only / anti-UI framing. You can supply a reference image to lock the character's look. Every generated avatar is persisted to `gs://<bucket>/avatars/` and listed in the Avatar Lab so it can be reused without paying for a new generation. |
| **Clip generation** | `gemini-omni-1.2-flash` (GA, Standard PayGo, 3–15 s single-shot video with synchronized audio) animates the avatar per shot, supporting native `extend` shot continuity, same-person serious mood start frames (Nano Banana 3), and automated FFmpeg + Gemini 4 clip QC with targeted retry. The model is not user-selectable: the server retries RAI `content_blocked` with softened framing and keeps `veo-3.1-fast-generate-001` as a last-resort safety net for ≤8 s clips. Generate one take or two in parallel in the Studio, or run full batches in Autopilot. |
| **Composition** | Both Interactive Studio (`POST /api/gemini/compose-mix`) and Autopilot concatenate clips, composite picture-in-picture / stacked / streamer-only layouts with broadcast voice leveling (`dynaudnorm`) + automatic gameplay audio ducking (`sidechaincompress`), and burn subtitles in a single server-side FFmpeg pass (with browser Canvas/`MediaRecorder` kept only as a local fallback when no GCS bucket is configured). |
| **Background removal** | Optional, picture-in-picture only. Nano Banana 3 generates a native RGBA transparent PNG cutout (`imageConfig.background = "TRANSPARENT"`), stored cleanly as a transparent asset and flattened onto mathematically exact `#00FF00` right before video generation. Compositing uses supersampled soft-matte Gaussian keying with bottom-flush placement at the standard 10% PiP box area, backed by per-clip 3-point green-screen QC (`green_screen_broken`). |
| **Burned-in subtitles** | Optional. Built from the script dialogue and burned by FFmpeg onto the full frame. Type is sized to the width, each shot's line is split into consecutive captions of one line (two at most), and captions stay at the bottom without covering the streamer — in the band beside a bottom picture-in-picture box (type shrinks there on portrait so lines stay single), above a full-width stacked slot. Same layout in the wizard and Autopilot (`lib/subtitles.js`). |
| **Preview before download** | Every export can be played inline in the browser before you keep it. |
| **Durable output** | Clips land in `gs://<bucket>/videos/`, finished renders in `gs://<bucket>/exports/YYYY/MM/`. |
| **Project history** | The whole working set — including the avatar image and every generated clip — is autosaved server-side per user, so a reload or a lost session does not mean re-typing and re-generating. |
| **Admin dashboard** | Usage scorecards, per-model trend chart, activity log with CSV export and authenticated file download. Restricted to `ADMIN_USERS`. |
| **Autopilot** | Optional. One form, one confirmation of the streamer image, then up to 10 finished videos produced unattended and delivered as download links. Off by default. |
| **Three auth modes** | Cloud Run native IAP, Google Sign-In via GIS, or fixed username/password. |

---

## How it works

```
Browser (React 19 + Vite)
   │
   │  same-origin /api/*  — never talks to Google AI directly
   │  (large gameplay files PUT directly to GCS via v4 signed URL)
   ▼
Cloud Run (Node 20 + Express + FFmpeg)
   ├─ Vertex AI  ──►  Gemini 4 (script & QC) · Nano Banana 3 (avatar & mood frames)
   │                  · Omni 1.2 Flash (clips & extend) · Veo 3.1 (≤8 s safety net)
   ├─ Cloud Storage ─►  gs://<bucket>/videos/ · frames/ · avatars/ · exports/YYYY/MM/
   └─ Firestore in Datastore mode ─►  GenerationLog · Project · VideoJob · AutopilotJob
```

Two deliberate architectural choices:

**All AI traffic is server-side.** The browser only ever calls `/api/*` on the same origin. The container authenticates to Vertex AI with the Compute Service Account via ADC, so there is no key to leak and nothing to rotate.

**Unified server-side FFmpeg composition.** Both Interactive Studio (`POST /api/media/gameplay-upload-url` → `POST /api/gemini/compose-mix`) and Autopilot upload gameplay footage directly to Cloud Storage via a v4 signed URL (sidestepping Cloud Run's 32 MiB request body cap) and run concatenation, picture-in-picture / stacked / cutout compositing, audio mixing, and subtitle burn-in in a single deterministic FFmpeg pass inside the container. This avoids browser `AudioContext.resume()` deadlocks and background-tab throttling. A browser Canvas/`MediaRecorder` compositor remains as an automatic fallback for local development without a GCS bucket.

---

## Quick start

### Prerequisites

1. **gcloud CLI**, installed and authenticated:
   ```bash
   gcloud auth login
   gcloud config set project YOUR_PROJECT_ID
   ```
2. **A GCP project with billing enabled** — Cloud Run requires it.
3. **Permissions** for the account running the script. Owner is simplest; the minimum set is listed in [DEPLOYMENT.md](DEPLOYMENT.md#二执行部署所需的操作者权限).
4. **Network access to Google Cloud APIs** from wherever you run the script.

### Deploy

```bash
chmod +x deploy.sh
./deploy.sh
```

Pick **1) 全新部署 / Fresh deployment**, accept the defaults, and choose auth option **3 (Cloud Run native IAP)** unless you have a reason not to. Roughly 5 minutes, most of it Cloud Build.

The script creates the Firestore database and the GCS bucket, binds every IAM role the runtime needs, builds from source, and prints the service URL.

---

## Authentication modes

| | **3. Cloud Run IAP** (recommended) | **1. Google Sign-In (GIS)** | **2. Fixed username/password** |
|---|---|---|---|
| Login experience | Redirect to `accounts.google.com` before the app loads | In-app Google button | Browser Basic-Auth dialog |
| Manual setup | None | **OAuth Client ID must be created by hand in the Console** | None |
| Access control | IAM role `roles/iap.httpsResourceAccessor` | `AUTHORIZED_USERS` env var | `BASIC_AUTH_USERS` env var |
| Cloud Run flags | `--iap`, no `--allow-unauthenticated` | `--allow-unauthenticated` | `--allow-unauthenticated` |
| Identity seen by the app | `x-goog-authenticated-user-email` header | Verified Google ID token | The login name |
| Supports groups / domains | Yes (`group:`, `domain:`) | No (email list only) | No |

**Why IAP is the default.** A Web OAuth 2.0 Client ID for GIS can only be created in the Cloud Console — there is no API for it. The IAP OAuth Admin API was shut down on 2026-03-19, and the clients it produced had no authorized JavaScript origins, so GIS could not use them anyway. IAP needs none of that: `gcloud run deploy --iap` plus an IAM binding and you are done.

> ⚠️ **Never re-run Mode 1 with option 1 or 2 on a service that is already behind IAP.** Those paths pass `--allow-unauthenticated`, which grants `run.invoker` to `allUsers` and lets traffic reach the container without passing IAP. To ship code changes use Mode 2, which never touches the auth configuration.

### Granting access under IAP

```bash
./deploy.sh   # → 3 → 1) users allowed to sign in
```

or directly:

```bash
gcloud beta iap web add-iam-policy-binding \
  --resource-type=cloud-run --service=gamerheads --region=us-central1 \
  --member="user:someone@example.com" \
  --role="roles/iap.httpsResourceAccessor"
```

`user:` / `group:` / `domain:` / `serviceAccount:` prefixes all work; a bare email is treated as `user:`. Changes take effect within about a minute.

---

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `GOOGLE_CLOUD_PROJECT` | yes | GCP project ID. `GCLOUD_PROJECT` and `GCP_PROJECT_ID` are accepted as fallbacks. |
| `GCP_LOCATION` | yes | Vertex AI region. Defaults to `us-central1`; Veo is only available there. |
| `DATASTORE_DATABASE` | yes | Firestore-in-Datastore-mode database ID. Defaults to `gamerhead`. |
| `GCS_BUCKET_NAME` | yes | Bucket for clips and exports. Without it clips are returned inline as base64 and nothing is persisted. |
| `ADMIN_USERS` | no | Comma-separated allowlist for the Admin dashboard. Falls back to `AUTHORIZED_USERS`; **if both are empty `/api/admin/*` is disabled for everyone.** |
| `GOOGLE_CLIENT_ID` | conditional | Setting it switches the app into GIS mode. |
| `AUTHORIZED_USERS` | no | GIS mode email allowlist. Empty means anyone who clears the consent screen gets in. |
| `AUTHORIZED_DOMAIN` | no | GIS mode single-domain restriction, e.g. `example.com`. |
| `BASIC_AUTH_USERS` | conditional | `user:pass,user2:pass2`. Setting it switches the app into Basic-Auth mode. |
| `SCRIPT_MODEL` | no | Overrides the script / shot-list model. Defaults to `gemini-4-hydrogen` (GA; switchable to `gemini-4-argon` for 12-month GA stability). Uses `thinkingConfig.thinkingLevel: 'MEDIUM'` for scripts and `'LOW'` for dialogue tightening. Must support system instructions, structured output, Google Search grounding and video input on the `global` endpoint. |
| `AVATAR_MODEL` | no | Overrides the avatar image model. Defaults to `gemini-nano-banana-3` (GA, `thinkingLevel: MEDIUM`). Also accepts `gemini-nano-banana-2.1` / `gemini-3.1-flash-image` / `gemini-3-pro-image`. |
| `VIDEO_MODEL` | no | Primary clip-generation model. Defaults to `gemini-omni-1.2-flash` (GA, 3–15 s). Any id starting with `veo-` routes to the Veo API instead of the Interactions API. |
| `VIDEO_MODEL_FALLBACK` | no | Optional secondary Omni model used when the primary returns a quota 429. Empty by default. |
| `VIDEO_MODEL_LAST_RESORT` | no | Safety-net model used for ≤8 s clips when Omni is unavailable or repeatedly `content_blocked`. Defaults to `veo-3.1-fast-generate-001`; set to empty to disable the net. |
| `VIDEO_BLOCK_RETRIES` | no | How many times to retry Omni on a `content_blocked` result (softening framing on retry) before falling through to Veo (≤8 s only). Defaults to `2`. |
| `VIDEO_RESOLUTION` | no | Gemini Omni output resolution: `360p` / `720p` / `1080p` / `4k`. Defaults to `720p`. |
| `AUTOPILOT_ENABLED` | no | Set to `1` to expose Autopilot. Unset means every `/api/autopilot/*` route returns 404 and the tab is hidden. |
| `AUTOPILOT_MAX_BATCH` | no | Videos per batch. Defaults to `10`. |
| `AUTOPILOT_CONCURRENCY` | no | Clips generated in parallel, per instance. Defaults to `8`. See [Measured batch times](#measured-batch-times). |
| `AUTOPILOT_COMPOSE_CONCURRENCY` | no | Parallel ffmpeg composites. Defaults to `2`; bounded by container CPU. |
| `AUTOPILOT_MAX_CLIPS_PER_JOB` | no | Cost breaker: refuses a job that would need more clips than this. Defaults to `60`. |
| `AUTOPILOT_MAX_CLIP_SECONDS` | no | Maximum duration of one planned Autopilot shot (4–15 s, capped by `VIDEO_MODEL`). Defaults to `10` on Omni 1.2 (empirical sweet spot for verbatim zero-repeat speech: 15 s → `[8, 7]`, 30 s → `[10, 10, 10]`, 60 s → `6×10 s`). |
| `AUTOPILOT_QC_ENABLED` | no | Automated clip-level QC gate (FFmpeg audio tail/stall inspection + 3-point green-screen integrity check in cutout mode + Gemini 4 Hydrogen `LOW` thinking multimodal audit with targeted single-clip retry). Defaults to `1` (enabled); set to `0` to disable. |
| `AUTOPILOT_QC_MAX_RETRIES` | no | Maximum targeted single-clip retries when QC flags a defect (0–2; alias `AUTOPILOT_QC_RETRIES`). Defaults to `1`. If all attempts still have a defect, the cleanest take is kept and flagged `⚠ Review` in the UI. |
| `AUTOPILOT_CONTINUITY_ENABLED` | no | Defaults to `1` on Gemini Omni 1.2 (`0` to default to parallel clips). Chains multi-shot clips sequentially via native Omni 1.2 `extend` + frame-accurate tail slicing so pose, phone grip, and voice stay seamless across cuts. Toggleable per batch in the Autopilot UI. |
| `AUTOPILOT_MOOD_STARTFRAME_ENABLED` | no | Defaults to `1` (`0` to disable). For dramatic/crisis/urgent footage, automatically generates one shared concerned/serious start frame from the approved avatar via Nano Banana 3 so frame 0 never opens with a smile. |
| `IAP_JWT_AUDIENCE` | no | Optional Cloud Run IAP JWT audience (`/projects/<PROJECT_NUMBER>/global/backendServices/<BACKEND_ID>` or Cloud Run IAP audience). When set, cryptographically verifies `x-goog-iap-jwt-assertion` with Google IAP public keys instead of trusting header extraction alone. |
| `AUTOPILOT_VEO_CLIP_BUDGET` | no | How many clips of one batch may fall through to pay-as-you-go Veo (for ≤8 s clips). Defaults to 25% of the batch, minimum 4. |
| `AUTOPILOT_UPLOAD_MAX_BYTES` | no | Gameplay upload ceiling. Defaults to 250 MB. |
| `GREENSCREEN_RETRIES` | no | Re-rolls allowed when a cutout avatar or mood start frame comes back without a usable transparent background (Nano Banana 3) or green screen (legacy models). Defaults to `2`. |
| `CUTOUT_EDGE_CHOKE` | no | Isotropic Gaussian matte choke strength (`0`–`6`) applied at supersampled resolution during soft-matte keying (`gblur` + `lut`) to remove dark edge halo without jagged erosion. Defaults to `3`; `0` keeps pure anti-alias feathering (`sigma=0.60`) with zero inward shrink. |
| `PORT` | no | Defaults to `8080`. |
| `NODE_ENV` | no | Anything other than `development` means production (static `dist/`). `development` mounts Vite middleware. |

Image uploads have their own fixed ceiling of 12 MB (PNG / JPEG / WebP).

Auth mode is decided by precedence: `BASIC_AUTH_USERS` → `GOOGLE_CLIENT_ID` → IAP headers → no protection.

### Editing variables on a live service

`--env-vars-file` **removes every existing variable** before writing the file's contents. Anything not in the file is silently lost — this is exactly how an earlier version of `deploy.sh` dropped `ADMIN_USERS` and quietly downgraded admin access to "everyone who can sign in". Always update one key at a time:

```bash
# ^#^ switches the list delimiter from ',' to '#' so commas inside the value survive
gcloud run services update gamerheads --region=us-central1 \
  --update-env-vars="^#^AUTHORIZED_USERS=a@x.com,b@y.com"

gcloud run services update gamerheads --region=us-central1 \
  --remove-env-vars=ADMIN_USERS
```

---

## The deploy script

`deploy.sh` is bilingual (Chinese/English) and has three modes.

### Mode 1 — Fresh deployment

1. Verifies billing is enabled.
2. Enables Cloud Build, Cloud Run, Artifact Registry, Firestore, Vertex AI, Cloud Storage — plus IAP if you pick that auth mode.
3. Creates the Firestore database in **Datastore mode** if missing. (The `@google-cloud/datastore` client cannot talk to a Native-mode database, so this must not be a Native DB.)
4. Creates the GCS bucket if missing.
5. Asks for the auth mode and, for IAP/GIS, the list of people allowed in.
6. Asks for `ADMIN_USERS`.
7. Binds IAM roles — see below.
8. Builds from source with Cloud Build and deploys, with `--iap` or `--allow-unauthenticated` depending on the auth mode.
9. For IAP, binds `roles/iap.httpsResourceAccessor` to each address you listed.

Roles granted to the **Compute Service Account** (`PROJECT_NUMBER-compute@developer.gserviceaccount.com`):

| Role | Why |
|---|---|
| `roles/aiplatform.user` | Call Gemini 4, Nano Banana 3, Omni 1.2 and Veo |
| `roles/datastore.user` | Read/write activity logs and project history |
| `roles/storage.objectAdmin` (project + bucket) | Read/write clips and exports |
| `roles/iam.serviceAccountTokenCreator` | Sign GCS URLs for downloads and previews |
| `roles/logging.logWriter`, `roles/monitoring.metricWriter`, `roles/cloudtrace.agent` | Observability |
| `roles/cloudtranslate.user` | Reserved for translation features |

The **Cloud Build Service Account** gets `roles/artifactregistry.writer`.

### Mode 2 — Update code

Rebuilds and redeploys from local source. Touches nothing else: environment variables, IAM, and the IAP setting all carry over (the script deliberately passes neither `--iap` nor `--no-iap`). The confirmation screen shows the current IAP state so you can see what is being preserved.

### Mode 3 — Manage service configuration

Detects the service's auth mode and adapts. Two things to manage:

| Choice | Effect |
|---|---|
| **1) Users allowed to sign in** | IAP → IAM bindings · GIS → `AUTHORIZED_USERS` · Basic → prints the manual command · unprotected → warns you |
| **2) Admins** | `ADMIN_USERS`, identical in every mode |
| **3) Autopilot** | Enable / disable / view batch production — see below |
| **4) Runtime prerequisites** | Checks the APIs and IAM roles the running service needs, and offers to fix what is missing — see below |

Only ever uses `--update-env-vars` / `--remove-env-vars`, so unrelated variables are left alone.

### Mode 3, option 4 — Check runtime prerequisites

A missing API or IAM role does not fail a deployment. It surfaces much later, in
someone's browser, as an error that points nowhere near the deploy that caused it —
`Permission iam.serviceAccounts.signBlob denied` on the first Autopilot upload being
the worst example. This option closes that gap.

It resolves the service's **actual** runtime identity rather than assuming the default
compute service account — if the service runs as a custom account, granting roles to
the compute account does nothing — then reports on:

| | Needed for |
|---|---|
| `run`, `storage`, `firestore`, `aiplatform` APIs | the app at all |
| `iamcredentials` API | **signed URLs**: gameplay upload, download links, previews |
| `roles/aiplatform.user` | Gemini 4, Nano Banana 3, Omni 1.2 and Veo |
| `roles/datastore.user` | project history and job state |
| `roles/storage.objectAdmin` | bucket objects |
| `roles/iam.serviceAccountTokenCreator` | **`signBlob`**, which is what signs the URLs |

Anything missing can be fixed in place; declining prints copy-pasteable commands for
an administrator instead. `roles/iam.serviceAccountTokenCreator` is bound on the
service account itself rather than at project level, so it can only sign for itself.

A role already granted at either scope counts, and `roles/owner` / `roles/editor` are
honoured as implying the rest — otherwise the check would cry wolf on a project that
is actually fine.

The same check runs automatically when Autopilot is enabled, because that is the
feature which cannot work without URL signing.

**Why signing needs a role at all.** The app holds no private key anywhere by design,
so the storage client cannot sign a v4 URL locally; it calls the IAM Credentials API
to have the service account sign for itself. That is also why `iamcredentials` has to
be enabled — it was missing from mode 1's API list for a long time, and every fresh
project hit it.

### Mode 3, option 3 — Configure Autopilot

Autopilot lives inside mode 3 rather than as a top-level mode: the main menu should
not grow a row for every feature. (`4` still works as an alias and jumps straight
here, so older habits and scripts keep working.)

Enables or disables batch production on an existing service. Enabling:

- writes `AUTOPILOT_ENABLED` and the batch limits
- sets `--min-instances=1 --no-cpu-throttling` so a batch continues after the
  user closes the tab (this is what makes an idle service cost money; option 2
  reverses it)
- configures the bucket **CORS** rule needed for direct uploads, covering both
  Cloud Run host forms, and reads it back to confirm
- optionally creates a Cloud Scheduler job that calls `/api/autopilot/resume`
  every five minutes to pick up batches stalled by a recycled instance

Disabling removes the variables and returns `min-instances` to 0. Existing jobs
and videos are left in place.

This changes configuration only. If the tab does not appear afterwards, the
running image predates the feature — run mode 2 first.

Mode 1 also offers Autopilot as a single optional question, defaulting to **no**,
so pressing Enter yields exactly the pre-Autopilot deployment.

An unrecognised menu choice now exits with an error instead of falling through to a
fresh deployment. That fall-through was a real hazard: mode 1 rewrites the auth
configuration, which is far too much to trigger with a typo.

### Running it non-interactively

Every non-interactive `gcloud`/`gsutil` call is invoked with `</dev/null`, because `gcloud` will otherwise consume the piped stdin and the following `read` hits EOF (which, under `set -e`, kills the script). So feeding answers from a file works:

```bash
# --lang skips the language question entirely, so the input is just the answers
./deploy.sh --lang=zh <<< $'2\ny\ngamerheads\nus-central1\ny\n'
```

The language is asked once and then remembered in `.deploy-lang` (gitignored), so
it does not reappear on later runs. `--lang=zh|en` or `GH_DEPLOY_LANG` override it
and are the right choice for automation. Without either, a piped run still consumes
one line for the language, which keeps older pipelines working.

---

## Upgrading an existing deployment

Upgrading is **mode 2, and nothing else is required**. It rebuilds the image from
your local source and leaves the rest of the service exactly as it was —
environment variables, authentication mode, IAP, `min-instances` and IAM are all
carried over, because mode 2 deliberately passes neither `--iap` nor `--no-iap`
and never uses `--env-vars-file`.

```bash
git pull
./deploy.sh --lang=en <<< $'2\ny\nYOUR_SERVICE\nYOUR_REGION\ny\n'
# or just ./deploy.sh and pick 2
```

New features ship switched **off**. A deployment that upgrades and stops there
behaves as before for Autopilot: `/api/autopilot/*` returns 404 and no Autopilot tab
appears, because the code checks `AUTOPILOT_ENABLED` at runtime rather than
assuming the feature is wanted.

> **Notes when upgrading from pre-v1.6 releases:**
> - **Remove old pinned model env vars if present.** Because mode 2 preserves every existing variable, an older deployment that explicitly pinned `SCRIPT_MODEL`, `AVATAR_MODEL`, or `VIDEO_MODEL` will keep using those old IDs until you remove them (`gcloud run services update YOUR_SERVICE --region=YOUR_REGION --remove-env-vars="SCRIPT_MODEL,AVATAR_MODEL,VIDEO_MODEL,VIDEO_MODEL_FALLBACK"`).
> - **Server-side Studio Full Mix uses the same signed PUT upload path as Autopilot.** Ensure `iamcredentials` API + `roles/iam.serviceAccountTokenCreator` (`./deploy.sh` → `3` → `4`) and a bucket CORS rule allowing `PUT` from your Cloud Run origin are in place, even if you leave Autopilot disabled.

### Turning Autopilot on afterwards

```bash
./deploy.sh        # → 3 (manage service configuration) → 3 (Autopilot) → 1 (enable)
```

That step is separate from the code upgrade on purpose, because enabling does
things a code deploy must not do on its own:

| It changes | Why it cannot be skipped |
|---|---|
| `AUTOPILOT_ENABLED` + the batch limits | Without them every Autopilot route stays 404 |
| A **CORS rule on the bucket** | Gameplay is uploaded straight to Cloud Storage. With no CORS rule the upload fails in the browser with an opaque error and leaves no server-side trace. The app cannot add the rule itself: the runtime service account holds `roles/storage.objectAdmin`, which does not include `storage.buckets.update`. Both `run.app` host forms are written, domain mappings are detected automatically, and anything else — a custom domain or a load balancer in front of the service — has to be supplied when asked, because the browser's `Origin` must match the rule exactly |
| `--min-instances=1 --no-cpu-throttling` | Cloud Run throttles CPU outside requests, so without a warm instance a batch only advances while a tab is open. This is the one setting that costs money while idle; option 2 reverses it |

Nothing about an older deployment blocks this. Firestore in Datastore mode is
schemaless, so the new `AutopilotJob` kind needs no migration and no index — a
database created before Autopilot existed accepts the first job as-is.

### How far back an upgrade reaches

Verified again from the oldest release that mode 2 can upgrade: `659708f`
(2026-04-03, the first Vertex AI / signed-URL version). A service was deployed with
*that* commit's own `deploy.sh` — Basic auth, `--allow-unauthenticated`, five env
vars, no Autopilot — and then upgraded with the current script's mode 2:

| | Before | After mode 2 |
|---|---|---|
| Config | 5 env vars, 2 vCPU, `max-instances=10` | identical — only the image changed |
| Access | `allUsers` invoker (Basic auth in-app) | unchanged |
| `/api/me`, `/api/projects` | 404 (did not exist) | 200, project history reads and writes |
| Admin | 404 | 403 — correctly closed, no `ADMIN_USERS` set |
| Signed URLs | — | issued |
| Autopilot | absent | still off (404) until enabled |

Then mode 3 → Autopilot → enable on that same service: the prerequisite check passed,
CORS was written, a 15 s gameplay file was PUT straight to the bucket (200), and the
job stopped at the confirmation gate through three `tick`s.

What this does **not** cover, because those releases cannot be reached by mode 2:

- **Before 2026-04-03** (`GEMINI_API_KEY` era): the old script had no mode 2, and the
  service has no `GCS_BUCKET_NAME` or `DATASTORE_DATABASE`. Run mode 1 instead. The
  old API key is ignored by the current code, so it can be removed afterwards.
- **A project where mode 1 ran before `iamcredentials` was added** (every deployment
  before 2026-10-26): mode 2 deliberately does not touch APIs or IAM. Run mode 3 → 4
  once after upgrading; it reports and offers to fix the missing API.

One fix came out of this test. Enabling Autopilot used to *replace* the bucket's CORS
rule with this service's two origins. With two services on one bucket — exactly the
test setup — that removed the other service's origins and would have broken its
uploads. Existing origins are now kept and this service's are added.

### Upgrading to multi-recording batches and Gemini 3.8

Verified from `ab35fd3` (the release before multi-recording support): deployed with
that commit's own `deploy.sh`, Autopilot enabled on it, one batch finished and a
second left at the confirmation gate, then upgraded with mode 2.

| | Result |
|---|---|
| Config | identical apart from the image, including `AUTOPILOT_CONCURRENCY=4` |
| Script model | `gemini-3.8-flash`, no variable to set |
| Finished batch from before | still listed and readable, download links re-signed |
| Batch left at the gate | confirmed after the upgrade and finished (2 videos) |
| New multi-recording batch | 15 s + 30 s recordings, one with its own call to action, both delivered |

The new clip-concurrency default of 8 applies only to services that never had the
variable written. One that enabled Autopilot earlier keeps the value it was given —
4 on older releases — because mode 2 never touches configuration. To move it to 8,
run mode 3 → Autopilot → enable and accept the default; only that variable changes.

### The upgrade path, verified end to end

Checked against a service deployed from the pre-Autopilot commit with the *old*
`deploy.sh`, then upgraded and switched on:

| Stage | Observed |
|---|---|
| Before upgrade | 5 env vars · no bucket CORS · `min-instances` unset · every `/api/autopilot/*` → 404 |
| After mode 2 | still 5 env vars, no `AUTOPILOT_*` invented · CORS still absent · IAP still on · no `allUsers` · Autopilot routes still 404 · `/api/health` and `/api/me` fine · new bundle shipped but shows the "not enabled" fallback |
| After enabling | original 5 vars kept, 4 added · CORS created with both Cloud Run host forms · `min-instances=1`, CPU always on · IAP untouched |
| Then, on that upgraded service | 250 MB-capable signed upload returned 200 and the object landed · image upload 200 · a job was created and stopped at the confirmation gate · three consecutive `tick` calls refused to advance it · the batch list read back from the pre-existing database |
| After disabling | back to 5 vars · `min-instances` unset · CPU throttled again · routes 404 · existing jobs and videos still in Datastore and the bucket |

If the Autopilot tab does not appear after enabling, the running image predates
the feature — run mode 2 first. Mode 3 only changes configuration.

> ⚠️ Do not "upgrade" by re-running mode 1. It rewrites the authentication
> configuration, and picking option 1 or 2 there passes
> `--allow-unauthenticated`, which lets traffic reach the container without
> passing IAP.

---

## Video generation models

Clips are generated with **`gemini-omni-1.2-flash`** (GA, Standard PayGo, 3–15 s
single-shot video with synchronized audio), with Veo 3.1 Fast kept as a last-resort
safety net for ≤8 s clips — see [Model chain](#model-chain). The choice is made
server-side; users do not pick a model. Gemini Omni is served by the Interactions
API, which is not a drop-in swap for Veo:

| | **Gemini Omni 1.2 Flash** (primary, GA) | **Veo 3.1 Fast** (last resort, ≤8 s only) |
|---|---|---|
| API | Interactions API: `POST .../locations/global/interactions` | `predictLongRunning` + `fetchPredictOperation` |
| Region | `global` only — there is no regional host | `us-central1` only |
| Start frame | Cloud Storage `uri` (the app stages it under `frames/`) | inline base64 |
| Duration | string `"3s"`–`"15s"` | integer 4 / 6 / 8 |
| Resolution | `360p` / `720p` (default) / `1080p` / `4k` | `720p` / `1080p` |
| System instructions | **not supported** | supported |
| Output location | `steps[]` → `model_output` step → `video` content item | `response.videos[]` |
| Handle returned to the client | interaction id | long-running-operation name |
| Consumption | GA Standard PayGo & Provisioned Throughput | pay-as-you-go |

`/api/gemini/video-operation` tells the two apart by whether the handle contains
`/operations/`, so both paths coexist behind one opaque handle.

### Model chain

The model is **not a user-facing choice** — the Studio shows which one is in use
and nothing more. Every fallback happens server-side, so the whole chain is
invisible to the user. The server walks it per request:

1. `VIDEO_MODEL` (default `gemini-omni-1.2-flash`) — primary GA model (3–15 s)
2. `VIDEO_MODEL_FALLBACK` (default empty) — optional secondary Omni model if configured
3. `VIDEO_MODEL_LAST_RESORT` (default `veo-3.1-fast-generate-001`) — used for ≤8 s
   clips when Omni is out of quota or repeatedly `content_blocked`. Clips longer
   than 8 s stay on Omni 1.2 (retrying with softened framing) so Veo is never
   called with an unsupported duration. Set the variable to empty to disable.

The response reports which model actually ran (`model`) and whether the Veo net
fired (`fallback: true`); the client does not need to care, because the polling
endpoint routes on the handle shape.

### Content-safety blocks

Gemini Omni applies a Responsible AI filter to its *output*, and rejects
photorealistic people non-deterministically — a real hazard for an app whose
premise is a photorealistic streamer. Because the block only surfaces at poll
time (when the request no longer holds the prompt or start frame), the
generation context is persisted to a Datastore `VideoJob` entity keyed by the
handle. On a `content_blocked` result the poll endpoint resubmits automatically:
retry Omni up to `VIDEO_BLOCK_RETRIES` times (the filter is non-deterministic, so
a plain retry often passes), then fall through to `VIDEO_MODEL_LAST_RESORT`
(Veo, which honours `personGeneration: allow_adult`). It hands the client a new
handle to poll, so the whole recovery is invisible. Omni itself cannot relax the
filter — its Interactions API returns `Omni does not support safety settings`.

The retry uses Datastore because Cloud Run is multi-instance and a poll may land
on a different instance than the one that started the job.

### Two gotchas found against the live API

**`background` goes at the top level.** The documentation shows it inside
`input[0]`; the API rejects that:

```
400 invalid_request: Unknown parameter 'background' at 'input[0]'
```

**Retrieval is a GET, not a POST.** The docs show `POST .../interactions/{id}`
to fetch a finished interaction; that returns 404. `GET` returns it.

**Omni 1.1 needs quota.** `gemini-omni-flash-preview` has fixed quota by default,
but `gemini-omni-1.1-flash-preview` returns a persistent (not transient) 429
until quota is granted for the base model:

```
429 too_many_requests: Quota exceeded for
aiplatform.googleapis.com/global_generate_content_requests_per_minute_per_project_per_base_model
with base model: gemini-omni-1.1-flash-preview
```

The server turns that into an actionable message and points at the Veo fallback
rather than surfacing a raw quota error.

---

## Removing the streamer's background

Optional and off by default. A checkbox on the Avatar tab (and in the Autopilot
brief) turns the streamer into a cutout: no webcam frame, just the person over
your gameplay.

### Why it works the way it does

**Native transparent cutout for avatars, mathematically flat `#00FF00` for video.** Nano Banana 3 (`gemini-nano-banana-3`) natively supports genuine RGBA transparent PNG generation via `imageConfig.background = "TRANSPARENT"` (called directly on the Vertex AI global REST endpoint because `@google/genai@1.33.0` strips `imageConfig.background`). Both the initial avatar and any serious mood start frame are therefore generated and stored as crisp transparent RGBA PNGs (`colorType 6`, `pix_fmt=rgba`) — zero room background, zero green bounce light on skin or hair, and clean checkerboard previews in the UI.

Video models (`gemini-omni-1.2-flash` and `veo-3.1-fast-generate-001`), however, output h264 `yuv420p` without an alpha channel, and feeding a raw transparent PNG directly into Omni turns transparent pixels into noisy white-speckled black. Right before video generation, `prepareCutoutStartFrame` (`lib/compose.js`) therefore detects any transparent PNG (including user-uploaded transparent cutouts!) and composites it in one lossless RGB FFmpeg pass (`overlay=0:0:format=rgb,format=rgb24`, ~0.3 s) onto mathematically exact `#00FF00` (`rgb(0,255,0)`). Omni 1.2 preserves that exact `#00FF00` field across the clip with zero gradient, zero green spill, and zero dark contour, while the user's saved avatar stays a clean transparent PNG.

Legacy non-Nano-Banana-3 image models (when `AVATAR_MODEL` is overridden) automatically fall back to generating directly on a `#00FF00` green screen.

**Scale-invariant soft-matte ratio keying (not hard colour matching or binary erosion).** Even when a video model subtly shifts lighting or a legacy image model generates a non-flat green backdrop, `chromakey` distance to a single RGB value leaves shadowed corners behind. Validation (`measureGreenScreen` / `measureClipGreenScreen`) therefore uses a scale-invariant ratio test (`g > 1.5 × max(r, b)` above brightness floor `28`), while the compositor itself computes a **continuous soft alpha ramp (`1.07..1.45`)** at native 720p (capped at 2× PiP for 4K sources), applies full-resolution green `despill` and isotropic Gaussian matte feather/choke (`CUTOUT_EDGE_CHOKE`, default `3`; `0` keeps pure anti-alias feathering with zero inward shrink), and downscales RGBA to the PiP box with Lanczos filtering for 2× supersampled anti-aliasing — eliminating the jagged staircase edges produced by hard binary keying + square erosion at PiP size.

**Sampling a key colour from the corners does not work.** With head-and-shoulders framing the subject fills the bottom of the frame, so the bottom corners are not background — and in some generations the head fills the top. No fixed region is reliably background, which is why nothing is sampled: the ratio test needs no reference colour.

### The validation gate

Before a cutout avatar or mood start frame is stored or shown, it is measured server-side (`validateCutoutImage`):

- **Nano Banana 3 (`background: "TRANSPARENT"`)**: verifies that the output is a real RGBA PNG (`colorType 4` or `6`) with at least 20% transparent pixels (`alpha < 128`).
- **Legacy image models**: verifies that at least 25% of pixels (`MIN_GREEN_FRACTION = 0.25`) read as chroma-key green.

If a render falls below threshold it is automatically re-rolled (`GREENSCREEN_RETRIES`, default 2). If every attempt falls short the best candidate is returned with a visible warning rather than failing silently.

In addition, every rendered clip in cutout mode runs a fast **3-point green-screen integrity check** (`measureClipGreenScreen`: start, midpoint, near-end, `<150 ms`, `$0`) inside `runClipQc`. If a single clip drifts away from a clean green backdrop (`green_screen_broken`), QC immediately retries that shot with reinforced `#00FF00` backdrop instructions instead of breaking the final composite.

### Where it applies

| Layout | Background removal |
|---|---|
| `classic-pip` | Available. The rounded corners, white stroke and drop shadow are dropped — a keyed person inside a webcam frame defeats the point. Keeps the standard 10% box area and sits flush on the bottom edge for `bottom-left` / `bottom-right` so the streamer rises naturally from the bottom of the frame |
| `stacked` | Not offered: the streamer fills its whole slot, so keying would leave a hole |
| `streamer-only` | Not offered: there is no gameplay to sit on |

The flag is dropped server-side for the layouts where it cannot work, rather than silently honoured into a broken video.

### Unified FFmpeg compositing (with browser fallback)

Both Interactive Studio (`POST /api/gemini/compose-mix`) and Autopilot composite through the same server-side FFmpeg engine (`lib/compose.js`), guaranteeing identical supersampled soft-matte cutout edges, bottom-flush framing, broadcast voice leveling (`dynaudnorm`), and automatic gameplay audio ducking (`sidechaincompress`) across both workflows. The browser Canvas fallback (`utils/videoUtils.ts`, used only in local development without GCS) implements matching soft-matte ratio feathering, despill, and bottom-flush placement.

When the streamer clip ends before the gameplay, its last frame is held — in both modes and both compositors — rather than blanking the slot. Scripts are planned to match the gameplay length in 3–10 s shots (up to 15 s on Omni 1.2, or 4/6/8 s on Veo), so any fractional tail is held smoothly.

### Known limits

- **Green clothing or hair gets cut away.** The prompt forbids it and the negative
  prompt reinforces it, but automatic validation cannot tell "the shirt was keyed
  through" from "the background was keyed correctly". This one relies on the
  prompt and on the user looking at the confirmation image.
- **Ultra-fine stray hairs.** Hair edges are smoothly feathered by 2× supersampled
  soft-matte keying, though single-pixel stray hairs remain bounded by the source
  video's `yuv420p` 4:2:0 chroma subsampling.

## Autopilot: batch production

Optional and off by default. The three-step wizard is unchanged; Autopilot is a
separate tab that only appears when the server has `AUTOPILOT_ENABLED` set.

Where the wizard asks for a decision at every step, Autopilot asks once:

```
fill one form → ⏸ confirm the streamer image → N finished videos, as download links
```

Script, shot list, clips, concatenation, subtitles and compositing all run
server-side without further input.

### The one place a human is required

The streamer image is confirmed before anything else runs. That is not merely a
preview:

| Why | Detail |
|---|---|
| **Cost** | The streamer appears in every video in the batch. A wrong image wastes the whole run — roughly 40 clip generations for 10 videos. Crossing the gate is what authorises that spend, so the console states the clip count on the confirm button. |
| **Not reproducible** | Image generation is non-deterministic; regenerating never returns the same person (the same reason the Studio keeps an avatar history). Settling it first is the only reliable order. |
| **Amortised** | One confirmation unlocks the whole batch. |

At the gate you can regenerate (with an edited description or a reference image),
upload your own streamer image, or cancel. Regenerating is cheap and unlimited —
only images have been produced at that point.

### Where the streamer comes from

Three routes, and **all images are uploaded** — the API never asks anyone to
supply a `gs://` URI by hand:

| Route | How | When it helps |
|---|---|---|
| **Describe it** | `avatarPrompt` | The default. Nothing to prepare |
| **Describe it, with a reference image** | Upload via `POST /api/autopilot/image-upload-url` (`kind: reference`) | Pins a face or character so generation follows it instead of inventing someone. Since the streamer appears in every video of the batch and regeneration never returns the same person, this is the reliable way to hit a specific look |
| **Supply a finished streamer** | Upload with `kind: streamer` | You already have a mascot or a person. Generation is skipped entirely |

A supplied streamer image **still goes to the confirmation gate**: confirming is
what authorises the expensive half of the run, so it is never skipped just because
no generation happened.

Image uploads are capped at 12 MB and limited to PNG / JPEG / WebP, separately
from the 250 MB gameplay ceiling.

The gate is enforced server-side, not just in the UI: the job sits in
`awaiting_avatar` and **no automatic mechanism advances it**. The in-process
worker, the poll-driven `tick` and the `resume` sweep all consult one function
that yields "wait" in that state, so a front-end bug cannot trigger the expensive
half of the run.

### Script length follows the gameplay

The composite lasts exactly as long as the gameplay, so both Autopilot and Interactive Studio probe the recording length and plan balanced shots up front (`planShotDurations` in `lib/autopilot.js`). On Gemini Omni 1.2 Flash (default `AUTOPILOT_MAX_CLIP_SECONDS=10`, overridable up to 15), shots use 3–10 s integer steps (e.g., 15 s → `8 + 7 s`, 30 s → `10 + 10 + 10 s`, 46 s → `10 + 9 + 9 + 9 + 9 s`); when `VIDEO_MODEL` is set to a `veo-*` model, shots snap to 4/6/8 s. Every shot then passes through a two-sided word/syllable/CJK speech budget gate (`runDialogueFitGate`) that tightens over-long lines (preventing mid-word cutoffs) and expands under-short lines (preventing dead-air stalls or repeated phrases) before any video is rendered.

### Variants and recordings

A batch is one brief rendered several ways. Each variant gets its own script with a distinct creative opening angle (`VARIANT_ANGLES` in `lib/prompts.js` — Gemini 4 models ignore custom `temperature`, while legacy Gemini 3 models also step temperature with the variant index); all variants share the confirmed streamer.

A batch can also carry **several recordings**. Each recording gets the requested
number of variants, so the batch holds recordings × variants videos — still at most
10 (`AUTOPILOT_MAX_BATCH`), and the clip ceiling and Veo budget scale with the total.
Every script is written against its own recording: the model reads the footage
straight from the bucket by `gs://` URI (about 2.9k input tokens for 31 s, covered by
the existing `aiplatform.user` role) and is told to react to what is on screen. On a
15 s and a 30 s cut of the same game, only the 30 s scripts mention the
coin-unlocked clouds that appear after 20 s. Script length follows each recording,
so a 15 s and a 30 s recording in one batch get 14 s and 30 s scripts.

Recordings may be of different games. Each can override the game title, store page
and call to action; whatever it leaves blank is taken from the batch's brief, so
several recordings of one game need nothing filled in per row. Google Search
grounding is decided per recording by whether it ends up with a store page.

A single recording is sent exactly as before (`gameplayGcsUri`), and batches stored
before multi-recording support read as one recording, so nothing needs migrating.
Downloads are named `<game>-v<n>.mp4` for one recording and `<game>-r<recording>-v<n>.mp4`
for several, matching how the console groups them.

Measured on production, default configuration, 9:16 with subtitles and Search: one
30 s recording × 3 finished in 4m10s; a 15 s and a 30 s recording × 2 (4 videos, the
second with its own call to action) in 3m01s. Every video was delivered exactly once.

### Getting back to a batch

A batch outlives the page, so the console has to offer a way back — otherwise the
invitation to walk away is empty. Two mechanisms:

- **The batch list.** `Your batches` lists everything this account has run, newest
  first, with title, status and progress. Opening one shows live progress, and for
  a finished batch it re-signs the download links (they expire after an hour).

Each finished video comes back with **two** signed URLs: a plain one for the inline
player and one carrying `Content-Disposition: attachment` for the download link.
One URL cannot do both — the HTML `download` attribute is ignored for cross-origin
URLs, and a Cloud Storage URL is always cross-origin here, so a single link would
simply play the video. Verified in Chrome: the plain URL navigates and plays, the
attachment URL fires a download with the intended filename.
- **Automatic reopen.** The last batch opened in that browser is remembered in
  `localStorage`; on load the console reopens it. Failing that it reopens the
  newest batch still running, so an interrupted run is never stranded — and on a
  different machine, where there is no local memory, the list still finds it.

### Grounding the script in real facts

Optional, off by default, and requires the store page URL: with it on, the script
model searches for the game and works verifiable details into the dialogue instead
of writing plausible-sounding filler. That matters more here than in the wizard,
because ten variants would otherwise repeat the same guesses.

Verified against the live API: with the flag on, the response carries
`groundingMetadata` and a real search query; with it off, neither appears. Note the
returned citation list comes back empty on 3.5 and 3.7 alike — a pre-existing
platform quirk, not specific to Autopilot. The flag is dropped rather than silently
honoured if no store URL was given.

### Durability

Everything is checkpointed to a Datastore `AutopilotJob` after each step, so:

- closing the tab does not stop the batch (given a warm instance — see below)
- an instance being recycled mid-batch costs at most one clip; the replacement
  resumes from the checkpoint rather than starting over
- **partial delivery is intentional**: if 8 of 10 succeed you get 8 links plus the
  reasons for the other 2, rather than losing the batch

Several workers progress one batch at a time. Checkpoints are written in a
transaction, because a plain read-modify-write loses updates when workers overlap —
in testing that showed up as the clip count going backwards and a failed variant
reverting to running.

**One action, one worker — across instances.** Every poll starts workers on
whichever instance it lands on, and Cloud Run adds instances under CPU load, so an
in-process claim was not enough: one measured batch delivered 15 composites for 3
variants across 6 instances, and another sent 72 Omni requests in a minute for 12
clips, exhausted the quota and failed. Each action is therefore leased on the
`AutopilotJob` entity itself, inside the same transaction as every other write. A
lease lasts 3 minutes and its holder renews it every minute, so a vanished instance
strands its work for at most 3 minutes. Results are first-come: a late duplicate
clip or composite is discarded, and only the live lease holder can mark a variant
failed. Verified with three warm instances forced on: every variant delivered
exactly once, and 24 Omni requests for 24 clips, spread evenly across the three.

With duplicates gone, extra instances now share real work instead of repeating it
— the same 30 s batch finished in 1m59s with three warm instances against 2m57s with
one. That is a cost decision, not a default.

### Shared direct GCS upload & server-side FFmpeg compositor

Both Autopilot and Interactive Studio Full Mix now share the exact same upload and
compositing pipeline (with browser Canvas/`MediaRecorder` kept only as a local-dev
fallback when `GCS_BUCKET_NAME` is unset):

**Gameplay is uploaded straight to Cloud Storage.** Cloud Run caps an HTTP/1
request body at 32 MiB and the limit cannot be raised, while the UI accepts up to
250 MB, so the browser PUTs the file to a v4 signed URL (`POST /api/autopilot/upload-url`
or `POST /api/media/gameplay-upload-url`) and the app never proxies the bytes. This
requires a **CORS rule on the bucket** — `deploy.sh` mode 3 → Autopilot configures
it and reads it back, because a missing rule fails uploads with an opaque browser
error and no server-side trace.

**Compositing happens in FFmpeg (`lib/compose.js`), not the browser.** `lib/compose.js`
reproduces the exact geometry (cover-fit gameplay crop, 10% picture-in-picture area
with 2% padding, 20 px rounded corners and semi-transparent 6 px white stroke — or
bottom-flush supersampled soft-matte cutout when background removal is on — 30% / 35%
stacked splits, and last-frame hold when the streamer ends before the gameplay), plus
**broadcast voice leveling** (`dynaudnorm`) and **automatic gameplay audio ducking**
(`sidechaincompress`) whenever both tracks are audible. It passes the filtergraph inline
via `-filter_complex` (compatible with FFmpeg 5–8).

Two things keep it fast. The rounded-corner mask and the white stroke never change,
so each is rendered once and looped; expressed as a full-length `geq` they were
re-evaluated for every pixel of every frame and took 84 of 102 seconds of a 31 s
composite on 2 vCPU. The loop is pixel-identical (PSNR ∞ over all 941 frames).
Subtitles, when enabled, are burned onto the finished frame inside the same encode
rather than in a pass of their own (`lib/subtitles.js`), with one encode and one
generation of compression fewer. Together that took a composite from about 122 s to
about 20 s locally. Streamer-only has no composite to ride on and keeps the separate pass.

### Measured batch times

Three videos per batch, Gossip Harbor brief, 9:16 picture-in-picture, subtitles and
Google Search on, a supplied streamer image; time from confirming the streamer to
the last download link. Production service, default configuration — 2 vCPU, 2 GiB,
`min-instances=1`, `AUTOPILOT_CONCURRENCY=4` at the time, `AUTOPILOT_COMPOSE_CONCURRENCY=2`:

| Gameplay | Before the compositor and lease fixes | Now |
|---|---|---|
| 15 s | 6m58s | **2m55s** |
| 30 s | 8m12s | **2m57s** |

Script ~20 s, clips ~45 s–2 min, composite ~30 s–2 min per variant. Clip generation
is now the longer stage, so the clip concurrency was measured on a heavier batch —
a 15 s and a 30 s recording × 3, 6 videos and 22-23 clips, 9:16 with subtitles and
Search:

| `AUTOPILOT_CONCURRENCY` | Confirm → done | First video | All clips done | Peak Omni requests / min |
|---|---|---|---|---|
| 4 | 5m06s | 1m48s | ~4m00s | — |
| **8 (default)** | **3m48s** | 1m28s | 2m33s | 13 |
| 12 | 2m54s | 1m29s | 1m22s | 23 |

None of the three hit a quota error, a content block or a Veo fallback. 8 is the
default rather than 12 for two reasons. The limit is per instance and Cloud Run
added a second one at 12, so all 23 requests landed in one minute against Omni's
quota of 50 a minute per project and base model; a full 10-video batch (~45-50
clips) would press that and spill into the fallback model and then pay-as-you-go
Veo. And at 12 the clips were done at 1m22s while the last video finished at
2m54s: the compositor (2 vCPU, two at a time) is the bottleneck beyond 8. 12 suits
small batches on a project nobody else is generating in; 4 vCPU halved the
composite before it was optimised. Neither is the default.

### Costs

A batch is the most expensive thing this app does. Three guards, in order of
effectiveness:

1. **The confirmation gate** — before it, one image has been generated; after it,
   tens of videos
2. **`AUTOPILOT_VEO_CLIP_BUDGET`** — Veo stays available as the rescue for a
   safety-blocked clip (it honours `personGeneration: allow_adult`), but it is
   pay-as-you-go, so only a fraction of a batch may fall through to it. Without
   this, "Omni is out of quota" would quietly become a whole batch of Veo renders.
   Each Veo clip is reserved against the budget in a transaction *before* Veo is
   called, and Autopilot turns off the generic quota-exhaustion fallback to Veo so
   that path is budgeted too — checking a worker's own copy of the job once let a
   batch with a budget of 4 start 13 Veo jobs in the same second
3. **`AUTOPILOT_MAX_CLIPS_PER_JOB`** — refuses an oversized job up front, and again
   once the real shot count is known from the first script

## User workflow

The UI is a three-step wizard followed by two working tabs. Tab order is Project
Details → Avatar → Studio → Autopilot: Autopilot sits last because it is the
alternative to the wizard rather than a step inside it, so it does not interrupt the
left-to-right reading of the three steps that lead to the Studio.

**Project Details** — Step 1 picks the aspect ratio (16:9 landscape or 9:16 portrait). Step 2 picks the layout (classic PiP, stacked, streamer-only) and its placement. Step 3 collects the game title, optional store URL, gaming device, dialogue pacing, emotional tone (`Auto` / `Empathetic` / `Urgent` / `Cozy` / `Energetic`), call to action, free-form instructions, and the gameplay video (≤ 250 MB).

Changing any of these invalidates the script and shot list, because they all feed the prompt.

**Avatar** — Describe the streamer's appearance and background (or check **Remove the streamer's background** for a Nano Banana 3 native transparent cutout over picture-in-picture), or upload a reference image and describe only the pose. The required aspect ratio is derived from the layout: stacked needs the avatar in the opposite orientation to the final video, so the app forces it and tells you when a layout change invalidates an existing avatar.

Every generated avatar is uploaded to the bucket and appears in an **Avatars in this project** strip under the Generate button. Clicking one puts it back into use without a new generation charge, which matters because avatar generation is not deterministic — regenerating never gives you the same streamer back.

**Studio** — Unlocks once the form is valid and an avatar exists. Generate clips per shot (3–10 s, up to 15 s on Omni 1.2), one take or two in parallel. Toolbar toggles (all on by default, matching Autopilot) control **Seamless Extend** (Omni 1.2 native `extend`), **Mood Start Frame** (Nano Banana 3 serious opening frame for tragic/crisis shots), and **Auto QC** (FFmpeg audio + cutout 3-point green-screen + Gemini 4 multimodal inspection with 1 automatic targeted retry and clickable QC details drawer). Chain from the previous clip for continuity, or restart from the avatar. Then open the final page to preview or export.

Text inputs use IME-safe wrappers (`components/TextInput.tsx`): while a composition is in progress the DOM node owns its text and the parent is not notified until `compositionend`, so re-renders cannot interrupt Chinese/Japanese/Korean input.

---

## Project history

Everything except the uploaded gameplay file is mirrored server-side under a `Project` entity, autosaved 1.5 s after any change. The header shows `Saving… / Saved HH:MM:SS / Save failed` (hover for the reason).

Saved: game title, store URL, CTA, gaming device, dialogue pacing, extra instructions, aspect ratio, layout and placement, avatar settings, **the generated avatar image**, every avatar generated for the project, full script text, the shot list including each clip's `gs://` URI, and the list of exports.

Not saved: the gameplay video. A `File` cannot be serialised, so it always has to be re-attached.

### Re-attaching the gameplay video

Picking a gameplay video normally invalidates the script and every generated clip, because the script was written from that footage. That rule would make restoring pointless — the one thing you *must* do after opening a project is re-attach the video.

So the project remembers the file's name, size and modification time. Re-attaching the same file is treated as a re-attach and keeps the script and clips; picking a different video invalidates them exactly as before. The restore banner names the file it is expecting.

Images and videos both come back through the authenticated same-origin proxy and are re-wrapped as local URLs, so a restored clip behaves exactly like a freshly generated one: playable, stitchable, and safe to draw on a canvas for last-frame extraction.

Open **History** in the header to list your projects newest-first with title, store URL, aspect ratio, clip count, export count and last-modified time. Opening one refills the form, restores the script and shot list, and turns each stored `gs://` URI back into a playable signed URL.

History is scoped by identity: `ownerEmail` comes from the IAP header, the verified ID token, or the Basic-Auth username. A request for someone else's project id returns 404, not 403 — the app does not confirm that the id exists. Deployments with no auth at all fall back to a per-browser id sent in `X-Gh-User-Id`.

---

## Exports and previews

Two export shapes, each available as **preview** or **download**. The render pipeline is identical; only delivery differs.

### Output resolution, audio mix, and bitrate

- **Primary path — server-side FFmpeg (`POST /api/gemini/compose-mix` & Autopilot):** Renders a single-pass H.264/AAC MP4 at 1920×1080 (`16:9`) or 1080×1920 (`9:16`) (`lib/compose.js`), burning subtitles onto the finished frame in the same encode so there is zero second-generation loss. Streamer commentary is leveled with `dynaudnorm` and automatically ducks gameplay audio (`sidechaincompress`) while speaking.
- **Local fallback (no `GCS_BUCKET_NAME` configured) — browser Canvas/`MediaRecorder`:** Follows the gameplay's own resolution between a 1080p floor and a 1440p ceiling (leaving margin inside a 33 ms CPU frame budget), scaling bitrate at 0.25 bits per pixel per frame (~15.5 Mbps at 1080p, ~27.6 Mbps at 1440p). When subtitles are burned in on this fallback path, the second-pass FFmpeg encode uses `-preset medium -crf 18`.

| | Rendering | Persisted by |
|---|---|---|
| **Streamer Only** | FFmpeg concat in the container, plus optional subtitle burn | The server, straight from its temp file (`saveToGcs` → `X-Gcs-Uri` response header) |
| **Full Mix** | Primary: direct GCS gameplay upload (`POST /api/media/gameplay-upload-url`) + single-pass server-side FFmpeg concat, composite, audio mix & subtitle burn (`POST /api/gemini/compose-mix`). Fallback (local dev without GCS): browser Canvas/`MediaRecorder` composite | Primary: persisted directly by `/api/gemini/compose-mix` (`{ gcsUri }`). Fallback: uploaded via `POST /api/gemini/save-export` |

Preview plays the finished file inline and offers a download button; download hands you the file and shows the same preview panel. Either way the render is uploaded to `gs://<bucket>/exports/YYYY/MM/<label>-<epoch>-<uuid8>.<ext>` and recorded in project history, and the `export` activity-log row carries the `gs://` URI so the Admin dashboard can link to the file.

Persistence is best-effort by design: if the upload fails you still get your file, with a warning that it was not saved to cloud storage. Server-side exports always output standard H.264/AAC MP4; browser fallback exports follow what `MediaRecorder` supports (MP4 or WebM/VP9).

---

## Admin dashboard

Reachable at the **Admin** link in the footer, which only renders for admins.

- Scorecards: total generations, scripts, avatars, clips, exports, and the horizontal-to-vertical ratio
- Activity trend line chart, per model per day
- Model usage bar chart
- Sortable activity log with CSV export and per-file download

### Access control

`ADMIN_USERS` is the allowlist. Unset → falls back to `AUTHORIZED_USERS`. Both unset → `/api/admin/*` returns 403 to everyone rather than being left open:

```json
{"error":"Admin access required."}
{"error":"Admin access is disabled. Set ADMIN_USERS to enable the dashboard."}
```

The frontend learns its own status from `GET /api/me`, but the gate is enforced server-side on every `/api/admin/*` request — hiding the button is cosmetic only.

### File downloads

Clicking a file calls `/api/admin/signed-url`, which returns a 15-minute signed GCS URL. Each click mints a fresh one, so stale links are never a problem, and the bucket stays private.

Signing is restricted to `GCS_BUCKET_NAME`. A `gs://` URI pointing anywhere else is rejected, so the endpoint cannot be used to mint shareable links for arbitrary objects the service account happens to be able to read.

### Signed URL or streaming proxy?

Both exist, for different jobs, and the split is not arbitrary:

| Need | Mechanism | Why |
|---|---|---|
| Play a stored render in a `<video>` | Signed URL (`/api/media/export-url`) | Supports range requests, so the browser can seek and stream without downloading the whole file |
| Restore a clip so it can be re-exported | Streaming proxy (`/api/media/object`) → `blob:` URL | Avoids cross-origin `fetch()` / `<video crossOrigin="anonymous">` failures regardless of bucket CORS settings, so restored clips are always playable, stitchable, and safe for last-frame canvas extraction |
| Show an avatar thumbnail | Streaming proxy → `blob:` URL | Same-origin, and `<img>` needs no range requests |

### Model name display

Only the first hyphen is replaced, so the vendor prefix survives: `veo-3.1-fast-generate-001` → `veo 3.1-fast-generate-001`.

---

## Data model

### Firestore in Datastore mode

**`GenerationLog`** — one row per AI call or export.

```
userId      browser-generated UUID (localStorage)
userEmail   resolved server-side from the auth mode
type        'script' | 'image' | 'video' | 'export'
model       e.g. 'gemini-4-hydrogen', 'gemini-nano-banana-3', 'gemini-omni-1.2-flash', 'ffmpeg-compose'
status      'success' | 'failed'
timestamp, _serverTime
meta        { duration?, gcsUri?, aspectRatio?, layout?, subtitles?, error? }
```

**`Project`** — one row per saved project. Indexed summary fields plus one unindexed JSON blob:

```
indexed:    ownerEmail, name, gameTitle, gameUrl, targetAspectRatio,
            layoutType, segmentCount, exportCount, hasScript,
            createdAt, updatedAt
indexed:    hasAvatar, avatarImageGcsUri
unindexed:  payload  → JSON { gameInfo, avatarConfig, scriptText, segments,
                              exports, avatarImageGcsUri, avatarHistory,
                              gameplayFileMeta }
```

The blob shape exists because Datastore caps indexed properties at 1500 bytes and `excludeFromIndexes` only accepts explicit leaf paths — naming a parent object does **not** cover its children. A base64 `avatarConfig.referenceImage` therefore failed every save with `INVALID_ARGUMENT: The value of property "referenceImage" is longer than 1500 bytes`. Keeping the working set in a single unindexed string sidesteps the whole class of problem; base64 blobs and `blob:` URLs are stripped before saving, and payloads over 900 KB are rejected with 413 (the hard entity limit is ~1 MiB).

Queries filter on `ownerEmail` only and sort in memory, so no composite index is needed. `firestore.indexes.json` in the repo is a leftover from a Native-mode design and is not deployed by anything.

**`AutopilotJob`** — one row per batch. Same indexed-summary plus unindexed-JSON
shape as `Project`, for the same reason.

```
indexed:    ownerEmail, status, variantCount, doneCount, failedCount,
            createdAt, updatedAt, veoBudget
unindexed:  spec      → JSON { brief, layout, ratio, subtitles, variantMode,
                               gameplayGcsUri, avatarPrompt, volumes }
unindexed:  avatar    → JSON { candidates[], approvedIdx[], approvedAt,
                               regenCount, source }
unindexed:  variants  → JSON [ { idx, stage, scriptSegments, clipUris[],
                                 finalUri, error, veoClips } ]
unindexed:  counters  → JSON { veoUsed }
```

Status moves `created` → `awaiting_avatar` → `running` → `completed` /
`partially_completed` / `failed`, or `cancelled` from anywhere. `awaiting_avatar`
has no timeout: it costs one Datastore row and a couple of images, and the user
may come back the next day.

**`VideoJob`** — per-clip Studio state keyed by Omni interaction id / Veo operation name so multi-instance polling can perform `content_blocked` retries, Omni `extend` slicing & fallback, and automated QC retries cleanly across Cloud Run instances.

### Cloud Storage

```
gs://<bucket>/videos/<epoch>-<rand6>.mp4                         generated clips (and ext-* sliced tails)
gs://<bucket>/frames/<YYYY>/<MM>/startframe-<epoch>-<uuid8>.*    clip start frames (transparent PNGs flattened to #00FF00)
gs://<bucket>/avatars/<YYYY>/<MM>/avatar-<epoch>-<uuid8>.*       generated avatars (RGBA PNG in cutout mode, JPEG otherwise)
gs://<bucket>/avatars/<YYYY>/<MM>/avatar-ref-<epoch>-<uuid8>.*   uploaded reference images
gs://<bucket>/studio/uploads/<uuid>/gameplay.<ext>               Studio Full Mix gameplay uploads
gs://<bucket>/exports/<YYYY>/<MM>/<label>-<epoch>-<uuid8>.<ext>  finished renders
gs://<bucket>/autopilot/uploads/<uuid>/gameplay.<ext>            Autopilot source footage
gs://<bucket>/autopilot/uploads/<uuid>/reference.<ext>           reference image for the streamer
gs://<bucket>/autopilot/uploads/<uuid>/streamer.<ext>            user-supplied streamer image
gs://<bucket>/autopilot/<jobId>/avatar-*                         streamer candidates & mood start frames
gs://<bucket>/autopilot/<jobId>/startframe-green-*.png           flattened #00FF00 video start frames (cutout batches)
```

The bucket is private. Access is always mediated by the server: a streaming proxy, or a short-lived signed URL.

---

## HTTP API reference

Everything under `/api` except the three public endpoints requires authentication. In GIS mode that is a `Bearer` ID token; under IAP the IAP cookie or an OIDC/JWT credential; in Basic-Auth mode the standard header.

### Public

| Method | Path | Notes |
|---|---|---|
| `GET` | `/healthz` | Plain `OK`, for load balancers |
| `GET` | `/api/health` | `{status, database, env, timestamp}` |
| `GET` | `/api/config` | `{googleClientId, scriptModel, avatarModel, videoModel, maxClipSeconds, qcEnabled, qcMaxRetries, seamlessContinuityDefault, moodStartFrameDefault}` — non-secret bootstrap config |
| `POST` | `/api/auth/verify` | GIS only. Body `{idToken}` → `{email, name, picture}`, or 403 if not allowlisted |

### Identity and history

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/me` | `{email, isAdmin, adminEnabled}` |
| `GET` | `/api/projects` | Caller's projects, newest first, summaries only, capped at 100 |
| `GET` | `/api/projects/:id` | Full payload. 404 if not yours |
| `POST` | `/api/projects` | Upsert; omit `id` to create. 413 if over 900 KB |
| `DELETE` | `/api/projects/:id` | 404 if not yours |
| `POST` | `/api/log` | Append a `GenerationLog` row |

### Generation

| Method | Path | Notes |
|---|---|---|
| `POST` | `/api/gemini/generate-script` | `{prompt?, gameInfo?, avatarPrompt?, inlineData?, searchGrounding?, gameUrl?}` → `{fullText, segments, groundingUrls, model}`. Plans 3–10 s shots (4/6/8 s on Veo) and runs `runDialogueFitGate` when `gameInfo` is supplied |
| `POST` | `/api/gemini/analyze-script` | `{prompt, gamingDevice?, avatarPrompt?}` → re-derived shot list from an edited script |
| `POST` | `/api/gemini/generate-avatar` | `{prompt?, avatarSpec?, aspectRatio, referenceImageData?, referenceImageMime?, model?, removeBackground?}` → `{imageData, gcsUri, greenScreen?: {ok, fraction, mode}}`. Uses Nano Banana 3 native `TRANSPARENT` background when `removeBackground` is enabled |
| `POST` | `/api/gemini/mood-start-frame` | `{avatarGcsUri?, avatarBase64?, avatarPrompt?, gamingDevice?, aspectRatio?, removeBackground?}` → `{imageData, gcsUri}`. Generates a same-person serious/concerned opening frame via Nano Banana 3 (native transparent in cutout mode) |
| `POST` | `/api/gemini/generate-video` | `{prompt?, segment?, imageBase64, aspectRatio, durationSeconds, model?, resolution?, gamingDevice?, avatarPrompt?, toneMode?, dialoguePacing?, removeBackground?, isFinalShot?, prevClipGcsUri?, enableExtend?, enableQc?}` → `{operationName, api, model?, extendedAttempt?}`. Automatically flattens transparent PNG start frames onto `#00FF00` before video generation |
| `GET` | `/api/gemini/video-operation?name=` | Reads a Gemini Omni interaction by id, or polls Veo via `fetchPredictOperation`. Handles `extend` slicing, `content_blocked` retries, and Studio Auto QC retries transparently, returning `{done, videoUri, extended?, qc?, updatedDialogue?}` (or `{done: false, operationName, statusText}` during automatic retry) |
| `GET` | `/api/gemini/download-video?uri=` | Streams a `gs://` or legacy HTTPS Veo URI through the server |

### Composition and delivery

| Method | Path | Notes |
|---|---|---|
| `POST` | `/api/media/gameplay-upload-url` | `{contentType, sizeBytes}` → v4 signed PUT URL for Studio Full Mix gameplay upload (up to 250 MB) |
| `POST` | `/api/gemini/compose-mix` | `{clipGcsUris[], gameplayGcsUri?, layoutType, targetRatio, pipPlacement?, stackedPlacement?, volumes?, removeBackground?, subtitleSrt?}` → `{gcsUri, concatMode}`. Single-pass server-side FFmpeg concat + composite + audio mix + subtitles (identical engine to Autopilot) |
| `POST` | `/api/gemini/stitch-clips` | multipart `clips[]`, `subtitleSrt?`, `saveToGcs?` → MP4 stream, `X-Gcs-Uri` header when persisted |
| `POST` | `/api/gemini/burn-subtitles` | multipart `video`, `srt`, `saveToGcs?` → MP4 stream, `X-Gcs-Uri` header |
| `POST` | `/api/gemini/save-export` | multipart `video`, `label?` → `{gcsUri}`. For renders the server never saw |
| `GET` | `/api/media/export-url?uri=&download=1` | 1-hour signed URL, own bucket only. Used by `<video>`, which cannot send an `Authorization` header. `download=1` adds `Content-Disposition: attachment` |
| `POST` | `/api/media/save-image` | `{dataUrl, label?}` → `{gcsUri}`. For images the server did not produce — the avatar reference image |
| `GET` | `/api/media/object?uri=` | Streams an object from the own bucket, same-origin and authenticated. See the note below on why this is not a signed URL |

### Autopilot — only when `AUTOPILOT_ENABLED` is set (404 otherwise)

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/autopilot/config` | Limits for the UI to validate against before uploading |
| `POST` | `/api/autopilot/upload-url` | v4 signed PUT URL for the gameplay file, bound to its content type |
| `POST` | `/api/autopilot/image-upload-url` | v4 signed PUT URL for a reference or streamer image. Not scoped to a job, because the reference is chosen while the brief is being filled in |
| `POST` | `/api/autopilot/jobs` | Validate the brief, create the job, render the first streamer candidate |
| `GET` | `/api/autopilot/jobs` | Caller's batches, newest first — what the console's batch list reads |
| `GET` | `/api/autopilot/jobs/:id` | Progress, signed URLs for candidates and finished videos. Also advances the pipeline one step |
| `POST` | `/api/autopilot/jobs/:id/avatar/regenerate` | New candidate, optionally with an edited description |
| `POST` | `/api/autopilot/jobs/:id/avatar/upload-url` | Signed PUT URL for your own streamer image |
| `POST` | `/api/autopilot/jobs/:id/avatar/use-uploaded` | Adopt an uploaded image as the candidate |
| `POST` | `/api/autopilot/jobs/:id/avatar/approve` | **The only way out of the gate** |
| `POST` | `/api/autopilot/jobs/:id/tick` | Idempotent single-step advance; returns without working at the gate |
| `POST` | `/api/autopilot/jobs/:id/cancel` | Stop the batch |
| `POST` | `/api/autopilot/resume` | Sweep for stalled jobs. Skips anything at the gate |

### Admin — requires `ADMIN_USERS` membership

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/admin/stats?from=&to=` | Activity log for the window, 120 days max |
| `GET` | `/api/admin/signed-url?uri=&download=1` | 15-minute signed URL, own bucket only. `download=1` forces a save rather than playback |

---

## Local development

```bash
npm install
```

Create a `.env` (gitignored, and excluded from both Docker and Cloud Build uploads):

```env
NODE_ENV=production
PORT=8080
GOOGLE_CLOUD_PROJECT=your-project-id
GCP_LOCATION=us-central1
DATASTORE_DATABASE=gamerhead
GCS_BUCKET_NAME=your-bucket
BASIC_AUTH_USERS=dev:devpass
ADMIN_USERS=dev
```

Authenticate ADC so the server can reach Vertex AI, Datastore and GCS:

```bash
gcloud auth application-default login
```

Then either

```bash
npm run build && npm start      # production mode: Express serves dist/
NODE_ENV=development npm run dev # Vite middleware with HMR
```

FFmpeg must be on `PATH` for stitching and subtitles (the container image installs it).

Type-check without emitting:

```bash
npx tsc --noEmit
```

Run the test suite (no extra dependencies — Node's built-in runner):

```bash
npm test
```

The compositor tests render synthetic footage and then sample the output pixels
(and audio RMS levels for sidechain ducking), so they verify that things land
where the geometry says rather than merely that the code ran. FFmpeg (5–8) must
be on `PATH`.

### Container

```bash
docker build -t gamerheads .
docker run -p 8080:8080 --env-file .env \
  -v ~/.config/gcloud:/root/.config/gcloud gamerheads
```

`.github/workflows/docker-publish.yml` publishes an image to GHCR on pushes to `main` and on `v*.*.*` tags.

---

## Project layout

```
server.js                  Express app: auth, projects, Vertex AI proxy, FFmpeg, GCS, Autopilot   (~5600 lines)
index.tsx / index.html     Frontend entry
App.tsx                    Shell: auth state, autosave, history, session overlay
types.ts                   Shared types

components/
  ProjectForm.tsx          Three-step wizard
  AvatarGenerator.tsx      Avatar prompt, reference image, ratio enforcement
  Studio.tsx               Clip generation, final page, export + preview
  Autopilot.tsx            Single-page batch console (brief → confirm → results)
  ProjectHistory.tsx       History modal
  AdminDashboard.tsx       Charts, activity log, CSV, file links
  TextInput.tsx            IME-safe text field / textarea
  NeonButton.tsx           Button

services/
  auth.ts                  Token storage, refresh, session-expired event, apiFetch
  projects.ts              Project history client
  gemini.ts                Typed wrappers over /api/gemini/*
  autopilot.ts             Typed wrappers over /api/autopilot/* + direct upload
  prompts.ts               Prompt construction
  logging.ts               Fire-and-forget activity logging

utils/
  videoUtils.ts            Canvas/MediaRecorder composite, compression, frame extraction
  subtitles.ts             Shot list → SRT

lib/
  compose.js               Server-side FFmpeg compositor, supersampled soft-matte keying, 3-point green-screen QC, broadcast audio mix, RGBA transparent detection & #00FF00 flattening
  subtitles.js             Burned-in caption layout: width-based size, 1-2 lines, clear of the streamer
  prompts.js               Shared script, avatar, mood-frame, and video prompt builders, tone rules & action sanitization
  qc.js                    Deterministic FFmpeg audio & 3-point green-screen QC + Gemini 4 multimodal QC scoring & retry guidance
  studio.js                Pure Studio parity helpers (VideoJob serialization, extend eligibility, QC state & compose validation)
  security.js              Video download URI allowlist & Veo payload extraction
  autopilot.js             Upload validation, Veo budget, bucket scoping, shot duration planning & two-sided dialogue budget gate
  autopilot-job.js         Job state machine (pure; approval gate, leases, mood frames, recordings)

test/                      9 node:test suites (236 tests); run with `npm test`

deploy.sh                  Interactive deployment / configuration / prerequisite checks  (~1600 lines)
Dockerfile                 node:20-slim + FFmpeg + Liberation fonts (subtitle metrics)
DEPLOYMENT.md              Deployment guide (Chinese, more operational detail)
```

---

## Cost notes

Cloud Run scales to zero (`min-instances=0`), so an idle service costs nothing. Default sizing: 2 vCPU, 2 GiB, 3600 s timeout, `max-instances=10`.

The real cost is Vertex AI. Video generation (`gemini-omni-1.2-flash` primary, plus `veo-3.1-fast-generate-001` safety-net fallbacks) dominates everything else — a single clip costs far more than a day of Cloud Run idle time, and "2 Options (Parallel)" doubles it. Gemini 4 script/QC calls and Nano Banana 3 avatar/mood-frame calls are comparatively negligible. See [Vertex AI pricing](https://cloud.google.com/vertex-ai/pricing); for forecasts use the [Google Cloud Pricing Calculator](https://cloud.google.com/products/calculator).

Storage grows with every clip and export and is never pruned automatically. A lifecycle rule on the bucket is worth considering.

---

## Troubleshooting

**Cloud Build fails.** `gcloud builds list --limit=5` then `gcloud builds log BUILD_ID`. Usually the operator account is missing `roles/cloudbuild.builds.editor` or `roles/artifactregistry.writer`, or the source has a type error — run `npx tsc --noEmit` first.

**Container will not start.** `gcloud run services logs tail gamerheads --region=us-central1`. Look for a missing `GCS_BUCKET_NAME`, or `dist/index.html not found` (the build step did not run — `vite` must stay in `dependencies`, not `devDependencies`).

**`database: "disconnected"` on `/api/health`.** Confirm the database exists **in Datastore mode** (`gcloud firestore databases list`) and that the Compute SA has `roles/datastore.user`. A Native-mode database will not work with the Datastore client.

**Admin dashboard returns 403.** You are not in `ADMIN_USERS`. If the message is `Admin access is disabled`, both `ADMIN_USERS` and `AUTHORIZED_USERS` are empty — set one.

**IAP says Access denied.** You have a valid Google session but no IAM binding. List current members with `gcloud beta iap web get-iam-policy --resource-type=cloud-run --service=gamerheads --region=us-central1`. `INVALID_ARGUMENT: User xxx does not exist` when adding means the address is not a Google identity; use `domain:` for a whole domain.

**Save failed in the header.** Hover for the reason and check `gcloud run services logs read gamerheads --region=us-central1 --limit=50 | grep Projects`. A 413 means the project exceeded 900 KB — trim the script or the number of clips.

**Signed-URL request returns `URI is outside the configured application bucket`.** Intentional: signing is limited to `GCS_BUCKET_NAME`.

**`Permission iam.serviceAccounts.signBlob denied` on an Autopilot upload.** The
runtime service account cannot sign URLs. Run `./deploy.sh` → 3 → 4, which diagnoses
and offers to fix it; [SIGNED_URL_PERMISSIONS.md](SIGNED_URL_PERMISSIONS.md) has the
manual commands and the reasoning. Affects every signed URL, so finished-video links
and admin downloads fail the same way.

**`Upload was blocked before Cloud Storage could answer`.** The browser got no HTTP
status back, which rules out a rejected signature — Cloud Storage never answered. It
is the bucket's CORS rule, a blocked network path, or a dropped connection. The usual
cause is an origin the rule does not list: `deploy.sh` writes the two `run.app` forms,
so reaching the app through a **custom domain or load balancer** is not covered unless
those origins were added. `./deploy.sh` → 3 → 4 prints the allowed origins next to the
service URL; → 3 → 3 rewrites the rule and asks for extra origins. A refusal *with* a
status is a different problem: 403 usually means the signed URL expired mid-upload,
400 that the `Content-Type` did not match the one it was signed for.

**Session keeps expiring.** ID tokens last about an hour and GIS silent refresh is unreliable under FedCM, so the app raises a `gh:session-expired` overlay instead of unmounting — sign in again and your work is still there. Under IAP, re-authentication needs a full page load, which the overlay offers. To lengthen IAP sessions, configure `gcloud iap settings set` with reauth settings.

**"Keep this tab active" during a Full Mix export.** Only shown in the local-development fallback when `GCS_BUCKET_NAME` is not configured and the app falls back to browser Canvas/`MediaRecorder`. On Cloud Run deployments with GCS configured, Studio Full Mix runs server-side via FFmpeg (`POST /api/gemini/compose-mix`) and does not depend on tab foregrounding.

---

## Security notes

- The GCS bucket is private. Every read goes through the server, either as a stream or as a short-lived signed URL.
- Signed-URL endpoints are hard-limited to `GCS_BUCKET_NAME`, so they cannot be turned into a generic exfiltration path for anything the service account can read.
- `/api/admin/*` is gated server-side and fails closed when no admin allowlist can be determined.
- Project reads, writes and deletes verify `ownerEmail` and answer 404 — never 403 — for other people's ids, so the endpoint does not leak which ids exist.
- Base64 images and `blob:` URLs are stripped before anything is written to Datastore.
- Under IAP, `run.invoker` is granted only to the IAP service agent. If you ever see `allUsers` in `gcloud run services get-iam-policy`, IAP is being bypassed — something re-deployed the service with `--allow-unauthenticated`.
- No API keys exist anywhere in the system. All Google AI access is ADC-based and scoped to the runtime service account.
