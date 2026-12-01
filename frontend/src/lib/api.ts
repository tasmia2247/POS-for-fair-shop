/**
 * Typed API client. All requests go to the same origin (/api/v1 is proxied to the API),
 * authenticated by HttpOnly cookies. State-changing requests carry the CSRF token, and
 * an expired access token is refreshed once, transparently.
 */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
    public requestId?: string,
  ) {
    super(message);
  }
}

export interface Page<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

const BASE = "/api/v1";

function csrfToken(): string {
  if (typeof document === "undefined") return "";
  const m = document.cookie.match(/(?:^|;\s*)afps_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

/**
 * Renews the session. Refresh tokens rotate on use, so only one renewal may run at a
 * time: within a tab via the shared promise, and across tabs via a Web Lock. A tab that
 * waited for the lock first checks whether another tab has already renewed the cookies.
 */
async function renew(): Promise<boolean> {
  const stillValid = await fetch(`${BASE}/auth/me`, { credentials: "same-origin", cache: "no-store" }).catch(() => null);
  if (stillValid?.ok) return true;
  const refreshed = await fetch(`${BASE}/auth/refresh`, { method: "POST", credentials: "same-origin" }).catch(() => null);
  return !!refreshed?.ok;
}

async function renewExclusively(): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return await navigator.locks.request("afps-session-refresh", renew);
  }
  return renew();
}

let refreshing: Promise<boolean> | null = null;
function refreshSession(): Promise<boolean> {
  refreshing ??= renewExclusively()
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

async function toError(res: Response): Promise<ApiError> {
  let body: { code?: string; message?: string; details?: unknown; requestId?: string } = {};
  try {
    body = await res.json();
  } catch {
    // non-JSON error body
  }
  return new ApiError(res.status, body.code ?? "ERROR", body.message ?? `Request failed (${res.status})`, body.details, body.requestId);
}

async function send(method: string, url: string, body?: unknown, retry = true): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET") headers["X-CSRF-Token"] = csrfToken();
  const res = await fetch(BASE + url, {
    method,
    headers,
    credentials: "same-origin",
    cache: "no-store",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && retry && !url.startsWith("/auth/login") && !url.startsWith("/auth/refresh")) {
    if (await refreshSession()) return send(method, url, body, false);
    if (typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
      // Session is gone: a deliberate full page load drops all in-memory state of the old session.
      const login = new URL("/login", window.location.origin);
      login.searchParams.set("next", window.location.pathname);
      window.location.replace(login.href);
    }
  }
  return res;
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await send(method, url, body);
  if (!res.ok) throw await toError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Builds a query string, skipping empty values. */
export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

function saveBlob(blob: Blob, filename: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

async function download(method: string, url: string, body?: unknown): Promise<Response> {
  const res = await send(method, url, body);
  if (!res.ok) throw await toError(res);
  const disposition = res.headers.get("Content-Disposition") ?? "";
  const name = /filename="?([^";]+)"?/.exec(disposition)?.[1] ?? "export";
  saveBlob(await res.blob(), name);
  return res;
}

export const api = {
  get: <T>(url: string) => request<T>("GET", url),
  post: <T>(url: string, body?: unknown) => request<T>("POST", url, body ?? {}),
  patch: <T>(url: string, body?: unknown) => request<T>("PATCH", url, body ?? {}),
  put: <T>(url: string, body?: unknown) => request<T>("PUT", url, body ?? {}),
  delete: <T>(url: string) => request<T>("DELETE", url),
  /** Downloads a file response (exports) and returns the raw response for its headers. */
  download: (url: string) => download("GET", url),
  downloadPost: (url: string, body: unknown) => download("POST", url, body),
};

export const errorMessage = (e: unknown): string => {
  if (e instanceof ApiError) {
    const details = Array.isArray(e.details) ? `: ${e.details.join("; ")}` : "";
    return `${e.message}${details}`;
  }
  return e instanceof Error ? e.message : "Something went wrong";
};
