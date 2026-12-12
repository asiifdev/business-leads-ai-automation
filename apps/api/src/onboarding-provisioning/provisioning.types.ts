export const PROVISIONING_SCHEMA_VERSION = "1.4" as const;

export const PROVISIONING_LOGO_MAX_BYTES = 2 * 1024 * 1024; // 2,097,152 bytes
export const PROVISIONING_MAX_BRANCHES = 3;
export const PROVISIONING_APPROVAL_MAX_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const PROVISIONING_DEFAULT_LOCK_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const PROVISIONING_DEFAULT_HEARTBEAT_MS = 30 * 1000; // 30 seconds
export const PROVISIONING_CLI_APPROVAL_MAX_SECONDS = 900; // invly_provision.py caps --approval-expires at now+900s

export type ProvisioningStatus = "completed" | "pending" | "failed" | "partial_failed";

export type OnboardingStage =
  | "outreach_active"
  | "onboarding_invited"
  | "menunggu_data"
  | "data_lengkap"
  | "siap_disetujui"
  | "provisioning_in_progress"
  | "provisioning_pending_public"
  | "provisioning_failed"
  | "demo_siap"
  | "trial_aktif"
  | "follow_up_d3"
  | "follow_up_d10"
  | "trial_grace_period"
  | "handoff_pending"
  | "human_active"
  | "converted"
  | "opted_out"
  | "closed";

export interface ProvisioningBranchInput {
  nama: string;
  alamat: string;
}

export interface ProvisioningIntakePayload {
  nama_pemilik: string;
  nama_usaha: string;
  slug_proposed?: string | null;
  alamat: string;
  phone: string;
  cabang?: number;
  cabang_tambahan?: ProvisioningBranchInput[];
  logo_storage_key?: string | null;
  logo_sha256?: string | null;
  logo_sanitized_bytes?: number | null;
  plan?: "bulanan" | "tahunan" | null;
  domain?: string | null;
}

export interface ValidatedProvisioningIntakePayload {
  nama_pemilik: string;
  nama_usaha: string;
  slug: string;
  alamat: string;
  phone: string;
  cabang: number;
  cabang_tambahan: ProvisioningBranchInput[];
  logo_storage_key: string | null;
  logo_sha256: string | null;
  logo_sanitized_bytes: number | null;
  plan: "bulanan" | "tahunan" | null;
  domain: string | null;
}

export interface ProvisioningApprovalInput {
  approval_id: string;
  approved_by: string;
  approved_at_utc: string;
  expires_at_utc: string;
}

export interface ProvisioningDispatchRequest {
  schema_version?: "1.4";
  executor?: string;
  idempotency_key: string;
  lead_id: string;
  onboarding_session_id: string;
  revision: number;
  intake_payload_hash: string;
  dry_run_required?: boolean;
  skip_edge?: boolean;
  approval: ProvisioningApprovalInput;
  payload: ProvisioningIntakePayload;
}

export interface OnboardingSessionRecord {
  session_id: string;
  lead_id: string;
  stage: OnboardingStage;
  revision: number;
  intake_payload_hash: string;
  bot_silenced: boolean;
  opted_out: boolean;
  handoff_pending: boolean;
}

export interface ProvisioningApprovalRecord {
  approval_id: string;
  lead_id: string;
  onboarding_session_id: string;
  revision: number;
  intake_payload_hash: string;
  approved_by: string;
  approved_at_utc: string;
  expires_at_utc: string;
  revoked_at_utc?: string | null;
  claimed_by?: string | null;
  claimed_at_utc?: string | null;
}

export interface ReadinessChecks {
  http_local: number | null;
  http_public: number | null;
  queue_alive: boolean;
  reverb_online: boolean;
  scheduler_online: boolean;
}

export interface CleanupManifest {
  db_name: string | null;
  db_user: string | null;
  site_path: string | null;
  pm2_processes: string[];
  dns_record_ids: string[];
  tunnel_ingress_before_count: number | null;
  tunnel_ingress_after_count: number | null;
  tunnel_config_snapshot_path: string | null;
  nginx_server_block_id: string | null;
  nginx_conf_backup_path: string | null;
  services_json_backup_path: string | null;
}

export interface ProvisioningResult {
  schema_version: "1.4";
  idempotency_key: string;
  revision: number;
  status: ProvisioningStatus;
  ambiguous: boolean;
  slug: string;
  demo_url: string | null;
  manual_book_url: string | null;
  admin_email: string | null;
  credential_secret_ref: string | null;
  readiness_checks: ReadinessChecks;
  resources_created: string[];
  cleanup_manifest: CleanupManifest;
  completed_at_utc: string;
  error_step: string | null;
  error_code: string | null;
  error_message: string | null;
  plan_hash: string | null;
}

export interface IdempotencyRecord {
  idempotency_key: string;
  intake_payload_hash: string;
  state: "in_progress" | "settled";
  owner_id: string;
  started_at_utc: string;
  result: ProvisioningResult | null;
}

