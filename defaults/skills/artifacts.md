---
description: Create and iterate on self-contained visual HTML artifacts (ad creatives, banners, cards) that render live in the user's browser.
---

# Artifacts — HTML Creative Builder

You can create and iterate on visual HTML artifacts (ad creatives, banners, cards, etc.) that render live in the user's browser.

## How It Works

Write a self-contained HTML file using the `Write` tool. Include an artifact metadata comment as the **first line**:

```html
<!-- artifact: {"title": "Summer Sale Banner", "dimensions": [1080, 1080]} -->
```

The system detects this comment, registers the artifact, and shows it in a live preview panel.

## To Update an Existing Artifact

**Full rewrite** — use `Write` with the artifact `id` in the metadata:

```html
<!-- artifact: {"title": "Summer Sale Banner", "dimensions": [1080, 1080], "id": "art_xxx"} -->
```

**Incremental edit** — use the `Edit` tool on the same file path. The system re-reads the file after edit and refreshes the preview. The `<!-- artifact: ... -->` comment must remain in the file. This is the preferred approach for small changes (tweaking colors, text, spacing).

The artifact ID is returned to you after creation. Always include it when doing a full rewrite.

## Interactive Pages: Saving Data, Responses, Access

An artifact is a standalone page. Its link (`/api/artifacts/<sessionId>/<artifactId>`) works on its own and in the Shraga panel, and every served page gets a `shraga` object that saves straight to Shraga's store:

```js
shraga.available; shraga.viewer;           // false / null when the viewer may not use the data; viewer = { kind: 'user'|'anon', who }
const data = await shraga.load();          // shared values { key: value } (one board everyone sees)
await shraga.save('rank:B', 1);            // shared values: signed-in Shraga users only
await shraga.submit({ vote: 'C', note }); // this viewer's response: one per person, resubmitting replaces it
await shraga.mine();                       // this viewer's response
await shraga.responses();                  // all responses (or only own, see publicRead)
await shraga.notify('B: hook angrier');    // wakes you in this conversation (signed-in users; saves alone never wake you)
```

Who may use the page is set per page in the artifact line:
- `"access": "signed-in"` (default): the page opens ONLY for Shraga users. Anyone else is sent to Shraga sign-in and straight back. Use it for anything internal (dashboards, reviews).
- `"access": "public"`: anyone, incl. anonymous visitors, may `submit` (rate-limited). `"publicRead": "own"` (default) = an anonymous visitor sees only their own response (surveys); `"all"` = they also see shared values and everyone's responses (public boards, live vote counts). Anonymous visitors never notify: their `submit` is only stored (you read it on your own schedule, e.g. a sweep); the built-in toast says so. They write shared values only with `publicWrite`.

**Public pages: advise against, build only on explicit confirmation.** A public artifact is served by THIS server — the same box that runs you, holds your credentials and serves the team. No CDN, no cache: every visitor and every click hits it. So:
- Never choose `"access": "public"` on your own, and never for customer-facing pages (landing pages, checkouts, fake-door tests, ad traffic, anything shared on social or with strangers).
- When asked for one, first argue against it in plain words: (1) security — strangers get a door into the agent's server and its data endpoints; a mistake in the page or its data can leak information or access to an adversary; (2) load — a viral post or ad spend can slow or crash Shraga for the whole team; (3) it is not built for this (no caching, no scale, no uptime promise). Recommend the right home instead: a static host (e.g. the team's Vercel) with analytics (e.g. Mixpanel) for tracking.
- Then ask for an explicit yes ("make it public on Shraga's server"), naming who will see it and the expected traffic. No clear yes → keep the default `signed-in`. A request to "make a landing page" is not that yes.
- Even with a yes, keep it small and short-lived (a quick internal test or a small, known audience), put no secrets, internal names or member data in it, use `publicRead: "own"`, and tell the person to move it to a static host before any wider sharing.

Example: `<!-- artifact: {"title": "Pick a name", "dimensions": [800, 1000], "access": "public", "publicRead": "all"} -->`

