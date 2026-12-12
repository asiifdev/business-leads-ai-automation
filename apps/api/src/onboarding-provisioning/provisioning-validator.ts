import { createHash } from "node:crypto";
import { basename, isAbsolute, normalize } from "node:path";
import { isMobileDigits, phoneDigitsFor } from "../messaging/phone-intl";
import {
  PROVISIONING_LOGO_MAX_BYTES,
  PROVISIONING_MAX_BRANCHES,
  ProvisioningExecutorForbiddenError,
  ProvisioningValidationError,
  type ProvisioningBranchInput,
  type ProvisioningIntakePayload,
  type ValidatedProvisioningIntakePayload,
} from "./provisioning.types";

/**
 * Strict T-1 character allowlists (spec §5.2 & §5.3).
 *
 * Every client-supplied string is validated against a strict ASCII allowlist regex
 * BEFORE trimming or normalization so shell/SQL/env metacharacters, backticks, $(),
 * quotes, backslashes, newlines, NUL bytes, Unicode control characters, URLs, and
 * emoji are rejected fail-closed.
 */
export const NAMA_USAHA_ALLOWLIST = /^[A-Za-z0-9 .,/()-]{3,60}$/;
export const NAMA_PEMILIK_ALLOWLIST = /^[A-Za-z .,-]{2,60}$/;
export const ALAMAT_ALLOWLIST = /^[A-Za-z0-9 .,/()-]{10,200}$/;
export const RAW_PHONE_ALLOWLIST = /^[+0-9 ()-]{8,25}$/;
export const ID_MOBILE_E164_REGEX = /^628[0-9]{7,13}$/;
export const SLUG_ALLOWLIST = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
export const LOGO_STORAGE_KEY_ALLOWLIST = /^[A-Za-z0-9/_.-]{3,200}$/;
export const SHA256_REF_REGEX = /^sha256:[a-f0-9]{64}$/;
export const DOMAIN_ALLOWLIST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const SAFE_ID_ALLOWLIST = /^[A-Za-z0-9_-]{2,80}$/;

const RESERVED_SLUGS = new Set([
  "www",
  "ws",
  "api",
  "admin",
  "mail",
  "demo",
  "app",
  "static",
  "cdn",
  "dashboard",
  "login",
  "test",
]);

