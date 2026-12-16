"use client";
// Runtime config, sign-in straight against the Cognito user pool API (no SDK), and the API wrapper.
// Passwords go from the browser to Cognito over TLS and nowhere else; tokens live in sessionStorage (one tab).

export type Config = { region: string; apiUrl: string; authority: string; clientId: string };
export type Session = { email: string; accessToken: string; idToken: string; refreshToken: string; expiresAt: number };

let configP: Promise<Config> | null = null;

export function config(): Promise<Config> {
  // one build serves any deployment: Terraform writes /config.json next to the site
  configP ??= fetch("/config.json", { cache: "no-store" }).then((r) => {
    if (!r.ok) throw new Error("config.json missing: copy `terraform output portal_config` to web/public/config.json");
    return r.json();
  });
  return configP;
}

/** A Cognito error keeps its type (NotAuthorizedException, CodeMismatchException...) so forms can react to it. */
export class AuthError extends Error {
  constructor(public type: string, message: string) {
    super(message);
  }
}

/** One call to the Cognito user pool API: the same JSON endpoint the AWS SDK uses. */
export async function cognito<T = any>(action: string, body: Record<string, unknown>): Promise<T> {
  const c = await config();
  const r = await fetch(`https://cognito-idp.${c.region}.amazonaws.com/`, {
    method: "POST",
    headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": `AWSCognitoIdentityProviderService.${action}` },
    body: JSON.stringify({ ClientId: c.clientId, ...body }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new AuthError(String(data.__type ?? "Error").split("#").pop()!, data.message ?? r.statusText);
  return data as T;
}

const KEY = "droplake.session";
const claims = (jwt: string) => JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));

function save(r: { AccessToken: string; IdToken: string; ExpiresIn: number; RefreshToken?: string }, refreshToken?: string) {
  const s: Session = {
    email: claims(r.IdToken).email,
    accessToken: r.AccessToken,
    idToken: r.IdToken,
    refreshToken: r.RefreshToken ?? refreshToken ?? "",
    expiresAt: Date.now() + r.ExpiresIn * 1000,
  };
  sessionStorage.setItem(KEY, JSON.stringify(s));
  return s;
}

export async function passwordSignIn(email: string, password: string) {
  const r = await cognito("InitiateAuth", { AuthFlow: "USER_PASSWORD_AUTH", AuthParameters: { USERNAME: email, PASSWORD: password } });
  if (!r.AuthenticationResult) throw new AuthError("Challenge", `Cognito asked for ${r.ChallengeName}, which this portal does not support.`);
  return save(r.AuthenticationResult);
}

let refreshing: Promise<Session | null> | null = null;

/** The signed-in session, refreshed a minute before the 1-hour access token runs out. */
export async function currentUser(): Promise<Session | null> {
  const raw = sessionStorage.getItem(KEY);
  if (!raw) return null;
  const s: Session = JSON.parse(raw);
  if (s.expiresAt - Date.now() > 60_000) return s;
  refreshing ??= cognito("InitiateAuth", { AuthFlow: "REFRESH_TOKEN_AUTH", AuthParameters: { REFRESH_TOKEN: s.refreshToken } })
    .then((r) => save(r.AuthenticationResult, s.refreshToken))
    .catch(() => (sessionStorage.removeItem(KEY), null))
    .finally(() => (refreshing = null));
  return refreshing;
}

/** Send the visitor to the sign-in page, then back to where they were. */
export function signIn(returnTo = location.pathname + location.search, mode: "sign-in" | "sign-up" = "sign-in") {
  location.assign(`/auth/?mode=${mode}&next=${encodeURIComponent(returnTo)}`);
}

export async function signOut() {
  const raw = sessionStorage.getItem(KEY);
  sessionStorage.removeItem(KEY);
  if (raw) await cognito("RevokeToken", { Token: JSON.parse(raw).refreshToken }).catch(() => {}); // kills the refresh token server-side
  location.assign("/");
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const [c, u] = await Promise.all([config(), currentUser()]);
  if (!u) {
    signIn();
    throw new ApiError(401, "signing in");
  }
  const r = await fetch(c.apiUrl + path, {
    method,
    headers: { authorization: `Bearer ${u.accessToken}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) signIn();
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
