/**
 * Auth gateway for prashu.dev (Cloudflare Worker, deploy at https://auth.prashu.dev)
 *
 * What it does
 *   1. Verifies the Google ID token the browser got from "Sign in with Google"
 *      (signature, issuer, audience, expiry, verified email, per-browser nonce).
 *   2. Starts a session in an HttpOnly cookie that page JavaScript cannot read.
 *   3. When a project card is clicked, returns a SHORT-LIVED, SIGNED ticket that is
 *      valid only for that one project. The project server verifies the ticket with
 *      the public key from /.well-known/jwks.json and starts its own session.
 *
 * Project URLs live here (env.PROJECTS), not in the web page, so the browser can
 * only be sent to addresses you listed. There is no open redirect.
 *
 * Endpoints
 *   GET  /auth/nonce               -> { nonce }          (call before showing the Google button)
 *   POST /auth/google              -> { user }           (body: { credential })
 *   GET  /auth/me                  -> { user } | 401
 *   POST /auth/logout              -> { ok: true }
 *   POST /launch                   -> { url }            (body: { project })
 *   GET  /.well-known/jwks.json    -> public key for project servers
 */

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const SESSION_COOKIE = "__Host-session";
const NONCE_COOKIE = "__Host-nonce";
const TICKET_TTL_SECONDS = 60;
const MAX_BODY_BYTES = 8 * 1024;

const te = new TextEncoder();
const td = new TextDecoder();

/* ---------------------------- base64url helpers ---------------------------- */
const b64uEncode = (bytes) => {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64uDecode = (str) => {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const jsonB64u = (obj) => b64uEncode(te.encode(JSON.stringify(obj)));
const parseB64uJson = (str) => JSON.parse(td.decode(b64uDecode(str)));

/* --------------------------- our own ES256 tokens -------------------------- */
let signKeyPromise, verifyKeyPromise;

function getSignKey(env) {
  signKeyPromise ??= crypto.subtle.importKey(
    "jwk",
    JSON.parse(env.JWT_PRIVATE_JWK),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  return signKeyPromise;
}
function getVerifyKey(env) {
  verifyKeyPromise ??= crypto.subtle.importKey(
    "jwk",
    JSON.parse(env.JWT_PUBLIC_JWK),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"]
  );
  return verifyKeyPromise;
}

async function signJwt(claims, env) {
  const kid = JSON.parse(env.JWT_PUBLIC_JWK).kid;
  const head = jsonB64u({ alg: "ES256", typ: "JWT", kid });
  const body = jsonB64u(claims);
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    await getSignKey(env),
    te.encode(`${head}.${body}`)
  );
  return `${head}.${body}.${b64uEncode(sig)}`;
}

/** Returns claims if the token is ours, unexpired and of the expected kind; otherwise null. */
async function verifyJwt(token, env, use) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    const header = parseB64uJson(parts[0]);
    if (header.alg !== "ES256") return null;
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      await getVerifyKey(env),
      b64uDecode(parts[2]),
      te.encode(`${parts[0]}.${parts[1]}`)
    );
    if (!ok) return null;
    const c = parseB64uJson(parts[1]);
    const now = Math.floor(Date.now() / 1000);
    if (c.iss !== env.ISSUER || c.use !== use || typeof c.exp !== "number" || c.exp <= now) return null;
    return c;
  } catch {
    return null;
  }
}

