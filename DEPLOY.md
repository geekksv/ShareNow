# Deploying ShareNow for free

Two pieces, two free hosts:

| Piece | Host | Why |
|---|---|---|
| `frontend/` (static site) | **Cloudflare Pages** | Free, always-on, global CDN, no cold start |
| `backend/` (signaling) | **Render** free web service | Free, supports the WebSocket the signaling needs |

They are split because Render's free tier **sleeps after ~15 minutes idle**. If the page itself
lived there, every first visit would stare at a blank screen for 30–60 seconds. Splitting means
the site loads instantly and only *pairing* waits for the wake-up.

The frontend reads its signaling URL from `frontend/public/config.json` at runtime, so this split
needs no build-time configuration.

**Total cost: $0.** No credit card is required for either.

---

## Step 1 — Deploy the signaling server (Render)

1. Go to <https://dashboard.render.com> and sign up with GitHub.
2. **New → Web Service**, then connect the `geekksv/ShareNow` repository.
3. Fill in:
   - **Name**: `sharenow-signaling`
   - **Region**: whichever is closest to you
   - **Branch**: `main`
   - **Runtime**: `Node`
   - **Build Command**: `npm --prefix backend ci`
   - **Start Command**: `node backend/server.js`
   - **Instance Type**: **Free**
4. Under **Advanced**, set **Health Check Path** to `/healthz`.
5. Click **Create Web Service** and wait for the first deploy.
6. Copy the URL it gives you — something like `https://sharenow-signaling.onrender.com`.

Check it works:

```
https://sharenow-signaling.onrender.com/healthz    →    ok
```

> The repo also contains `render.yaml`, so you can instead use **New → Blueprint** and let Render
> read the settings from the file.

---

## Step 2 — Point the frontend at it

Edit **`frontend/public/config.json`** in the repo and commit:

```json
{
  "signalingUrl": "https://sharenow-signaling.onrender.com"
}
```

Use your real Render URL. No trailing slash.

```bash
git add frontend/public/config.json
git commit -m "Point frontend at the deployed signaling server"
git push
```

---

## Step 3 — Deploy the frontend (Cloudflare Pages)

1. Go to <https://dash.cloudflare.com> → **Workers & Pages → Create → Pages → Connect to Git**.
2. Pick the `ShareNow` repository.
3. Build settings:
   - **Framework preset**: `None`
   - **Build command**: `npm --prefix frontend ci && npm --prefix frontend run build`
   - **Build output directory**: `frontend/dist`
4. **Save and Deploy.**
5. Copy the URL, e.g. `https://sharenow.pages.dev`.

### Required: the SPA rewrite

Share links are real paths (`https://sharenow.pages.dev/3kh48up9c`), so every unknown path must
serve `index.html` or those links 404. Create **`frontend/public/_redirects`** containing:

```
/*    /index.html   200
```

Commit and push; Pages picks it up automatically. **Skip this and share links break** while the
6-digit key keeps working — a confusing half-failure, so do it now rather than debug it later.

---

## Step 4 — Lock the signaling server to your site

Back in Render → your service → **Environment**, add:

| Key | Value |
|---|---|
| `ALLOWED_ORIGINS` | `https://sharenow.pages.dev` |

Use your real Pages URL. This stops other sites using your signaling server. Render redeploys
automatically.

---

## Step 5 — Test it

1. Open your Pages URL on two devices.
2. Send a file with the 6-digit key.
3. Send another using the share link.
4. Check the transfer card says **Direct connection**, not *Relayed*.

---

## What to expect on the free tier

- **First pairing after a quiet spell takes 30–60 seconds** while Render wakes the service. That
  is the free tier working as designed, not a bug. It only affects pairing: once two peers are
  connected the file goes directly between them, and the test suite verifies a transfer survives
  the signaling server being killed outright mid-flight.
- **Transfers themselves never touch either host.** Neither Render's nor Cloudflare's bandwidth is
  consumed by your files, which is why a 100 GB transfer costs nothing to serve.
- **Rooms are held in memory.** A restart drops in-progress pairings; peers reconnect with the
  same key. Fine for one instance, which is all the free tier gives you anyway.

### Keeping it awake (optional)

A free uptime pinger (e.g. UptimeRobot) hitting `/healthz` every 10 minutes avoids the cold start.
Check Render's current free-tier terms before relying on it — they have limited monthly instance
hours, and a constant ping consumes them.

---

## Alternative: one service, no split

Simpler to set up, worse first-load. The backend already serves `frontend/dist` when it exists:

- **Build Command**: `npm --prefix backend ci && npm --prefix frontend ci && npm --prefix frontend run build`
- **Start Command**: `node backend/server.js`
- Set `frontend/public/config.json` to `{"signalingUrl": ""}` — an empty value means same-origin.

Everything is on one URL with no CORS to configure, but the page load itself now waits on the
cold start.

---

## Custom domain (optional, free)

Cloudflare Pages → your project → **Custom domains**. If the domain is already on Cloudflare it
is a couple of clicks, and HTTPS is issued automatically. Remember to add the new origin to
`ALLOWED_ORIGINS` on Render.
