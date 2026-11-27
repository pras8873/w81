(() => {
  "use strict";

  const cfg = window.SITE_CONFIG || {};
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  /* ------------------------------------------------------------------ *
   * 1. Navigation (hash based, so each tab can be linked to directly)
   * ------------------------------------------------------------------ */
  const sections = $$(".section");
  const navLinks = $$(".nav-links a");
  const validTabs = sections.map((s) => s.id);

  function show(tab) {
    if (!validTabs.includes(tab)) tab = "home";
    sections.forEach((s) => s.classList.toggle("active", s.id === tab));
    navLinks.forEach((a) => a.classList.toggle("active", a.dataset.target === tab));
    if (tab === "creative") loadBlog();
    window.scrollTo({ top: 0 });
  }

  window.addEventListener("hashchange", () => show(location.hash.slice(1)));
  $$("[data-target]").forEach((a) =>
    a.addEventListener("click", (e) => {
      e.preventDefault();
      history.pushState(null, "", "#" + a.dataset.target);
      show(a.dataset.target);
    })
  );
  $$("[data-goto]").forEach((b) =>
    b.addEventListener("click", () => {
      history.pushState(null, "", "#" + b.dataset.goto);
      show(b.dataset.goto);
    })
  );
  show(location.hash.slice(1));

  /* ------------------------------------------------------------------ *
   * 2. Portrait fallback (initials show if assets/profile.jpg is missing)
   * ------------------------------------------------------------------ */
  const portrait = $("#portrait-img");
  const hidePortrait = () => portrait.classList.add("broken");
  portrait.addEventListener("error", hidePortrait);
  if (portrait.complete && portrait.naturalWidth === 0) hidePortrait();

  /* ------------------------------------------------------------------ *
   * 3. Creative tab: embed the blog the first time the tab is opened
   * ------------------------------------------------------------------ */
  const frame = $("#blog-frame");
  const frameLoading = $("#frame-loading");
  let blogRequested = false;

  function loadBlog() {
    if (blogRequested) return;
    blogRequested = true;
    frame.addEventListener("load", () => frameLoading.classList.add("done"), { once: true });
    frame.src = frame.dataset.src;
    setTimeout(() => {
      if (!frameLoading.classList.contains("done")) {
        frameLoading.textContent = "Still loading. If nothing appears, use “Open in a new tab” above.";
      }
    }, 10000);
  }

  /* ------------------------------------------------------------------ *
   * 4. Google sign-in and project launch
   *
   * The browser never decides who is allowed in. It only hands Google's
   * signed ID token to the auth server, which verifies it, sets an HttpOnly
   * session cookie, and later returns a short-lived signed ticket for the
   * one project that was clicked. The project server verifies that ticket.
   * ------------------------------------------------------------------ */
  const dialog = $("#signin-dialog");
  const signinBtn = $("#signin-btn");
  const signoutBtn = $("#signout-btn");
  const userChip = $("#user-chip");
  const userName = $("#user-name");
  const userAvatar = $("#user-avatar");
  const signinError = $("#signin-error");
  const projectsStatus = $("#projects-status");

  let currentUser = null;
  let pendingProject = null;
  let gsiPromise = null;

  const isConfigured = () =>
    cfg.GOOGLE_CLIENT_ID &&
    !cfg.GOOGLE_CLIENT_ID.startsWith("REPLACE") &&
    cfg.AUTH_API;

  async function api(path, body) {
    const res = await fetch(cfg.AUTH_API + path, {
      method: body === undefined ? "GET" : "POST",
      credentials: "include",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* empty body */ }
    return { ok: res.ok, status: res.status, data };
  }

  function renderUser(user) {
    currentUser = user;
    signinBtn.hidden = !!user;
    userChip.hidden = !user;
    if (!user) { userName.textContent = ""; userAvatar.hidden = true; return; }
    userName.textContent = user.name || user.email || "Signed in";
    let showPic = false;
    try {
      const u = new URL(user.picture);
      showPic = u.protocol === "https:" && u.hostname.endsWith(".googleusercontent.com");
    } catch (_) { /* no picture */ }
    if (showPic) { userAvatar.src = user.picture; userAvatar.hidden = false; }
    else userAvatar.hidden = true;
  }

  function loadGsi() {
    if (gsiPromise) return gsiPromise;
    gsiPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.async = true;
      s.onload = resolve;
      s.onerror = () => { gsiPromise = null; reject(new Error("Could not load Google sign-in.")); };
      document.head.appendChild(s);
    });
    return gsiPromise;
  }

  function setSigninError(msg) { signinError.textContent = msg || ""; }

  async function openSignIn() {
    setSigninError("");
    if (!dialog.open) dialog.showModal();
    const slot = $("#google-btn");
    slot.textContent = "";

    if (!isConfigured()) {
      setSigninError("Sign-in is not set up yet. Add the Google client ID in config.js.");
      return;
    }
    try {
      await loadGsi();
      // A fresh nonce ties Google's token to this browser, so a stolen token cannot be replayed.
      const n = await api("/auth/nonce");
      if (!n.ok) throw new Error("The sign-in service is not reachable. Try again in a moment.");
      window.google.accounts.id.initialize({
        client_id: cfg.GOOGLE_CLIENT_ID,
        callback: onGoogleCredential,
        nonce: n.data.nonce,
        auto_select: false,
        cancel_on_tap_outside: true,
        use_fedcm_for_prompt: true,
      });
      window.google.accounts.id.renderButton(slot, {
        theme: "filled_black", size: "large", shape: "pill", text: "continue_with", width: 280,
      });
    } catch (err) {
      setSigninError(err.message || "Sign-in could not start.");
    }
  }

  async function onGoogleCredential(response) {
    setSigninError("");
    try {
      const r = await api("/auth/google", { credential: response.credential });
      if (r.status === 403) { setSigninError("This Google account is not allowed to open the projects."); return; }
      if (!r.ok) { setSigninError("Sign-in failed. Please try again."); openSignIn(); return; }
      renderUser(r.data.user);
      const id = pendingProject;
      pendingProject = null;
      dialog.close();
      if (id) launch(id);
    } catch (_) {
      setSigninError("Could not reach the sign-in service. Try again in a moment.");
    }
  }

  function setProjectsStatus(msg) { projectsStatus.textContent = msg || ""; }

  async function launch(projectId) {
    setProjectsStatus("Opening project…");
    try {
      const r = await api("/launch", { project: projectId });
      if (r.status === 401) {
        renderUser(null);
        pendingProject = projectId;
        setProjectsStatus("");
        openSignIn();
        return;
      }
      if (r.status === 403) { setProjectsStatus("Your account does not have access to this project."); return; }
      if (r.status === 404) { setProjectsStatus("This project is not available yet."); return; }
      if (!r.ok || !r.data || !r.data.url) { setProjectsStatus("Could not open the project. Please try again."); return; }

      // Defence in depth: only ever navigate to https URLs on hosts we expect.
      const target = new URL(r.data.url);
      const hostOk = (cfg.ALLOWED_PROJECT_HOSTS || []).includes(target.hostname);
      if (target.protocol !== "https:" || !hostOk) {
        setProjectsStatus("Blocked: the project address was not on the allowed list.");
        return;
      }
      window.location.assign(target.href);
    } catch (_) {
      setProjectsStatus("Could not reach the server. Check your connection and try again.");
    }
  }

  // Every project card goes through the gate. Nothing links straight to a project.
  $$("[data-project]").forEach((card) =>
    card.addEventListener("click", (e) => {
      e.preventDefault();
      const id = card.dataset.project;
      if (currentUser) launch(id);
      else { pendingProject = id; openSignIn(); }
    })
  );

  signinBtn.addEventListener("click", () => { pendingProject = null; openSignIn(); });
  signoutBtn.addEventListener("click", async () => {
    try { await api("/auth/logout", {}); } catch (_) { /* cookie expires on its own */ }
    renderUser(null);
    if (window.google && window.google.accounts) window.google.accounts.id.disableAutoSelect();
    setProjectsStatus("Signed out.");
  });
  dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
  // Closing the dialog without signing in cancels the pending project.
  dialog.addEventListener("close", () => { pendingProject = null; });

  // Restore an existing session (HttpOnly cookie) on page load.
  if (isConfigured()) {
    api("/auth/me").then((r) => { if (r.ok) renderUser(r.data.user); }).catch(() => {});
  }

  /* ------------------------------------------------------------------ *
   * 5. Contact form: opens the visitor's own mail app (nothing is posted)
   * ------------------------------------------------------------------ */
  const form = $("#contact-form");
  const formStatus = $("#form-status");
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = form.elements.name.value.trim();
    const message = form.elements.message.value.trim();
    if (!name || !message) { formStatus.textContent = "Please add your name and a message."; return; }
    const subject = encodeURIComponent("Portfolio message from " + name);
    const body = encodeURIComponent(message + "\n\n" + name);
    formStatus.textContent = "Opening your mail app…";
    window.location.href = "mailto:" + cfg.CONTACT_EMAIL + "?subject=" + subject + "&body=" + body;
  });

  /* ------------------------------------------------------------------ *
   * 6. Privacy dialog
   * ------------------------------------------------------------------ */
  const privacy = $("#privacy-dialog");
  $("#privacy-open").addEventListener("click", () => privacy.showModal());
  privacy.addEventListener("click", (e) => { if (e.target === privacy) privacy.close(); });
  $("#privacy-from-signin").addEventListener("click", () => { dialog.close(); privacy.showModal(); });
})();