/* ------------------------- Google ID token verification -------------------- */
async function getGoogleKey(kid) {
  const res = await fetch(GOOGLE_JWKS_URL, { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!res.ok) throw new Error("jwks fetch failed");
  const { keys } = await res.json();
  const jwk = keys.find((k) => k.kid === kid && k.kty === "RSA");
  if (!jwk) throw new Error("unknown key id");
  return crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
}

async function verifyGoogleIdToken(idToken, env, expectedNonce) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw new Error("malformed token");
  const header = parseB64uJson(parts[0]);
  if (header.alg !== "RS256") throw new Error("unexpected alg");

  const key = await getGoogleKey(header.kid);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64uDecode(parts[2]),
    te.encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) throw new Error("bad signature");

  const c = parseB64uJson(parts[1]);
  const now = Math.floor(Date.now() / 1000);
  if (!GOOGLE_ISSUERS.includes(c.iss)) throw new Error("bad issuer");
  if (c.aud !== env.GOOGLE_CLIENT_ID) throw new Error("bad audience");
  if (typeof c.exp !== "number" || c.exp <= now) throw new Error("expired");
  if (typeof c.iat === "number" && c.iat > now + 60) throw new Error("issued in the future");
  if (c.email_verified !== true) throw new Error("email not verified");
  if (!c.sub || !c.email) throw new Error("missing identity");
  if (!expectedNonce || c.nonce !== expectedNonce) throw new Error("nonce mismatch");
  return c;
}

/* --------------------------------- helpers --------------------------------- */
const csv = (s) => String(s || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

function isAllowedUser(email, env) {
  const emails = csv(env.ALLOWED_EMAILS);
  const domains = csv(env.ALLOWED_DOMAINS);
  if (!emails.length && !domains.length) return true; // any verified Google account
  const e = email.toLowerCase();
  return emails.includes(e) || domains.includes(e.split("@")[1]);
}

function getCookie(req, name) {
  const header = req.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
const setCookie = (name, value, maxAge) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

function corsHeaders(req, env) {
  const origin = req.headers.get("Origin");
  if (origin && origin === env.SITE_ORIGIN) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
    };
  }
  return { Vary: "Origin" };
}

function json(req, env, status, data, extra = {}) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders(req, env),
  });
  for (const [k, v] of Object.entries(extra)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else headers.set(k, v);
  }
  return new Response(JSON.stringify(data), { status, headers });
}

/** State-changing requests must come from our own site. */
const fromOurSite = (req, env) => req.headers.get("Origin") === env.SITE_ORIGIN;

async function readJson(req) {
  const len = Number(req.headers.get("Content-Length") || 0);
  if (len > MAX_BODY_BYTES) throw new Error("too large");
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) throw new Error("too large");
  return JSON.parse(text);
}

const publicUser = (c) => ({ name: c.name || "", email: c.email, picture: c.picture || "" });

async function currentSession(req, env) {
  const token = getCookie(req, SESSION_COOKIE);
  return token ? verifyJwt(token, env, "session") : null;
}

