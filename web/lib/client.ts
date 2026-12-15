"use client";
// Runtime config, Cognito sign-in (auth code + PKCE) and the API wrapper.
import { User, UserManager, WebStorageStateStore } from "oidc-client-ts";

export type Config = { region: string; apiUrl: string; authority: string; clientId: string; cognitoDomain: string };

let configP: Promise<Config> | null = null;
let umP: Promise<UserManager> | null = null;

export function config(): Promise<Config> {
  // one build serves any deployment: Terraform writes /config.json next to the site
  configP ??= fetch("/config.json", { cache: "no-store" }).then((r) => {
    if (!r.ok) throw new Error("config.json missing: copy `terraform output portal_config` to web/public/config.json");
    return r.json();
  });
  return configP;
}

export function users(): Promise<UserManager> {
  umP ??= config().then(
    (c) =>
      new UserManager({
        authority: c.authority,
        client_id: c.clientId,
        redirect_uri: `${location.origin}/auth/callback/`,
        post_logout_redirect_uri: `${location.origin}/`,
        response_type: "code",
        scope: "openid email profile",
        userStore: new WebStorageStateStore({ store: window.sessionStorage }),
        automaticSilentRenew: true, // uses the refresh token, no iframe
      }),
  );
  return umP;
}

export async function signIn(returnTo = location.pathname + location.search) {
  await (await users()).signinRedirect({ state: returnTo });
}

export async function signOut() {
  const [c, um] = await Promise.all([config(), users()]);
  await um.removeUser();
  // Cognito's /logout is not in the discovery document, so build it by hand
  location.href = `${c.cognitoDomain}/logout?client_id=${c.clientId}&logout_uri=${encodeURIComponent(location.origin + "/")}`;
}

export async function currentUser(): Promise<User | null> {
  const u = await (await users()).getUser();
  return u && !u.expired ? u : null;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const [c, u] = await Promise.all([config(), currentUser()]);
  if (!u) {
    await signIn();
    throw new ApiError(401, "signing in");
  }
  const r = await fetch(c.apiUrl + path, {
    method,
    headers: { authorization: `Bearer ${u.access_token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) await signIn();
  if (!r.ok) throw new ApiError(r.status, data.message ?? r.statusText);
  return data as T;
}

/** Browser -> S3 directly with the presigned POST; XHR because fetch has no upload progress. */
export function uploadToS3(post: { url: string; fields: Record<string, string> }, file: File, onProgress: (pct: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const form = new FormData();
    Object.entries(post.fields).forEach(([k, v]) => form.append(k, v));
    form.append("file", file); // must be last
    const xhr = new XMLHttpRequest();
    xhr.open("POST", post.url);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((100 * e.loaded) / e.total));
    xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error(`S3 rejected the upload (${xhr.status})`)));
    xhr.onerror = () => reject(new Error("network error during upload"));
    xhr.send(form);
  });
}

export const fmtBytes = (n?: number) =>
  n == null ? "–" : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;

export const fmtTime = (s?: string) => (s ? new Date(s).toLocaleString() : "–");

export const secondsBetween = (a?: string, b?: string) =>
  a ? ((b ? new Date(b) : new Date()).getTime() - new Date(a).getTime()) / 1000 : undefined;

/** Pipeline costs are fractions of a cent: show six decimals, never a misleading $0.00. */
export const fmtUsd = (n: number) => (n > 0 && n < 0.000001 ? "< $0.000001" : `$${n.toFixed(6)}`);

/** Lake objects download through a short-lived presigned GET. */
export async function download(key: string) {
  const { url } = await api<{ url: string }>("GET", `/lake/download?key=${encodeURIComponent(key)}`);
  location.href = url;
}
