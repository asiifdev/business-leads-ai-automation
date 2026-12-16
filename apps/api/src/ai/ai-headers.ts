import { createHash } from "crypto";

/**
 * Extra headers for the AI provider.
 *
 * Most OpenAI-compatible endpoints need none. OpenCode Go asks every client to identify itself with its own user
 * agent and to send a stable session id in `x-opencode-session`; without it, routing and prompt caching have nothing
 * to key on. Everything here is pure so the rules are unit tested and the boot check can reuse them.
 */

const HEADER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/i;
const MAX_HEADERS = 10;
const MAX_VALUE_LENGTH = 512;
/** Headers a business must not write down: the key belongs in OPENAI_API_KEY and the framing is the SDK's job. */
const RESERVED = new Set(["authorization", "content-length", "content-type", "host"]);
const OPEN_CODE_HOST = "opencode.ai";

/** Replaces control characters before a bad name is echoed in a log or an error message. */
function printable(raw: string): string {
  return raw.replace(/[^\x20-\x7e]/g, "?").slice(0, 40);
}

/**
 * Reads `OPENAI_EXTRA_HEADERS`, a JSON object of header names to string values, for example
 * `{"x-opencode-session":"ses_example"}`. Empty means none. Anything malformed throws: the API refuses to start
 * instead of silently calling the provider without the header it was told to send.
 */
export function parseExtraHeaders(raw: string | undefined | null): Record<string, string> {
  const text = raw?.trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('OPENAI_EXTRA_HEADERS must be a JSON object, such as {"x-opencode-session":"ses_example"}.');
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OPENAI_EXTRA_HEADERS must be a JSON object of header names to string values.");
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > MAX_HEADERS) throw new Error(`OPENAI_EXTRA_HEADERS holds more than ${MAX_HEADERS} headers.`);
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!HEADER_NAME.test(name)) throw new Error(`OPENAI_EXTRA_HEADERS has an invalid header name: "${printable(name)}".`);
    const lower = name.toLowerCase();
    if (RESERVED.has(lower)) throw new Error(`OPENAI_EXTRA_HEADERS must not set "${lower}": Prospex handles the key and request framing itself.`);
    if (typeof value !== "string") throw new Error(`OPENAI_EXTRA_HEADERS.${lower} must be a string.`);
    if (/[\r\n]/.test(value)) throw new Error(`OPENAI_EXTRA_HEADERS.${lower} must not contain a line break.`);
    if (value.length > MAX_VALUE_LENGTH) throw new Error(`OPENAI_EXTRA_HEADERS.${lower} is longer than ${MAX_VALUE_LENGTH} characters.`);
    out[lower] = value;
  }
  return out;
}

/** The version of the API package. This file sits in `src/ai` (tsx tests) or `dist/ai` (build), both beside it. */
function apiVersion(): string {
  try {
    return (require("../../package.json") as { version?: string }).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Providers such as OpenCode Go ask clients to identify themselves instead of looking like a generic SDK. */
export const AI_USER_AGENT = `Prospex/${apiVersion()} (+https://github.com/asiifdev/business-leads-ai-automation)`;

/** True for the OpenCode gateway, the one endpoint that documents the session header. */
export function isOpenCodeGateway(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  try {
    const host = new URL(baseURL).hostname.toLowerCase();
    return host === OPEN_CODE_HOST || host.endsWith(`.${OPEN_CODE_HOST}`);
  } catch {
    return false;
  }
}

/**
 * A stable, opaque session id for one workspace. Stable across restarts so prompt caching keeps working, hashed so a
 * third party never receives the workspace id, and different per workspace so two businesses never share a route.
 */
export function openCodeSessionId(workspaceId: string): string {
  return "ses_" + createHash("sha256").update(`prospex|${workspaceId}`).digest("hex").slice(0, 32);
}

/**
 * Headers sent with every chat and embedding request. The user agent is always ours; the operator's own headers win
 * over the derived ones, and the session id is only filled in for the OpenCode gateway when it was not written down.
 */
export function aiDefaultHeaders(input: { baseURL?: string; workspaceId: string; extra?: Record<string, string> }): Record<string, string> {
  const headers: Record<string, string> = { "user-agent": AI_USER_AGENT };
  for (const [name, value] of Object.entries(input.extra ?? {})) headers[name.toLowerCase()] = value;
  if (isOpenCodeGateway(input.baseURL) && !headers["x-opencode-session"]) {
    headers["x-opencode-session"] = openCodeSessionId(input.workspaceId);
  }
  return headers;
}
