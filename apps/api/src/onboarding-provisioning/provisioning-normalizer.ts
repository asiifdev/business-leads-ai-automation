import {
  PROVISIONING_SCHEMA_VERSION,
  type CleanupManifest,
  type ProvisioningResult,
  type ProvisioningStatus,
  type ReadinessChecks,
  type RunnerExecResult,
  type ValidatedProvisioningIntakePayload,
} from "./provisioning.types";

interface RawProvisionStep {
  id?: string;
  title?: string;
  status?: string;
  touches?: string[];
  edge?: string | null;
  protected_stack?: boolean;
}

interface RawProvisionJson {
  status?: string;
  ok?: boolean;
  mode?: string;
  slug?: string;
  url?: string;
  demo_url?: string;
  manual_book_url?: string;
  admin_email?: string;
  plan_hash?: string | null;
  reverb_port?: number | null;
  ambiguous?: boolean;
  steps?: RawProvisionStep[];
  notes?: string[];
  error_step?: string | null;
  error_code?: string | null;
  error?: string | null;
  log?: string | null;
  summary?: string | null;
  credential_file?: string | null;
  verify?: {
    local_http?: number;
    public_http?: number;
    queue_online?: boolean;
    reverb_online?: boolean;
    scheduler_online?: boolean;
  };
  readiness_checks?: Partial<ReadinessChecks>;
  resources_created?: string[];
  cleanup_manifest?: Partial<CleanupManifest>;
}

export interface NormalizedDryRun {
  ok: boolean;
  planHash: string | null;
  collisions: string[];
  errorCode: string | null;
  errorMessage: string | null;
}

const SENSITIVE_ASSIGNMENT_REGEX =
  /((?:password|passwd|db_password|seed_user_password|reverb_app_secret|cf_api_token|api_token|secret|token)["']?\s*[:=]\s*["']?)([^\s"',}\]]+)/gi;
const BEARER_REGEX = /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

/** Redacts secret/password/token patterns so raw credentials never leak into results or logs. */
export function redactSensitiveText(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(SENSITIVE_ASSIGNMENT_REGEX, "$1[REDACTED]")
    .replace(BEARER_REGEX, "$1[REDACTED]")
    .slice(0, 600);
}

export function emptyReadinessChecks(): ReadinessChecks {
  return {
    http_local: null,
    http_public: null,
    queue_alive: false,
    reverb_online: false,
    scheduler_online: false,
  };
}

export function emptyCleanupManifest(): CleanupManifest {
  return {
    db_name: null,
    db_user: null,
    site_path: null,
    pm2_processes: [],
    dns_record_ids: [],
    tunnel_ingress_before_count: null,
    tunnel_ingress_after_count: null,
    tunnel_config_snapshot_path: null,
    nginx_server_block_id: null,
    nginx_conf_backup_path: null,
    services_json_backup_path: null,
  };
}

/**
 * Safely parses JSON stdout from `invly_provision.py --json` and strips any raw credential fields immediately.
 */
export function parseProvisioningJson(stdout: string): RawProvisionJson | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    // Strip any raw credentials fields immediately (T-3).
    delete parsed.credentials;
    delete parsed._credentials;
    delete parsed.password;
    delete parsed.db_password;
    return parsed as unknown as RawProvisionJson;
  } catch {
    return null;
  }
}

