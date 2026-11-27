/*
 * Public site settings. Nothing in this file is secret.
 * (The Google client ID and the auth API address are meant to be public.)
 */
window.SITE_CONFIG = {
  // From Google Cloud Console -> APIs & Services -> Credentials -> OAuth client (Web).
  // Authorised JavaScript origin must include https://prashu.dev
  GOOGLE_CLIENT_ID: "575610715095-bipe7uhceve6hfs8cpjhto53ltlrb2d0.apps.googleusercontent.com",

  // Where backend/auth-worker.js is deployed. Must be a sub-domain of prashu.dev
  // so the session cookie counts as first-party. If you change this, also change
  // connect-src in the Content-Security-Policy meta tag in index.html.
  AUTH_API: "https://auth.prashu.dev",

  // Defence in depth: the browser will only navigate to project URLs on these hosts,
  // even if the auth server were ever to return something else.
  ALLOWED_PROJECT_HOSTS: ["metallurgy.prashu.dev", "yt.prashu.dev"],

  // Where the contact form opens your mail app.
  CONTACT_EMAIL: "21f2000973@ds.study.iitm.ac.in"
};
