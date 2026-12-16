import { friendlyErrorMessage } from "@/lib/errors";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly details?: unknown,
    readonly correlationId?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function toApiError(message: string, status: number, code?: string, details?: unknown, correlationId?: string) {
  const draft = new ApiError(message, status, code, details, correlationId);
  return new ApiError(friendlyErrorMessage(draft, "Something went wrong. Please try again."), status, code, details, correlationId);
}

function csrfToken() {
  if (typeof document === "undefined") return "";
  const raw = document.cookie.split("; ").find((row) => row.startsWith("csrf="));
  return raw ? decodeURIComponent(raw.slice(5)) : "";
}

function reportClientError(input: {
  path: string;
  method: string;
  statusCode: number;
  code?: string;
  message: string;
  details?: unknown;
  correlationId?: string;
}) {
  if (typeof window === "undefined") return;
  if (input.path.startsWith("/client-errors")) return;
  if (!shouldReportClientError(input)) return;
  const headers = new Headers({ "x-requested-with": "vendor-portal", "content-type": "application/json" });
  const token = csrfToken();
  if (token) headers.set("x-csrf-token", token);
  void fetch("/api/v1/client-errors", {
    method: "POST",
    headers,
    credentials: "include",
    cache: "no-store",
    body: JSON.stringify({
      ...input,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 500) : "",
    }),
  }).catch(() => undefined);
}

/** Avoid admin alert spam for cancelled uploads and expected vendor mistakes. */
function shouldReportClientError(input: {
  statusCode: number;
  code?: string;
  message: string;
}) {
  const code = (input.code || "").toUpperCase();
  const message = input.message || "";
  if (code === "UPLOAD_ABORTED" || /aborted|AbortError/i.test(message)) return false;
  if (code === "CONFLICT" || code === "ACCOUNT_EXISTS" || code === "VALIDATION" || code === "FORM_INVALID" || code === "FIELD_LOCKED" || code === "WORKFLOW") return false;
  if (input.statusCode > 0 && input.statusCode < 500 && code !== "UPLOAD_LIMIT" && code !== "STORAGE") return false;
  // Safari iOS often surfaces dropped connections as "Load failed" / "Failed to fetch".
  if (code === "NETWORK" && /aborted|Failed to fetch|Load failed|NetworkError|network connection was lost/i.test(message)) {
    return false;
  }
  return true;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableNetworkMessage(message: string) {
  return /Load failed|Failed to fetch|NetworkError|network connection was lost|ECONNRESET|socket hang up/i.test(message);
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  // Safe to auto-retry idempotent reads; uploads/mutations already retry where needed.
  const maxAttempts = method === "GET" || method === "HEAD" ? 3 : 1;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const headers = new Headers(init.headers);
    const token = csrfToken();
    if (token) headers.set("x-csrf-token", token);
    headers.set("x-requested-with", "vendor-portal");
    if (init.body && !(init.body instanceof FormData) && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    let response: Response;
    try {
      response = await fetch(`/api/v1${path}`, { ...init, headers, credentials: "include", cache: "no-store" });
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "Network request failed.";
      lastError = toApiError(message, 0, "NETWORK");
      const retryable = isRetryableNetworkMessage(message) || /Network request failed/i.test(message);
      if (!retryable || attempt === maxAttempts) {
        reportClientError({ path, method, statusCode: 0, code: "NETWORK", message });
        throw lastError;
      }
      await sleep(400 * attempt);
      continue;
    }

    const text = await response.text();
    type ApiPayload = { data?: T; error?: { message?: string; code?: string; details?: unknown; correlationId?: string }; nextCursor?: string | null };
    let payload: ApiPayload | null = null;
    if (text) {
      try {
        payload = JSON.parse(text) as ApiPayload;
      } catch {
        const message = text.trim().startsWith("<") || /^Internal Server Error/i.test(text)
          ? "The server had a problem with this request."
          : text.slice(0, 240) || "The server returned an invalid response.";
        reportClientError({
          path,
          method,
          statusCode: response.status,
          code: "INVALID_JSON",
          message,
          details: { bodyPreview: text.slice(0, 500) },
        });
        throw toApiError(message, response.status, "INVALID_JSON");
      }
    }
    if (!response.ok) {
      const message = payload?.error?.message ?? "The request failed.";
      const retryableServer = response.status >= 502 && response.status <= 504;
      if (retryableServer && attempt < maxAttempts) {
        await sleep(400 * attempt);
        continue;
      }
      if (response.status >= 500) {
        reportClientError({
          path,
          method,
          statusCode: response.status,
          code: payload?.error?.code,
          message,
          details: payload?.error?.details,
          correlationId: payload?.error?.correlationId,
        });
      }
      throw toApiError(message, response.status, payload?.error?.code, payload?.error?.details, payload?.error?.correlationId);
    }
    return payload as T;
  }

  throw lastError instanceof Error ? lastError : toApiError("Network request failed.", 0, "NETWORK");
}

export async function download(path: string, filename: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  const token = csrfToken();
  if (token) headers.set("x-csrf-token", token);
  headers.set("x-requested-with", "vendor-portal");
  if (init.body && !(init.body instanceof FormData) && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const method = (init.method ?? "GET").toUpperCase();
  const response = await fetch(`/api/v1${path}`, { ...init, headers, credentials: "include", cache: "no-store" });
  if (!response.ok) {
    const text = await response.text();
    let message = "The download failed.";
    let code: string | undefined;
    let details: unknown;
    try {
      const payload = JSON.parse(text) as { error?: { message?: string; code?: string; details?: unknown; correlationId?: string } };
      if (payload.error?.message) message = payload.error.message;
      code = payload.error?.code;
      details = payload.error?.details;
      reportClientError({ path, method, statusCode: response.status, code, message, details, correlationId: payload.error?.correlationId });
    } catch {
      message = "The download failed. Please try again.";
      reportClientError({ path, method, statusCode: response.status, code: "INVALID_JSON", message });
    }
    throw toApiError(message, response.status, code, details);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