export function normalizeDryRunOutput(execResult: RunnerExecResult): NormalizedDryRun {
  if (execResult.timedOut) {
    return {
      ok: false,
      planHash: null,
      collisions: [],
      errorCode: "DRY_RUN_TIMEOUT",
      errorMessage: "Dry-run timed out",
    };
  }
  const parsed = parseProvisioningJson(execResult.stdout);
  if (!parsed) {
    return {
      ok: false,
      planHash: null,
      collisions: [],
      errorCode: "DRY_RUN_INVALID_JSON",
      errorMessage: redactSensitiveText(execResult.stderr) || "Dry-run did not return valid JSON",
    };
  }
  const collisions = (parsed.steps ?? [])
    .filter((s) => typeof s.status === "string" && s.status.startsWith("TABRAKAN"))
    .map((s) => `${s.id ?? "step"}: ${redactSensitiveText(s.status)}`);

  const planHash =
    typeof parsed.plan_hash === "string" && parsed.plan_hash.trim().length > 0
      ? parsed.plan_hash.trim()
      : null;

  const baseOk = execResult.exitCode === 0 && parsed.ok === true && collisions.length === 0;
  // Fail-closed: a dry-run MUST produce a non-empty canonical plan_hash before --apply is allowed.
  if (baseOk && !planHash) {
    return {
      ok: false,
      planHash: null,
      collisions,
      errorCode: "DRY_RUN_MISSING_PLAN_HASH",
      errorMessage: "Dry-run returned ok=true without a valid non-empty plan_hash (fail-closed)",
    };
  }

  const ok = baseOk && planHash !== null;
  const errorCode = ok
    ? null
    : collisions.length > 0
      ? "DRY_RUN_COLLISION"
      : !planHash && execResult.exitCode === 0 && parsed.ok === true
        ? "DRY_RUN_MISSING_PLAN_HASH"
        : "DRY_RUN_FAILED";

  return {
    ok,
    planHash,
    collisions,
    errorCode,
    errorMessage: ok
      ? null
      : redactSensitiveText(parsed.error) ||
        (collisions.length > 0 ? collisions.join("; ") : redactSensitiveText(execResult.stderr) || "Dry-run failed"),
  };
}

function extractExplicitReadiness(parsed: RawProvisionJson | null): ReadinessChecks | null {
  if (!parsed) return null;
  const rc = parsed.readiness_checks;
  const verify = parsed.verify;
  if (!rc && !verify) return null;
  return {
    http_local:
      typeof rc?.http_local === "number"
        ? rc.http_local
        : typeof verify?.local_http === "number"
          ? verify.local_http
          : null,
    http_public:
      typeof rc?.http_public === "number"
        ? rc.http_public
        : typeof verify?.public_http === "number"
          ? verify.public_http
          : null,
    queue_alive: Boolean(rc?.queue_alive ?? verify?.queue_online ?? false),
    reverb_online: Boolean(rc?.reverb_online ?? verify?.reverb_online ?? false),
    scheduler_online: Boolean(rc?.scheduler_online ?? verify?.scheduler_online ?? false),
  };
}

function isStepDone(status?: string): boolean {
  if (!status) return false;
  const lower = status.trim().toLowerCase();
  return lower === "selesai" || lower === "done" || lower === "sudah selesai";
}

function isStepFailed(status?: string): boolean {
  if (!status) return false;
  const lower = status.trim().toLowerCase();
  return lower === "gagal" || lower === "failed" || lower.startsWith("tabrakan");
}

function isStepSkippedEdge(status?: string): boolean {
  if (!status) return false;
  const lower = status.trim().toLowerCase();
  return lower.includes("ditunda") || lower.includes("skip-edge");
}

const SITE_DIR_STEPS = new Set(["clone", "env", "composer", "npm", "storage", "cache"]);
const MYSQL_STEPS = new Set(["db", "migrate", "seed", "bootstrap"]);
const RESOURCE_CREATING_STEPS = new Set([
  ...SITE_DIR_STEPS,
  ...MYSQL_STEPS,
  "nginx",
  "services",
  "cloudflare",
  "pm2",
]);

function extractHostFromUrl(url: string | null | undefined, fallbackHost: string): string {
  if (!url || typeof url !== "string") return fallbackHost;
  try {
    const parsed = new URL(url);
    return parsed.hostname || fallbackHost;
  } catch {
    return fallbackHost;
  }
}