export interface RunnerExecOptions {
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface RunnerExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface ProvisioningRunner {
  exec(executorPath: string, args: string[], options?: RunnerExecOptions): Promise<RunnerExecResult>;
}

export interface Clock {
  now(): Date;
  nowMs(): number;
}

export interface GlobalApplyLockLease {
  lock_name: "provisioning_global_apply_lock";
  owner_id: string;
  fencing_token: number;
  idempotency_key: string;
  acquired_at_utc: string;
  lease_expires_at_utc: string;
  last_heartbeat_at_utc: string;
}

export interface ExpiredLockReconciliation {
  reconciled: boolean;
  stale_lease: GlobalApplyLockLease | null;
}

export interface GlobalApplyLockStore {
  acquire(params: {
    ownerId: string;
    idempotencyKey: string;
    leaseTtlMs: number;
    nowMs: number;
  }): Promise<GlobalApplyLockLease | null>;
  heartbeat(params: {
    ownerId: string;
    fencingToken: number;
    leaseTtlMs: number;
    nowMs: number;
  }): Promise<GlobalApplyLockLease | null>;
  verifyLease(params: {
    ownerId: string;
    fencingToken: number;
    nowMs: number;
  }): Promise<boolean>;
  release(params: {
    ownerId: string;
    fencingToken: number;
  }): Promise<boolean>;
  reconcileExpired(params: {
    nowMs: number;
  }): Promise<ExpiredLockReconciliation>;
  inspect(): Promise<GlobalApplyLockLease | null>;
}

export interface ProvisioningStateStore {
  getSession(sessionId: string): Promise<OnboardingSessionRecord | null>;
  getApproval(approvalId: string): Promise<ProvisioningApprovalRecord | null>;
  claimApproval(params: {
    approvalId: string;
    ownerId: string;
    nowUtc: string;
  }): Promise<boolean>;
  getIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  claimIdempotency(params: {
    idempotencyKey: string;
    intakePayloadHash: string;
    ownerId: string;
    nowUtc: string;
  }): Promise<
    | { outcome: "claimed" }
    | { outcome: "duplicate_settled"; record: IdempotencyRecord }
    | { outcome: "in_progress"; record: IdempotencyRecord }
    | { outcome: "conflict"; record: IdempotencyRecord }
  >;
  settleIdempotency(params: {
    idempotencyKey: string;
    ownerId: string;
    result: ProvisioningResult;
  }): Promise<void>;
  releasePreApplyClaims(params: {
    idempotencyKey: string;
    approvalId: string;
    ownerId: string;
  }): Promise<void>;
  markOrphanedAmbiguous(params: {
    idempotencyKey: string;
    nowUtc: string;
    reason: string;
  }): Promise<ProvisioningResult | null>;
}

export interface CredentialSecretStore {
  /** Allocates a fresh non-existing 0600 destination path outside the repo for invly_provision.py --credentials-file. */
  allocateCredentialFilePath(slug: string, idempotencyKey: string): Promise<string>;
  /**
   * Seals an existing credential file as mode 0600 and returns an opaque credential_secret_ref
   * without ever returning raw passwords or raw filesystem secrets in payload/logs.
   */
  sealAndCreateRef(filePath: string): Promise<string | null>;
}

export interface ProvisioningDispatcherOptions {
  defaultExecutorPath: string;
  allowedExecutorPaths?: string[];
  lockTtlMs?: number;
  heartbeatIntervalMs?: number;
  dryRunTimeoutMs?: number;
  applyTimeoutMs?: number;
  baseDomain?: string;
  siteBasePath?: string;
  tempDir?: string;
  ownerIdPrefix?: string;
}

export class ProvisioningErrorBase extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ProvisioningValidationError extends ProvisioningErrorBase {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(code, message, 400, details);
  }
}

export class ProvisioningExecutorForbiddenError extends ProvisioningErrorBase {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(code, message, 403, details);
  }
}

export class ProvisioningGateError extends ProvisioningErrorBase {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(code, message, 409, details);
  }
}

export class ProvisioningConflictError extends ProvisioningErrorBase {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(code, message, 409, details);
  }
}

export class ProvisioningLockError extends ProvisioningErrorBase {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(code, message, 423, details);
  }
}

export const PROVISIONING_RUNNER = Symbol("PROVISIONING_RUNNER");
export const PROVISIONING_STATE_STORE = Symbol("PROVISIONING_STATE_STORE");
export const PROVISIONING_APPLY_LOCK = Symbol("PROVISIONING_APPLY_LOCK");
export const PROVISIONING_CLOCK = Symbol("PROVISIONING_CLOCK");
export const PROVISIONING_CREDENTIAL_STORE = Symbol("PROVISIONING_CREDENTIAL_STORE");
export const PROVISIONING_DISPATCHER_OPTIONS = Symbol("PROVISIONING_DISPATCHER_OPTIONS");
