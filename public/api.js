// Thin fetch wrapper for OCRouter-slim admin APIs.
// Always sends same-origin cookies, parses JSON errors, and redirects to login on 401.

let unauthorizedHandler = null;

export function onUnauthorized(fn) {
  unauthorizedHandler = typeof fn === "function" ? fn : null;
}

export class ApiError extends Error {
  constructor(message, status, payload = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }
}

export async function apiFetch(path, options = {}) {
  const {
    method = "GET",
    body,
    headers = {},
    skipAuthRedirect = false,
  } = options;

  const fetchHeaders = { ...headers };
  let fetchBody;
  if (body !== undefined) {
    fetchHeaders["content-type"] = "application/json";
    fetchBody = JSON.stringify(body);
  }

  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: fetchHeaders,
    body: fetchBody,
  });

  let data = null;
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    data = await res.json().catch(() => null);
  } else {
    const text = await res.text().catch(() => "");
    data = text ? { message: text } : null;
  }

  if (res.status === 401 && !skipAuthRedirect) {
    if (unauthorizedHandler) unauthorizedHandler();
    throw new ApiError(data?.error || "Unauthorized", 401, data);
  }

  if (!res.ok) {
    throw new ApiError(data?.error || `Request failed (${res.status})`, res.status, data);
  }

  return data;
}

export const api = {
  get: (path, opts) => apiFetch(path, { ...opts, method: "GET" }),
  post: (path, body, opts) => apiFetch(path, { ...opts, method: "POST", body }),
  patch: (path, body, opts) => apiFetch(path, { ...opts, method: "PATCH", body }),
  del: (path, opts) => apiFetch(path, { ...opts, method: "DELETE" }),
};