function normalizeCleanupAndResources(
  parsed: RawProvisionJson | null,
  slug: string,
  baseDomain: string,
  siteBasePath: string,
): { cleanupManifest: CleanupManifest; resourcesCreated: string[] } {
  const manifest = emptyCleanupManifest();
  const resources = new Set<string>();

  if (parsed?.resources_created && Array.isArray(parsed.resources_created)) {
    for (const r of parsed.resources_created) {
      if (typeof r === "string" && r.trim()) resources.add(r.trim());
    }
  }

  const rawManifest = parsed?.cleanup_manifest;
  if (rawManifest && typeof rawManifest === "object") {
    if (typeof rawManifest.db_name === "string" && rawManifest.db_name) {
      manifest.db_name = rawManifest.db_name;
      resources.add(`mysql_db:${rawManifest.db_name}`);
    }
    if (typeof rawManifest.db_user === "string" && rawManifest.db_user) {
      manifest.db_user = rawManifest.db_user;
      resources.add(`mysql_user:${rawManifest.db_user}`);
    }
    if (typeof rawManifest.site_path === "string" && rawManifest.site_path) {
      manifest.site_path = rawManifest.site_path;
      resources.add(`site_dir:${rawManifest.site_path}`);
    }
    if (Array.isArray(rawManifest.pm2_processes) && rawManifest.pm2_processes.length > 0) {
      manifest.pm2_processes = rawManifest.pm2_processes.filter((x): x is string => typeof x === "string" && x.length > 0);
      for (const proc of manifest.pm2_processes) resources.add(`pm2:${proc}`);
    }
    if (Array.isArray(rawManifest.dns_record_ids) && rawManifest.dns_record_ids.length > 0) {
      manifest.dns_record_ids = rawManifest.dns_record_ids.filter((x): x is string => typeof x === "string" && x.length > 0);
      for (const id of manifest.dns_record_ids) resources.add(`cf_dns:${id}`);
    }
    if (typeof rawManifest.tunnel_ingress_before_count === "number") {
      manifest.tunnel_ingress_before_count = rawManifest.tunnel_ingress_before_count;
    }
    if (typeof rawManifest.tunnel_ingress_after_count === "number") {
      manifest.tunnel_ingress_after_count = rawManifest.tunnel_ingress_after_count;
    }
    if (typeof rawManifest.tunnel_config_snapshot_path === "string" && rawManifest.tunnel_config_snapshot_path) {
      manifest.tunnel_config_snapshot_path = rawManifest.tunnel_config_snapshot_path;
      resources.add("cf_tunnel_ingress");
    }
    if (typeof rawManifest.nginx_server_block_id === "string" && rawManifest.nginx_server_block_id) {
      manifest.nginx_server_block_id = rawManifest.nginx_server_block_id;
      resources.add(`nginx:${rawManifest.nginx_server_block_id}`);
    }
    if (typeof rawManifest.nginx_conf_backup_path === "string" && rawManifest.nginx_conf_backup_path) {
      manifest.nginx_conf_backup_path = rawManifest.nginx_conf_backup_path;
    }
    if (typeof rawManifest.services_json_backup_path === "string" && rawManifest.services_json_backup_path) {
      manifest.services_json_backup_path = rawManifest.services_json_backup_path;
      resources.add("services_json");
    }
  }

  // Deterministically derive created/touched resources from real `invly_provision.py` step statuses + slug + url.
  // Any resource-creating step marked `selesai` or `GAGAL` (attempted and may have partially mutated state)
  // is included so reverse-order cleanup never misses partially created resources.
  const steps = parsed?.steps ?? [];
  const touchedIds = new Set<string>();
  for (const s of steps) {
    if (typeof s.id === "string" && RESOURCE_CREATING_STEPS.has(s.id) && (isStepDone(s.status) || isStepFailed(s.status))) {
      touchedIds.add(s.id);
    }
  }
  if (typeof parsed?.error_step === "string" && RESOURCE_CREATING_STEPS.has(parsed.error_step)) {
    touchedIds.add(parsed.error_step);
  }

  const dbName = slug.replace(/-/g, "_");
  const host = extractHostFromUrl(parsed?.url ?? parsed?.demo_url, `${slug}.${baseDomain}`);

  if (Array.from(SITE_DIR_STEPS).some((id) => touchedIds.has(id))) {
    if (!manifest.site_path) manifest.site_path = `${siteBasePath}/${slug}`;
    resources.add(`site_dir:${manifest.site_path}`);
  }
  if (Array.from(MYSQL_STEPS).some((id) => touchedIds.has(id))) {
    if (!manifest.db_name) manifest.db_name = dbName;
    if (!manifest.db_user) manifest.db_user = dbName;
    resources.add(`mysql_db:${manifest.db_name}`);
    resources.add(`mysql_user:${manifest.db_user}`);
  }
  if (touchedIds.has("nginx")) {
    if (!manifest.nginx_server_block_id) manifest.nginx_server_block_id = host;
    resources.add(`nginx:${manifest.nginx_server_block_id}`);
  }
  if (touchedIds.has("services")) {
    resources.add("services_json");
  }
  if (touchedIds.has("cloudflare")) {
    resources.add(`cf_dns:${host}`);
    resources.add(`cf_dns:ws-${host}`);
    resources.add("cf_tunnel_ingress");
  }
  if (touchedIds.has("pm2")) {
    if (manifest.pm2_processes.length === 0) {
      manifest.pm2_processes = [
        `laravel-reverb-${slug}`,
        `laravel-queue-${slug}`,
        `laravel-scheduler-${slug}`,
      ];
    }
    for (const proc of manifest.pm2_processes) resources.add(`pm2:${proc}`);
  }

  return {
    cleanupManifest: manifest,
    resourcesCreated: Array.from(resources).sort(),
  };
}

