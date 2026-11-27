# prashu.dev portfolio

Static portfolio (GitHub Pages) with a Google sign-in gate in front of the project cards.

```
index.html  style.css  app.js  config.js     the site
assets/favicon.svg                           icon
assets/profile.jpg                           YOUR PHOTO (add this, see below)
backend/auth-worker.js  wrangler.toml        auth gateway (Cloudflare Worker)
backend/gen-keys.mjs                         creates the signing key pair
backend/project-guard/guard_fastapi.py       drop-in guard for each project server
CNAME  LICENSE                               GitHub Pages domain, licence
```

## How the login works

```
Browser                    auth.prashu.dev (Worker)              Project server
  |  click card                  |                                      |
  |-- GET /auth/nonce ---------->|  (nonce bound to this browser)       |
  |<-- Google sign-in popup -----|                                      |
  |-- POST /auth/google -------->|  verifies Google's signature, aud,   |
  |   (Google ID token)          |  expiry, verified email, nonce       |
  |<-- HttpOnly session cookie --|                                      |
  |-- POST /launch {project} --->|  looks up URL in ITS OWN list        |
  |<-- {url + 60s signed ticket}-|                                      |
  |-- GET /auth/callback?ticket=... ------------------------------------>| verifies ticket with public key,
  |<-- 303 to "/" + project's own HttpOnly cookie ----------------------|  accepts it once, starts a session
```

The page never decides who may enter. A ticket is signed (ES256), lasts 60 seconds, names one
project, and can be used once. Project URLs are kept in `wrangler.toml`, not in the HTML.

## Setup (about 30 minutes)

1. **Google client ID**: Google Cloud Console, APIs & Services, Credentials, create an OAuth client of type
   *Web application*. Add `https://prashu.dev` under *Authorised JavaScript origins*. Configure the consent
   screen with the `email`, `profile` and `openid` scopes only. Copy the client ID.
2. **Keys**: `node backend/gen-keys.mjs`. Paste the PUBLIC line into `wrangler.toml` (`JWT_PUBLIC_JWK`).
   Store the PRIVATE line with `npx wrangler secret put JWT_PRIVATE_JWK`.
3. **Worker**: edit `wrangler.toml` (client ID, `PROJECTS`, optional `ALLOWED_EMAILS` / `ALLOWED_DOMAINS`),
   then `npx wrangler deploy`. The domain `prashu.dev` must be on your Cloudflare account so
   `auth.prashu.dev` can be attached. If your DNS is elsewhere, tell me and I will adapt it.
4. **Site**: put the same client ID in `config.js`. Commit and push.
5. **Each project server**: add `guard_fastapi.py`, set `PROJECT_ID`, `PROJECT_ORIGIN`, `SESSION_SECRET`,
   include the router and add `Depends(require_user)` to every route.
6. **Photo**: save your photo as `assets/profile.jpg` (square, 400x400 or larger).

## Keeping the user on the project page

After the callback, the project holds a session cookie containing `sub`, `email` and `name`. Use **`sub`
(the Google account ID) as the primary key** in your database for history, quotas and logs. Emails can
change, `sub` cannot. Look the rest up in your database instead of putting more into the cookie.
Never accept a user ID sent by the browser.

## Why the image and the "no longer available on 12/12/2026" message appeared

Two separate problems, both from LinkedIn:

* **Photo**: the old `<img>` pointed at a LinkedIn CDN link with `e=1786579200` in it. That is an expiry
  timestamp (August 2026), and the link is also signed, so it stopped working. LinkedIn also blocks
  hot-linking. Host the image yourself (`assets/profile.jpg`).
* **Message**: that text comes from LinkedIn's own profile-badge widget. LinkedIn is retiring it on
  12/12/2026. It is removed; the hero now has its own card and a normal LinkedIn button.

## Security notes

The gate on the web page is only a convenience. **The project servers must enforce the login themselves**,
because anyone can type a project URL. Checklist for each project:

* Every route that serves the app or calls an AI provider requires the session (including websockets and
  file downloads). Do not rely on hiding the URL.
* AI provider keys live only on the server. Never in JavaScript, never returned to the browser.
* Per-user limits keyed on `sub`: requests per minute, daily token or spend cap, maximum prompt size and
  `max_tokens`. Also set a hard monthly budget at the AI provider. This is what actually protects your bill.
* Close direct access at the network level where possible: only 443 open, and if you use Cloudflare, turn on
  the proxy and restrict the origin firewall to Cloudflare's IP ranges.
* No wildcard CORS (`*`) on project APIs. Allow only the project's own origin.
* Log `sub` with each AI call so abuse can be traced and a user blocked.
* Treat model output as untrusted: render it as text, not raw HTML.
* Send `Strict-Transport-Security`, `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: frame-ancestors 'none'` from the project servers.

Known limits of this design:

* Sessions are stateless, so signing out clears the cookie but a copied session stays valid until it
  expires (4 hours on the portfolio, 2 hours on a project). Shorten `SESSION_TTL_SECONDS` if that worries you.
* GitHub Pages cannot send response headers, so the portfolio relies on a meta CSP, which cannot set
  `frame-ancestors`. Others could therefore frame the portfolio. Fix by proxying through Cloudflare and adding a
  header rule, or moving to Cloudflare Pages.
* The auth worker uses any verified Google account unless you set `ALLOWED_EMAILS` or `ALLOWED_DOMAINS`.
  Per-project lists are possible with `"allow": [...]` inside `PROJECTS`.
* The key `JWT_PRIVATE_JWK` signs every ticket. To rotate it, generate a new pair, deploy, and restart
  project servers (they re-read the key set within five minutes).
* The browser console shows a warning about the blog iframe using `allow-scripts` with
  `allow-same-origin`. It is harmless here because the blog is on another origin; Blogger needs both.

## Removed from the original zip

`.idea/` (editor settings), `MAIN.py` (an unrelated COS/Excel desktop tool), and the old README (it described
a different project). `CNAME` and `LICENSE` are kept.
