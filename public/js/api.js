(() => {
  "use strict";

  let csrf = "";
  let bootPromise = null;

  function setCsrf(value) {
    if (value) csrf = value;
  }

  function cookie(name) {
    const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : "";
  }

  async function request(path, options = {}) {
    const init = { credentials: "same-origin", ...options };
    init.headers = { Accept: "application/json", ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}), ...(options.headers || {}) };
    if (init.method && init.method !== "GET") init.headers["X-CSRF-Token"] = csrf || cookie("orbit_csrf");
    if (options.body !== undefined && typeof options.body !== "string") init.body = JSON.stringify(options.body);
    const response = await fetch(path, init);
    let data = null;
    try { data = await response.json(); } catch { /* non-json */ }
    if (response.status === 428 && data?.reauth && !options._reauth) {
      const code = window.prompt("Enter your authenticator code to confirm this action:");
      if (code) {
        const confirm = await fetch("/api/admin/reauth", {
          method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || cookie("orbit_csrf") },
          body: JSON.stringify({ code })
        });
        if (confirm.ok) return request(path, { ...options, _reauth: true });
      }
    }
    if (!response.ok) {
      const error = new Error(data?.error || `Request failed (${response.status}).`);
      error.status = response.status;
      error.data = data;
      if (response.status === 401) window.dispatchEvent(new Event("orbit:unauthorized"));
      throw error;
    }
    if (data?.csrf) setCsrf(data.csrf);
    return data;
  }

  const get = (path) => request(path);
  const post = (path, body) => request(path, { method: "POST", body: body ?? {} });
  async function postForm(path, data) {
    const init = { method: "POST", credentials: "same-origin", body: data };
    init.headers = { Accept: "application/json", "X-CSRF-Token": csrf || cookie("orbit_csrf") };
    const response = await fetch(path, init);
    let payload = null;
    try { payload = await response.json(); } catch { /* non-json */ }
    if (!response.ok) {
      const error = new Error(payload?.error || `Request failed (${response.status}).`);
      error.status = response.status;
      error.data = payload;
      if (response.status === 401) window.dispatchEvent(new Event("orbit:unauthorized"));
      throw error;
    }
    if (payload?.csrf) setCsrf(payload.csrf);
    return payload;
  }
  const patch = (path, body) => request(path, { method: "PATCH", body: body ?? {} });
  const put = (path, body) => request(path, { method: "PUT", body: body ?? {} });
  const del = (path) => request(path, { method: "DELETE" });

  async function bootstrap() {
    if (!bootPromise) bootPromise = get("/api/bootstrap");
    const data = await bootPromise;
    setCsrf(data.csrf);
    return data;
  }
  function refreshBootstrap() { bootPromise = null; return bootstrap(); }

  const api = { get, post, postForm, patch, put, del, bootstrap, refreshBootstrap, setCsrf };
  if (typeof window !== "undefined") window.OrbitAPI = api;
})();