export function normalizeApplyResult(params: {
  idempotencyKey: string;
  revision: number;
  validated: ValidatedProvisioningIntakePayload;
  execResult: RunnerExecResult;
  dryRunPlanHash: string | null;
  credentialSecretRef: string | null;
  ambiguousFromLock: boolean;
  completedAtUtc: string;
  baseDomain: string;
  siteBasePath: string;
  skipEdge?: boolean;
}): ProvisioningResult {
  const parsed = parseProvisioningJson(params.execResult.stdout);
  const slug = parsed?.slug || params.validated.slug;
  const demoUrl = parsed?.demo_url || parsed?.url || `https://${slug}.${params.baseDomain}`;
  const manualBookUrl = parsed?.manual_book_url || `${demoUrl.replace(/\/$/, "")}/manual-book`;
  const host = extractHostFromUrl(demoUrl, `${slug}.${params.baseDomain}`);
  const adminEmail = parsed?.admin_email || `owner@${host}`;
  const explicitReadiness = extractExplicitReadiness(parsed);
  const { cleanupManifest, resourcesCreated } = normalizeCleanupAndResources(
    parsed,
    slug,
    params.baseDomain,
    params.siteBasePath,
  );

  const hasResources =
    resourcesCreated.length > 0 ||
    cleanupManifest.db_name !== null ||
    cleanupManifest.site_path !== null ||
    cleanupManifest.pm2_processes.length > 0 ||
    cleanupManifest.dns_record_ids.length > 0 ||
    cleanupManifest.nginx_server_block_id !== null;

  const steps = parsed?.steps ?? [];
  const hasFailedStep = steps.some((s) => isStepFailed(s.status));
  const hasNonVerifyFailedStep = steps.some((s) => s.id !== "verify" && isStepFailed(s.status));
  const verifyStep = steps.find((s) => s.id === "verify");
  const edgeDeferred =
    Boolean(params.skipEdge) ||
    Boolean(verifyStep && isStepSkippedEdge(verifyStep.status)) ||
    steps.some((s) => isStepSkippedEdge(s.status));

  const parsedPlanHash =
    typeof parsed?.plan_hash === "string" && parsed.plan_hash.trim().length > 0
      ? parsed.plan_hash.trim()
      : null;
  const planHashMismatch =
    Boolean(params.dryRunPlanHash) &&
    Boolean(parsedPlanHash) &&
    parsedPlanHash !== params.dryRunPlanHash;

  let readiness: ReadinessChecks = explicitReadiness ?? emptyReadinessChecks();
  let status: ProvisioningStatus;
  let ambiguous = false;
  let errorStep: string | null = parsed?.error_step ?? null;
  let errorCode: string | null = parsed?.error_code ?? null;
  let errorMessage: string | null = parsed?.error ? redactSensitiveText(parsed.error) : null;

  if (params.ambiguousFromLock) {
    status = "partial_failed";
    ambiguous = true;
    errorStep = errorStep ?? "apply_lock";
    errorCode = "LOCK_LEASE_AMBIGUOUS";
    errorMessage = "Global apply lock lease expired or was lost mid-execution; auto-retry forbidden";
  } else if (params.execResult.timedOut || params.execResult.signal !== null || !parsed) {
    status = "partial_failed";
    ambiguous = true;
    errorStep = errorStep ?? "apply_process";
    errorCode = params.execResult.timedOut ? "APPLY_TIMEOUT_AMBIGUOUS" : "APPLY_OUTPUT_AMBIGUOUS";
    errorMessage =
      redactSensitiveText(params.execResult.stderr) ||
      "Apply execution ended ambiguously (timeout/signal/non-JSON output); auto-retry forbidden";
  } else if (parsed.ambiguous === true) {
    status = "partial_failed";
    ambiguous = true;
    errorStep = errorStep ?? "unknown";
    errorCode = errorCode ?? "PROVISIONER_AMBIGUOUS";
    errorMessage = errorMessage ?? "Provisioner reported ambiguous execution state; auto-retry forbidden";
  } else if (planHashMismatch) {
    status = hasResources ? "partial_failed" : "failed";
    ambiguous = hasResources;
    errorStep = "plan_hash";
    errorCode = "APPLY_PLAN_HASH_MISMATCH";
    errorMessage = "Apply output plan_hash does not match approved dry-run plan_hash (fail-closed)";
  } else if (
    params.execResult.exitCode === 0 &&
    parsed.ok === true &&
    (parsed.status === "ok" || parsed.status === undefined) &&
    !hasFailedStep
  ) {
    if (explicitReadiness) {
      const localAndPm2Ready =
        explicitReadiness.http_local === 200 &&
        explicitReadiness.queue_alive &&
        explicitReadiness.reverb_online &&
        explicitReadiness.scheduler_online;
      if (localAndPm2Ready && explicitReadiness.http_public === 200) {
        status = "completed";
        ambiguous = false;
        errorStep = null;
        errorCode = null;
        errorMessage = null;
      } else if (localAndPm2Ready && explicitReadiness.http_public !== 200) {
        status = "pending";
        ambiguous = false;
        errorStep = null;
        errorCode = "PUBLIC_HTTP_NOT_READY";
        errorMessage = errorMessage ?? "Local HTTP and PM2 services are online, awaiting public HTTP 200";
      } else if (hasResources) {
        status = "partial_failed";
        ambiguous = false;
        errorStep = errorStep ?? "readiness_check";
        errorCode = errorCode ?? "READINESS_CHECK_FAILED";
        errorMessage = errorMessage ?? "Explicit readiness checks reported unhealthy local HTTP or PM2 services";
      } else {
        status = "failed";
        ambiguous = false;
        errorStep = errorStep ?? "readiness_check";
        errorCode = errorCode ?? "READINESS_CHECK_FAILED";
        errorMessage = errorMessage ?? "Explicit readiness checks reported unhealthy local HTTP or PM2 services";
      }
    } else {
      // Real `invly_provision.py --json` stdout omits `verify`/`readiness_checks`:
      // `s_verify` only succeeds (status="ok", ok=true, exitCode=0) when local HTTP,
      // public HTTP, queue, reverb, and scheduler are all healthy (unless --skip-edge deferred edge checks).
      readiness = edgeDeferred
        ? emptyReadinessChecks()
        : {
            http_local: 200,
            http_public: 200,
            queue_alive: true,
            reverb_online: true,
            scheduler_online: true,
          };
      status = "completed";
      ambiguous = false;
      errorStep = null;
      errorCode = null;
      errorMessage = null;
    }
  } else if (parsed.status === "pending" && !hasNonVerifyFailedStep) {
    // Real `invly_provision.py --json` emits status="pending", ok=false, exitCode=1 when
    // local HTTP 200 + PM2 (queue/reverb/scheduler) passed and ONLY public HTTP != 200.
    const pendingReadiness = explicitReadiness ?? {
      http_local: 200,
      http_public: null,
      queue_alive: true,
      reverb_online: true,
      scheduler_online: true,
    };
    const localAndPm2Ready =
      pendingReadiness.http_local === 200 &&
      pendingReadiness.queue_alive &&
      pendingReadiness.reverb_online &&
      pendingReadiness.scheduler_online;
    readiness = pendingReadiness;
    if (localAndPm2Ready) {
      status = "pending";
      ambiguous = false;
      errorStep = null;
      errorCode = "PUBLIC_HTTP_NOT_READY";
      errorMessage = errorMessage ?? "Local HTTP and PM2 services are online, awaiting public HTTP 200";
    } else if (hasResources) {
      status = "partial_failed";
      ambiguous = false;
      errorStep = errorStep ?? "verify";
      errorCode = errorCode ?? "READINESS_CHECK_FAILED";
      errorMessage = errorMessage ?? "Provisioner reported pending but local/PM2 readiness checks failed";
    } else {
      status = "failed";
      ambiguous = false;
      errorStep = errorStep ?? "verify";
      errorCode = errorCode ?? "READINESS_CHECK_FAILED";
      errorMessage = errorMessage ?? "Provisioner reported pending but local/PM2 readiness checks failed";
    }
  } else if (
    explicitReadiness &&
    explicitReadiness.http_local === 200 &&
    explicitReadiness.queue_alive &&
    explicitReadiness.reverb_online &&
    explicitReadiness.scheduler_online &&
    explicitReadiness.http_public !== 200 &&
    errorStep === "verify"
  ) {
    status = "pending";
    ambiguous = false;
    errorStep = null;
    errorCode = "PUBLIC_HTTP_NOT_READY";
    errorMessage = errorMessage ?? "Local HTTP and PM2 services are online, awaiting public HTTP 200";
  } else if (hasResources) {
    status = "partial_failed";
    ambiguous = false;
    errorStep = errorStep ?? "apply";
    errorCode = errorCode ?? "PROVISIONING_PARTIAL_FAILED";
    errorMessage =
      errorMessage ??
      (redactSensitiveText(params.execResult.stderr) ||
        "Provisioning failed after creating or touching one or more resources; manual reverse-order cleanup required");
  } else {
    status = "failed";
    ambiguous = false;
    errorStep = errorStep ?? "preflight";
    errorCode = errorCode ?? "PROVISIONING_FAILED";
    errorMessage = errorMessage ?? (redactSensitiveText(params.execResult.stderr) || "Provisioning failed before creating resources");
  }

  // Only expose live demo URLs when fully completed (never on pending/failed/partial_failed so pending cannot move to demo_siap).
  const isCompleted = status === "completed";
  const canPreserveCredentialRef = status === "completed" || status === "pending";

  return {
    schema_version: PROVISIONING_SCHEMA_VERSION,
    idempotency_key: params.idempotencyKey,
    revision: params.revision,
    status,
    ambiguous,
    slug,
    demo_url: isCompleted ? demoUrl : null,
    manual_book_url: isCompleted ? manualBookUrl : null,
    admin_email: isCompleted ? adminEmail : null,
    credential_secret_ref: canPreserveCredentialRef ? params.credentialSecretRef : null,
    readiness_checks: readiness,
    resources_created: resourcesCreated,
    cleanup_manifest: cleanupManifest,
    completed_at_utc: params.completedAtUtc,
    error_step: errorStep,
    error_code: errorCode,
    error_message: errorMessage,
    plan_hash: parsedPlanHash ?? params.dryRunPlanHash,
  };
}