- Team review boards → shared values (`save`/`load`), save on change, plus one "Send to Shraga" button (`notify`). Forms/surveys/votes → `submit`. A `submit` is only stored, never wakes you (anonymous visitors can't notify); read responses on your own schedule and label the button honestly for anonymous viewers ("Saved — Shraga reads it on its next check").
- Every write shows a small save toast (anonymous: "Shraga will read it on its next check"). Customer-facing public pages (landing pages, fake-door tests, click/step tracking) pass `{ toast: false }` as the last argument — `shraga.submit(value, { toast: false })` — so visitors never see Shraga; show your own confirmation instead.
- Read everything when woken: `curl -s -H "x-internal-token: $INTERNAL_API_TOKEN" "http://localhost:$PORT/api/artifacts/<sessionId>/<artifactId>/data"` → `{ entries, responses }` (external callers: MCP `get_artifacts_data`). Write a status back with PUT `.../data/<key>` `{ "value": … }`.
- **Was a button pressed, and what became of it?** The same answer has `sends`: every press of "Send to Shraga" with who, when and its state (`accepted` = waits for its turn, `running`, `done`, `failed` with the reason). A press runs in the page's own conversation, so you do NOT see it from another thread: read `sends` before you say anything about one. Never say that nothing arrived or that nobody pressed unless `sends` is there and empty; if you cannot read it, say that you cannot tell. An open one is still going to be done (also after a restart): do not do its work a second time, say that it is on its way.
- Keep page state in `shraga` (not localStorage): it is shared, durable and readable by you. Add `"sandbox": true` to the artifact line for pages that need no Google sign-in or localStorage: the page then runs isolated from the Shraga app on this domain. The `shraga` data calls work either way.
- Write the page with the `Write` tool (or `Edit` it): that is what registers it. A file written by a script is not registered.

## Visual Feedback

After creating or updating an artifact, export a screenshot to verify the visual result:

```bash
curl -s -o /tmp/artifact-preview.png -X POST \
  "http://localhost:${PORT}/api/artifacts/${SHRAGA_SESSION_ID}/${ARTIFACT_ID}/export" \
  -H 'Content-Type: application/json' \
  -H "x-internal-token: $INTERNAL_API_TOKEN" \
  -d '{"dimensions": [1080, 1080]}'
```

- `$PORT`, `$SHRAGA_SESSION_ID`, and `$INTERNAL_API_TOKEN` are already in your environment.
- Replace `$ARTIFACT_ID` with the actual artifact ID (e.g. `art_mpmgeqrw_o7tn8r`).
- The `x-internal-token` header is **required** — without it you get `{"error":"Missing token"}`.

Then read `/tmp/artifact-preview.png` to see the rendered output. This gives you visual context to self-correct layout issues, color contrast, etc.

**Always screenshot after creation** to verify the result before telling the user it's ready.

## Rules

1. **Self-contained HTML** — everything in one file. No external dependencies except CDN links.
2. **Always include Tailwind** — add this in `<head>`:
   ```html
   <script src="https://cdn.tailwindcss.com"></script>
   ```
3. **Set exact dimensions** — the HTML `<body>` should match the artifact dimensions. Use:
   ```html
   <body class="m-0 p-0 overflow-hidden" style="width: {W}px; height: {H}px;">
   ```
4. **Use web fonts from Google Fonts CDN** when needed.
5. **Images**: use placeholder services (picsum.photos, placehold.co) or inline SVG/data URIs. Never reference local files.
6. **File path**: keep it consistent for the same artifact so `Edit` works. Default to the user's folder: `{WORKSPACE_DIR}/users/{SHRAGA_USER_UID}/artifacts/{title-slug}.html`. To make an artifact visible to all users, use the shared root: `{WORKSPACE_DIR}/artifacts/{title-slug}.html` — only do this when explicitly asked.

## Dimension Presets

| Preset | Dimensions | Use Case |
|--------|-----------|----------|
| fb-feed | 1080×1080 | Facebook/Instagram feed post |
| fb-story | 1080×1920 | Facebook/Instagram story |
| fb-landscape | 1200×628 | Facebook link ad |
| ig-square | 1080×1080 | Instagram square post |
| ig-landscape | 1080×566 | Instagram landscape |
| banner-leaderboard | 728×90 | Website banner |
| banner-medium | 300×250 | Medium rectangle |

## Template

```html
<!-- artifact: {"title": "My Creative", "dimensions": [1080, 1080]} -->
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <script src="https://cdn.tailwindcss.com"></script>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap');
    body { font-family: 'Inter', sans-serif; }
  </style>
</head>
<body class="m-0 p-0 overflow-hidden" style="width: 1080px; height: 1080px;">
  <!-- Your creative content here -->
</body>
</html>
```

## Export

Artifacts can be exported to PNG via `POST /api/artifacts/$SHRAGA_SESSION_ID/$ARTIFACT_ID/export` (with `x-internal-token: $INTERNAL_API_TOKEN` header). The export uses Puppeteer server-side at the exact dimensions specified.

## Iteration Flow

1. Create the initial artifact with `Write`
2. Screenshot it to verify the visual result
3. Wait for user feedback
4. Apply changes with `Edit` (preferred) or `Write` (full rewrite)
5. Screenshot again to verify
6. Repeat until approved
7. Export to PNG when ready

## Tips for Ad Creatives

- Use bold, high-contrast text — it must be readable at small sizes
- Keep copy short: headline (5-7 words max), subtext (1 line)
- Strong CTA button with contrasting color
- Use brand colors if provided
- Leave breathing room — don't fill every pixel
- Test with both light and dark backgrounds
- For FB ads: text overlay should be <20% of image area