const URL_LIKE_PATTERN = /(?:https?:\/\/|ftp:\/\/|file:\/\/|\bwww\.[a-z0-9-]+|\b[a-z0-9-]+\.(?:com|id|net|org|io|co\.id|xyz|app|dev|me|gg)\b)/i;
const CONTROL_OR_SHELL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029$`\\"'|;&<>]/;

const FORBIDDEN_LEGACY_SCRIPT_BASENAME = "setup-invly-client.py";
const OFFICIAL_EXECUTOR_BASENAME = "invly_provision.py";

export function deriveProvisioningSlug(namaUsaha: string): string {
  return namaUsaha
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

export function expectedIdempotencyKey(leadId: string, revision: number): string {
  return `prov:${leadId}:v${revision}`;
}

export function validateIdempotencyKeyFormat(idempotencyKey: string, leadId: string, revision: number): void {
  if (typeof leadId !== "string" || !SAFE_ID_ALLOWLIST.test(leadId)) {
    throw new ProvisioningValidationError("INVALID_LEAD_ID", "lead_id contains disallowed characters or invalid length");
  }
  if (!Number.isInteger(revision) || revision < 1) {
    throw new ProvisioningValidationError("INVALID_REVISION", "revision must be a positive integer");
  }
  const expected = expectedIdempotencyKey(leadId, revision);
  if (idempotencyKey !== expected) {
    throw new ProvisioningValidationError(
      "INVALID_IDEMPOTENCY_KEY",
      `idempotency_key must match "${expected}"`,
      { expected, received: idempotencyKey },
    );
  }
}

/**
 * Enforces T-1 executor policy:
 * - Hard-forbids `setup-invly-client.py` anywhere in the path.
 * - Allows only the official `invly_provision.py` script with clean path characters.
 * - If `allowedExecutorPaths` is provided, requires exact normalized path membership.
 */
export function validateProvisioningExecutor(executorPath: string, allowedExecutorPaths?: string[]): string {
  if (typeof executorPath !== "string" || executorPath.length === 0) {
    throw new ProvisioningExecutorForbiddenError("EXECUTOR_REQUIRED", "Provisioning executor path is required");
  }
  if (CONTROL_OR_SHELL_PATTERN.test(executorPath) || /\s/.test(executorPath)) {
    throw new ProvisioningExecutorForbiddenError(
      "EXECUTOR_PATH_UNSAFE",
      "Provisioning executor path contains forbidden characters or whitespace",
    );
  }
  const lower = executorPath.toLowerCase();
  if (lower.includes(FORBIDDEN_LEGACY_SCRIPT_BASENAME)) {
    throw new ProvisioningExecutorForbiddenError(
      "LEGACY_SCRIPT_FORBIDDEN",
      "Legacy script setup-invly-client.py is strictly forbidden (T-1); use invly_provision.py",
    );
  }
  if (executorPath.includes("..")) {
    throw new ProvisioningExecutorForbiddenError(
      "EXECUTOR_PATH_TRAVERSAL",
      "Provisioning executor path must not contain path traversal segments",
    );
  }
  const normalized = normalize(executorPath);
  const fileName = basename(normalized);
  if (fileName !== OFFICIAL_EXECUTOR_BASENAME) {
    throw new ProvisioningExecutorForbiddenError(
      "EXECUTOR_NOT_ALLOWED",
      `Only official executor "${OFFICIAL_EXECUTOR_BASENAME}" is permitted`,
      { basename: fileName },
    );
  }
  if (allowedExecutorPaths && allowedExecutorPaths.length > 0) {
    const allowedSet = new Set(allowedExecutorPaths.map((p) => normalize(p)));
    if (!allowedSet.has(normalized)) {
      throw new ProvisioningExecutorForbiddenError(
        "EXECUTOR_PATH_NOT_ALLOWLISTED",
        "Provisioning executor path is not in the configured allowlist",
      );
    }
  }
  return normalized;
}

function assertStrictField(
  field: string,
  value: unknown,
  allowlist: RegExp,
  opts: { rejectUrls?: boolean } = {},
): string {
  if (typeof value !== "string") {
    throw new ProvisioningValidationError("INVALID_FIELD_TYPE", `${field} must be a string`, { field });
  }
  if (CONTROL_OR_SHELL_PATTERN.test(value)) {
    throw new ProvisioningValidationError(
      "T1_FORBIDDEN_CHARACTERS",
      `${field} contains forbidden shell/SQL/env/control characters`,
      { field },
    );
  }
  if (!allowlist.test(value)) {
    throw new ProvisioningValidationError(
      "T1_ALLOWLIST_VIOLATION",
      `${field} failed strict T-1 character/length allowlist validation`,
      { field },
    );
  }
  const trimmed = value.trim();
  if (!allowlist.test(trimmed)) {
    throw new ProvisioningValidationError(
      "T1_ALLOWLIST_VIOLATION",
      `${field} failed strict T-1 length validation after trimming`,
      { field },
    );
  }
  if (opts.rejectUrls && URL_LIKE_PATTERN.test(trimmed)) {
    throw new ProvisioningValidationError(
      "T1_URL_NOT_ALLOWED",
      `${field} must not contain URLs or domain references`,
      { field },
    );
  }
  return trimmed;
}

export function validateSlug(slug: string): string {
  if (typeof slug !== "string" || CONTROL_OR_SHELL_PATTERN.test(slug) || !SLUG_ALLOWLIST.test(slug)) {
    throw new ProvisioningValidationError(
      "INVALID_SLUG",
      "slug must be 3-40 lowercase ASCII letters, digits, or internal hyphens",
    );
  }
  if (slug.includes("--")) {
    throw new ProvisioningValidationError("INVALID_SLUG", "slug must not contain consecutive hyphens");
  }
  if (RESERVED_SLUGS.has(slug) || slug.startsWith("ws-")) {
    throw new ProvisioningValidationError("RESERVED_SLUG", `slug "${slug}" is reserved by the system`, { slug });
  }
  return slug;
}

export function validatePhoneField(rawPhone: unknown): string {
  if (typeof rawPhone !== "string") {
    throw new ProvisioningValidationError("INVALID_PHONE", "phone must be a string");
  }
  if (CONTROL_OR_SHELL_PATTERN.test(rawPhone) || !RAW_PHONE_ALLOWLIST.test(rawPhone)) {
    throw new ProvisioningValidationError(
      "T1_FORBIDDEN_CHARACTERS",
      "phone contains characters outside the strict numeric phone allowlist",
      { field: "phone" },
    );
  }
  const normalized = phoneDigitsFor(rawPhone, "ID");
  if (!normalized || !ID_MOBILE_E164_REGEX.test(normalized) || !isMobileDigits(normalized)) {
    throw new ProvisioningValidationError(
      "INVALID_PHONE",
      "phone must normalize to a valid Indonesian mobile number (628xxxxxxxxx)",
      { field: "phone" },
    );
  }
  return normalized;
}

function validateBranches(cabangRaw: unknown, extraRaw: unknown): {
  cabang: number;
  cabang_tambahan: ProvisioningBranchInput[];
} {
  const cabang = cabangRaw === undefined || cabangRaw === null ? 1 : cabangRaw;
  if (typeof cabang !== "number" || !Number.isInteger(cabang) || cabang < 1) {
    throw new ProvisioningValidationError("INVALID_CABANG", "cabang must be an integer >= 1");
  }
  if (cabang > PROVISIONING_MAX_BRANCHES) {
    throw new ProvisioningValidationError(
      "BRANCH_LIMIT_EXCEEDED_HANDOFF_REQUIRED",
      `Demo provisioning supports at most ${PROVISIONING_MAX_BRANCHES} branches; escalate to Founder handoff`,
      { cabang, max: PROVISIONING_MAX_BRANCHES },
    );
  }
  const list = extraRaw === undefined || extraRaw === null ? [] : extraRaw;
  if (!Array.isArray(list)) {
    throw new ProvisioningValidationError("INVALID_CABANG_TAMBAHAN", "cabang_tambahan must be an array");
  }
  if (list.length > PROVISIONING_MAX_BRANCHES - 1) {
    throw new ProvisioningValidationError(
      "BRANCH_LIMIT_EXCEEDED_HANDOFF_REQUIRED",
      `cabang_tambahan exceeds maximum allowed (${PROVISIONING_MAX_BRANCHES - 1}); escalate to Founder handoff`,
      { count: list.length },
    );
  }
  if (list.length !== cabang - 1) {
    throw new ProvisioningValidationError(
      "CABANG_COUNT_MISMATCH",
      `cabang (${cabang}) must equal 1 + cabang_tambahan.length (${1 + list.length})`,
      { cabang, extraCount: list.length },
    );
  }
  const validated: ProvisioningBranchInput[] = list.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new ProvisioningValidationError("INVALID_CABANG_TAMBAHAN", `cabang_tambahan[${idx}] must be an object`);
    }
    const branch = item as Record<string, unknown>;
    const nama = assertStrictField(`cabang_tambahan[${idx}].nama`, branch.nama, NAMA_USAHA_ALLOWLIST, {
      rejectUrls: true,
    });
    const alamat = assertStrictField(`cabang_tambahan[${idx}].alamat`, branch.alamat, ALAMAT_ALLOWLIST, {
      rejectUrls: true,
    });
    return { nama, alamat };
  });
  return { cabang, cabang_tambahan: validated };
}

function validateLogoMetadata(payload: ProvisioningIntakePayload): {
  logo_storage_key: string | null;
  logo_sha256: string | null;
  logo_sanitized_bytes: number | null;
} {
  const key = payload.logo_storage_key ?? null;
  const sha = payload.logo_sha256 ?? null;
  const bytes = payload.logo_sanitized_bytes ?? null;
  if (key === null && sha === null && bytes === null) {
    return { logo_storage_key: null, logo_sha256: null, logo_sanitized_bytes: null };
  }
  if (typeof key !== "string" || CONTROL_OR_SHELL_PATTERN.test(key) || !LOGO_STORAGE_KEY_ALLOWLIST.test(key)) {
    throw new ProvisioningValidationError("INVALID_LOGO_KEY", "logo_storage_key failed strict allowlist validation");
  }
  if (key.includes("..") || isAbsolute(key) || !key.startsWith("private/")) {
    throw new ProvisioningValidationError(
      "INVALID_LOGO_KEY",
      "logo_storage_key must be a relative private/ storage key without traversal",
    );
  }
  if (typeof sha !== "string" || !SHA256_REF_REGEX.test(sha)) {
    throw new ProvisioningValidationError("INVALID_LOGO_SHA256", "logo_sha256 must match sha256:<64 hex chars>");
  }
  if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 1 || bytes > PROVISIONING_LOGO_MAX_BYTES) {
    throw new ProvisioningValidationError(
      "LOGO_SIZE_INVALID",
      `logo_sanitized_bytes must be between 1 and ${PROVISIONING_LOGO_MAX_BYTES} bytes (2 MB)`,
      { bytes, max: PROVISIONING_LOGO_MAX_BYTES },
    );
  }
  return { logo_storage_key: key, logo_sha256: sha, logo_sanitized_bytes: bytes };
}

export function validateProvisioningPayload(payload: ProvisioningIntakePayload): ValidatedProvisioningIntakePayload {
  if (!payload || typeof payload !== "object") {
    throw new ProvisioningValidationError("INVALID_PAYLOAD", "Provisioning intake payload must be an object");
  }

  const nama_usaha = assertStrictField("nama_usaha", payload.nama_usaha, NAMA_USAHA_ALLOWLIST, { rejectUrls: true });
  const nama_pemilik = assertStrictField("nama_pemilik", payload.nama_pemilik, NAMA_PEMILIK_ALLOWLIST, {
    rejectUrls: true,
  });
  if (nama_usaha.toLowerCase() === nama_pemilik.toLowerCase()) {
    throw new ProvisioningValidationError(
      "OWNER_EQUALS_BUSINESS_NAME",
      "nama_pemilik must be distinct from nama_usaha",
    );
  }
  const alamat = assertStrictField("alamat", payload.alamat, ALAMAT_ALLOWLIST, { rejectUrls: true });
  const phone = validatePhoneField(payload.phone);
  const { cabang, cabang_tambahan } = validateBranches(payload.cabang, payload.cabang_tambahan);

  const proposedSlug = payload.slug_proposed ? payload.slug_proposed : deriveProvisioningSlug(nama_usaha);
  const slug = validateSlug(proposedSlug);

  const logo = validateLogoMetadata(payload);

  const plan = payload.plan ?? null;
  if (plan !== null && plan !== "bulanan" && plan !== "tahunan") {
    throw new ProvisioningValidationError("INVALID_PLAN", 'plan must be "bulanan" or "tahunan"');
  }

  let domain: string | null = null;
  if (payload.domain !== undefined && payload.domain !== null && payload.domain !== "") {
    if (
      typeof payload.domain !== "string" ||
      CONTROL_OR_SHELL_PATTERN.test(payload.domain) ||
      !DOMAIN_ALLOWLIST.test(payload.domain.toLowerCase())
    ) {
      throw new ProvisioningValidationError("INVALID_DOMAIN", "domain must be a valid lowercase hostname");
    }
    domain = payload.domain.toLowerCase();
  }

  return {
    nama_pemilik,
    nama_usaha,
    slug,
    alamat,
    phone,
    cabang,
    cabang_tambahan,
    logo_storage_key: logo.logo_storage_key,
    logo_sha256: logo.logo_sha256,
    logo_sanitized_bytes: logo.logo_sanitized_bytes,
    plan,
    domain,
  };
}

/**
 * Computes deterministic SHA-256 hash ("sha256:<hex>") over the canonical validated intake payload.
 * Used both at intake/approval creation and re-verified inside the dispatcher to prevent payload drift.
 */
export function computeIntakePayloadHash(payload: ProvisioningIntakePayload): string {
  const v = validateProvisioningPayload(payload);
  const canonical = {
    alamat: v.alamat,
    cabang: v.cabang,
    cabang_tambahan: v.cabang_tambahan.map((b) => ({ alamat: b.alamat, nama: b.nama })),
    domain: v.domain,
    logo_sanitized_bytes: v.logo_sanitized_bytes,
    logo_sha256: v.logo_sha256,
    logo_storage_key: v.logo_storage_key,
    nama_pemilik: v.nama_pemilik,
    nama_usaha: v.nama_usaha,
    phone: v.phone,
    plan: v.plan,
    slug: v.slug,
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex")}`;
}