/* --------------------------------- routes ---------------------------------- */
async function handle(req, env) {
  const url = new URL(req.url);
  const now = Math.floor(Date.now() / 1000);

  if (req.method === "OPTIONS") {
    if (req.headers.get("Origin") !== env.SITE_ORIGIN) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers: corsHeaders(req, env) });
  }

  // Public key for project servers (no cookies, no secrets).
  if (req.method === "GET" && url.pathname === "/.well-known/jwks.json") {
    const pub = JSON.parse(env.JWT_PUBLIC_JWK);
    return new Response(JSON.stringify({ keys: [{ ...pub, use: "sig", alg: "ES256" }] }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
    });
  }

  if (req.method === "GET" && url.pathname === "/auth/nonce") {
    const nonce = b64uEncode(crypto.getRandomValues(new Uint8Array(18)));
    const cookie = await signJwt({ iss: env.ISSUER, use: "nonce", n: nonce, iat: now, exp: now + 300 }, env);
    return json(req, env, 200, { nonce }, { "Set-Cookie": setCookie(NONCE_COOKIE, cookie, 300) });
  }

  if (req.method === "POST" && url.pathname === "/auth/google") {
    if (!fromOurSite(req, env)) return json(req, env, 403, { error: "forbidden" });
    let body;
    try { body = await readJson(req); } catch { return json(req, env, 400, { error: "bad_request" }); }

    const nonceCookie = getCookie(req, NONCE_COOKIE);
    const nonceClaims = nonceCookie ? await verifyJwt(nonceCookie, env, "nonce") : null;
    if (!nonceClaims) return json(req, env, 400, { error: "nonce_missing" });

    let g;
    try {
      g = await verifyGoogleIdToken(body.credential, env, nonceClaims.n);
    } catch (err) {
      console.log("google token rejected:", err.message); // reason stays in server logs only
      return json(req, env, 401, { error: "invalid_token" });
    }
    if (!isAllowedUser(g.email, env)) return json(req, env, 403, { error: "not_allowed" });

    const ttl = Number(env.SESSION_TTL_SECONDS) || 4 * 3600;
    const session = await signJwt(
      { iss: env.ISSUER, use: "session", sub: g.sub, email: g.email, name: g.name || "", picture: g.picture || "", iat: now, exp: now + ttl },
      env
    );
    return json(req, env, 200, { user: publicUser(g) }, {
      "Set-Cookie": [setCookie(SESSION_COOKIE, session, ttl), setCookie(NONCE_COOKIE, "", 0)], // nonce is single use
    });
  }

  if (req.method === "GET" && url.pathname === "/auth/me") {
    const s = await currentSession(req, env);
    return s ? json(req, env, 200, { user: publicUser(s) }) : json(req, env, 401, { error: "no_session" });
  }

  if (req.method === "POST" && url.pathname === "/auth/logout") {
    if (!fromOurSite(req, env)) return json(req, env, 403, { error: "forbidden" });
    return json(req, env, 200, { ok: true }, { "Set-Cookie": [setCookie(SESSION_COOKIE, "", 0), setCookie(NONCE_COOKIE, "", 0)] });
  }

  if (req.method === "POST" && url.pathname === "/launch") {
    if (!fromOurSite(req, env)) return json(req, env, 403, { error: "forbidden" });
    const s = await currentSession(req, env);
    if (!s) return json(req, env, 401, { error: "no_session" });

    let body;
    try { body = await readJson(req); } catch { return json(req, env, 400, { error: "bad_request" }); }

    const projects = JSON.parse(env.PROJECTS || "{}");
    const id = typeof body.project === "string" ? body.project : "";
    if (!Object.prototype.hasOwnProperty.call(projects, id)) return json(req, env, 404, { error: "unknown_project" });
    const project = projects[id];

    // Optional per-project allow-list, e.g. "allow": ["me@gmail.com"]
    if (Array.isArray(project.allow) && !project.allow.map((x) => x.toLowerCase()).includes(s.email.toLowerCase())) {
      return json(req, env, 403, { error: "not_allowed" });
    }

    const callback = new URL(project.callback);
    if (callback.protocol !== "https:") return json(req, env, 500, { error: "misconfigured" });

    const ticket = await signJwt(
      {
        iss: env.ISSUER,
        aud: callback.origin, // only the project at this origin should accept it
        use: "ticket",
        project: id,
        jti: crypto.randomUUID(), // lets the project reject a replayed ticket
        sub: s.sub, // stable Google user id: use this as the primary key
        email: s.email,
        email_verified: true,
        name: s.name,
        picture: s.picture,
        iat: now,
        exp: now + TICKET_TTL_SECONDS,
      },
      env
    );
    callback.searchParams.set("ticket", ticket);
    return json(req, env, 200, { url: callback.href });
  }

  return json(req, env, 404, { error: "not_found" });
}

export default {
  async fetch(req, env) {
    // Optional: uncomment after adding a rate-limit binding (see wrangler.toml).
    // const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    // const { success } = await env.RL.limit({ key: ip });
    // if (!success) return json(req, env, 429, { error: "slow_down" });
    try {
      return await handle(req, env);
    } catch (err) {
      console.log("unhandled:", err && err.message);
      return json(req, env, 500, { error: "server_error" });
    }
  },
};
