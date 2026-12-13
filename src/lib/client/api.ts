// Browser-side access to the JSON API. Nothing here retries: a write that may or
// may not have happened is reported as such, and the data is loaded again.

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
  /** The server never answered, or answered with a failure of its own. */
  get uncertain() {
    return this.status === 0 || this.status >= 500;
  }
}

const UNREACHABLE = "Unable to reach the server.";

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      cache: "no-store",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(UNREACHABLE, 0, "NETWORK");
  }
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    // An expired or revoked session: the home page shows sign-in.
    if (response.status === 401) window.location.assign("/");
    const error = (data ?? {}) as { error?: string; code?: string; details?: Record<string, unknown>; fieldErrors?: Record<string, string> };
    const fallback = response.status >= 500 ? "The server could not complete the request." : "The request was refused.";
    const message = error.fieldErrors ? Object.values(error.fieldErrors).join(" ") : (error.error ?? fallback);
    throw new ApiError(message, response.status, error.code ?? "ERROR", error.details);
  }
  if (data === null) throw new ApiError(UNREACHABLE, 0, "BAD_RESPONSE");
  return data as T;
}

export const api = {
  get: <T>(url: string) => request<T>("GET", url),
  post: <T>(url: string, body: unknown) => request<T>("POST", url, body),
  put: <T>(url: string, body: unknown) => request<T>("PUT", url, body),
  patch: <T>(url: string, body: unknown) => request<T>("PATCH", url, body),
  delete: <T>(url: string, body: unknown) => request<T>("DELETE", url, body),
};
