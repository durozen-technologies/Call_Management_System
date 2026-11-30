import type { Employee, Organization } from "@/types";

/**
 * Backend HTTP client (Y4 Stage 4).
 *
 * - Base address: NEXT_PUBLIC_API_BASE_URL, for example http://localhost:4000, set in
 *   frontend/.env.local. It is built into the browser bundle by design and is not a secret.
 * - Sends and receives JSON. Never sends cookies (credentials: "omit") and never caches.
 * - Adds "Authorization: Bearer <token>" only when a token is passed in.
 * - Every failure becomes one of these errors, whose messages are safe to show to users:
 *   ApiError (the server answered with an error status), NetworkError (the server could not
 *   be reached or did not answer in time), ApiConfigurationError (the base address is missing
 *   or invalid), UnexpectedResponseError (the server's answer had an unexpected shape).
 * - Never logs requests, bodies or tokens.
 */

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_SERVER_TEXT_LENGTH = 300;

export class ApiConfigurationError extends Error {
  constructor() {
    super("The app is not configured to reach the server.");
    this.name = "ApiConfigurationError";
  }
}

export class NetworkError extends Error {
  constructor() {
    super("The server could not be reached.");
    this.name = "NetworkError";
  }
}

export class UnexpectedResponseError extends Error {
  constructor() {
    super("The server sent an unexpected response.");
    this.name = "UnexpectedResponseError";
  }
}

/** The server answered with an error status. `code` and `message` come from the server's error body. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;

  constructor(status: number, code: string, message: string, requestId: string | undefined) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

/** The configured base address without a trailing slash. Defaults to relative ("") when not set. */
export function getApiBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_API_BASE_URL;
  if (raw === undefined || raw.trim() === "" || raw.trim() === "/") {
    return "";
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    if (raw.trim().startsWith("/")) {
      return raw.trim().replace(/\/+$/, "");
    }
    throw new ApiConfigurationError();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ApiConfigurationError();
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

const shortText = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_SERVER_TEXT_LENGTH ? value : undefined;

function toApiError(status: number, payload: unknown): ApiError {
  const error =
    typeof payload === "object" && payload !== null && "error" in payload
      ? (payload as { error: unknown }).error
      : undefined;
  const fields = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  return new ApiError(
    status,
    shortText(fields.code) ?? `HTTP_${status}`,
    shortText(fields.message) ?? "The request failed.",
    shortText(fields.requestId),
  );
}

export interface ApiRequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "PUT";
  readonly body?: unknown;
  /** Access token; sent as "Authorization: Bearer <token>". Never put tokens in the path. */
  readonly token?: string;
  readonly signal?: AbortSignal;
}

/**
 * Sends one request to the backend and returns the parsed JSON body.
 * `path` must start with "/" (for example "/api/auth/login").
 */
export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const url = `${getApiBaseUrl()}${path}`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (options.token !== undefined) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: "omit",
      cache: "no-store",
      signal: options.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    // Offline, server down, CORS refusal or timeout. The browser's own error is not exposed.
    throw new NetworkError();
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  if (!response.ok) {
    throw toApiError(response.status, payload);
  }
  if (payload === undefined) {
    throw new UnexpectedResponseError();
  }
  return payload as T;
}

/**
 * One safe, user-facing message for a failed request (Day 2, C8). The server's own message is
 * shown only for statuses whose messages are fixed, user-facing texts written by the backend
 * (403, 404, 409, 422). Nothing the user typed is ever repeated.
 */
export function describeRequestError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
        return "Please check the details you entered and try again.";
      case 401:
        return "Your session has ended. Please sign in again.";
      case 403:
      case 404:
      case 409:
      case 422:
        return error.message;
      case 429:
        return "Too many requests. Please wait a minute and try again.";
      case 503:
        return "The service is temporarily unavailable. Please try again later.";
      default:
        return "The request failed. Please try again.";
    }
  }
  if (error instanceof NetworkError) {
    return "Cannot reach the server. Please check your connection and try again.";
  }
  if (error instanceof ApiConfigurationError) {
    return "The app is not configured to reach the server (NEXT_PUBLIC_API_BASE_URL is not set).";
  }
  if (error instanceof UnexpectedResponseError) {
    return "The server sent an unexpected response. Please try again.";
  }
  return "Something went wrong. Please try again.";
}

/**
 * Data endpoints for later stages (organizations). Not connected yet: that page still shows mock
 * data until its backend API exists. Employees, departments, recordings and the dashboard have their
 * own clients (services/employees.ts, departments.ts, recordings.ts, dashboard.ts).
 */
export interface ApiService {
  listOrganizations(): Promise<Organization[]>;
  listEmployees(): Promise<Employee[]>;
}

/** Intentionally unconfigured until the data APIs are built and approved. */
export const apiService: ApiService | null = null;
