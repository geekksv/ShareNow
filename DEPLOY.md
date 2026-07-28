# Deploying ShareNow for free

One free **Render** web service runs the whole thing — the signaling server *and* the built
frontend, on a single URL. No second host, no CORS to configure, no build-time settings.

That works because `backend/server.js` serves `frontend/dist` when it exists, registering
`express.static` **before** the SPA fallback. Real files like `/sw.js` and `/assets/*` are served
directly, and only unknown paths fall through to `index.html` — which is what makes share links
(`https://your-app.onrender.com/3kh48up9c`) resolve.

**Cost: $0. No credit card.**

**The trade-off:** Render's free tier spins a service down after 15 minutes idle and takes about a
minute to wake. With everything on one service that wait applies to *loading the page*. See
[Keeping it awake](#keeping-it-awake) — and read the instance-hours maths there before you set a
pinger to run around the clock.

---

## Step 1 — Create the service

1. Go to <https://dashboard.render.com> and sign up with GitHub.
2. **New → Web Service**, connect the `geekksv/ShareNow` repository.
3. Fill in:
   - **Name**: `sharenow`
   - **Region**: whichever is closest to you
   - **Branch**: `main`
   - **Runtime**: `Node`
   - **Build Command**:
     ```
     npm --prefix backend ci && npm --prefix frontend ci && npm --prefix frontend run build
     ```
   - **Start Command**:
     ```
     node backend/server.js
     ```
   - **Instance Type**: **Free**
4. Under **Advanced**, set **Health Check Path** to `/healthz`.
5. **Create Web Service** and wait for the first build.

> The repo has `render.yaml`, so **New → Blueprint** works too and fills all of this in for you.

The Node version is pinned by `.node-version` at the repo root. Don't remove it — Render's default
Node can be older than the frontend build requires.

### Check it

| URL | Expected |
|---|---|
| `/healthz` | `ok` |
| `/` | the app |
| `/anything123` | the app (share links resolve) |

**Nothing else to configure.** `frontend/public/config.json` ships with an empty `signalingUrl`,
which the app resolves to whatever host served the page. There is no post-deploy edit.

---

## Step 2 — Lock it to your own origin

Render → your service → **Environment** → add:

| Key | Value |
|---|---|
| `ALLOWED_ORIGINS` | `https://sharenow.onrender.com` |

Use your real URL, no trailing slash. This stops another website pointing its frontend at your
signaling server and spending your instance hours.

This is enforced on the WebSocket handshake itself, not merely through CORS headers — CORS does not
apply to WebSocket connections, so a CORS-only allowlist would enforce nothing. There is a test
covering exactly that.

---

## Step 3 — Test it

1. Open your Render URL on two devices.
2. Send a file using the 6-digit key.
3. Send another using the share link.
4. Check the transfer card says **Direct connection**, not *Relayed*, and that it reports
   **Verified** when the transfer finishes.

---

## Reliable cross-network connections (optional TURN)

Most transfers connect directly, peer-to-peer, and no server sees a byte. But some networks —
typically a phone on mobile data talking to a laptop on Wi-Fi behind a strict NAT/firewall — can
only connect through a **TURN relay**. ShareNow ships with the free community Open Relay pool as a
best-effort fallback, but it is a tiny shared quota and is often unavailable, so those connections
can fail with *"Couldn't connect to the other device."*

To make cross-network connections reliable, add your own TURN server to `config.json`. When
`iceServers` is present it **replaces** the built-in defaults, so include STUN too:

```json
{
  "signalingUrl": "",
  "iceServers": [
    { "urls": "stun:stun.l.google.com:19302" },
    {
      "urls": ["turn:your-turn-host:3478", "turn:your-turn-host:3478?transport=tcp"],
      "username": "YOUR_USERNAME",
      "credential": "YOUR_CREDENTIAL"
    }
  ]
}
```

A free [metered.ca](https://www.metered.ca/tools/openrelay/) account (50 GB/month) gives you a real
key in a minute; [Cloudflare Calls](https://developers.cloudflare.com/calls/turn/) and a self-hosted
[coturn](https://github.com/coturn/coturn) are the other common options. Edit `config.json`, redeploy
(it's a static file — no rebuild needed), and reload. Relayed transfers show **Relayed** on the
card, so you can confirm it's being used.

---

## Keeping it awake

A free service sleeps after 15 minutes idle. To avoid the ~1 minute wake, have something request
`/healthz` on a schedule.

**Use [cron-job.org](https://cron-job.org/en/)** — genuinely free with no paid tier, unlimited
jobs, intervals down to one minute.

1. Sign up, **Create cronjob**.
2. URL: `https://sharenow.onrender.com/healthz`
3. Schedule: **every 10 minutes**
4. Save.

The request is a plain `GET` with no headers, body or authentication, so any free pinger will do —
you never need a tier that unlocks request options. [UptimeRobot](https://uptimerobot.com/) also
works, but its free plan is restricted to personal, non-commercial use and only checks every 5
minutes.

### Read this before pinging 24/7

Render gives **750 free instance hours per calendar month per workspace**. A sleeping service uses
none. If you exhaust them, **Render suspends every free web service in your workspace until the
next month.**

A 31-day month is **744 hours**. So keeping this awake around the clock spends 744 of your 750 —
it fits, with six hours of margin for the entire month, and only if this is the only free service
in the workspace. Add a second one and everything gets suspended.

**Recommended: restrict the pinger to the hours you'd actually use it** — cron-job.org lets you
limit a job to a daily time window. 08:00–24:00 costs roughly 496 hours/month and leaves ~250 in
reserve. The only cost is a one-minute wake for someone opening it at 3am.

Two things to expect:

- cron-job.org times out at 30 seconds, but a cold start takes ~60. A ping that *wakes* the service
  will be reported as failed even though it did trigger the boot. Don't chase those.
- A deploy or a Render-side restart still cold-starts regardless of pinging.

---

## What this costs Render

Nothing beyond the signaling messages. **Transfers never touch the server** — once two browsers are
connected the file goes directly between them, so a 100 GB transfer consumes no hosting bandwidth.
That is the whole reason this can be free at any file size.

Rooms are held in memory, so a restart drops in-progress pairings and peers reconnect with the same
key. Fine for a single instance, which is all the free tier provides.

---

## Optional: split hosting to remove the cold start

If the wake-up becomes annoying, move the frontend to a static host that is always on, and leave
only signaling on Render. The page then loads instantly and only *pairing* waits.

1. **Cloudflare Pages** → connect the repo.
   - Build command: `npm --prefix frontend ci && npm --prefix frontend run build`
   - Output directory: `frontend/dist`
2. Set `frontend/public/config.json` to your Render URL:
   ```json
   { "signalingUrl": "https://sharenow.onrender.com" }
   ```
3. Add the Pages URL to `ALLOWED_ORIGINS` on Render.

`frontend/public/_redirects` already contains the SPA rewrite Pages and Netlify need for share
links. It is inert on Render, which is why it can sit in the repo unused.

---

## Custom domain (free)

Render → your service → **Settings → Custom Domains**. HTTPS is issued automatically. Add the new
origin to `ALLOWED_ORIGINS` afterwards.
