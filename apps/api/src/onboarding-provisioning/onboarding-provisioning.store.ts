import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  PROVISIONING_SCHEMA_VERSION,
  type Clock,
  type CredentialSecretStore,
  type ExpiredLockReconciliation,
  type GlobalApplyLockLease,
  type GlobalApplyLockStore,
  type IdempotencyRecord,
  type OnboardingSessionRecord,
  type ProvisioningApprovalRecord,
  type ProvisioningResult,
  type ProvisioningStateStore,
} from "./provisioning.types";
import { emptyCleanupManifest, emptyReadinessChecks } from "./provisioning-normalizer";

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
  nowMs(): number {
    return Date.now();
  }
}

/**
 * In-memory implementation of the global apply concurrency=1 lease lock (`provisioning_global_apply_lock`).
 * Enforces monotonic fencing tokens, lease TTL, heartbeat extension, and stale-lease reconciliation.
 * Production deployments back the exact same interface with a shared DB/Redis row lock.
 */
export class InMemoryGlobalApplyLockStore implements GlobalApplyLockStore {
  private current: GlobalApplyLockLease | null = null;
  private fencingCounter = 0;

  async acquire(params: {
    ownerId: string;
    idempotencyKey: string;
    leaseTtlMs: number;
    nowMs: number;
  }): Promise<GlobalApplyLockLease | null> {
    if (this.current) {
      const expiresMs = Date.parse(this.current.lease_expires_at_utc);
      if (params.nowMs < expiresMs) {
        return null;
      }
      // Do not silently steal an expired lock until reconciliation has explicitly inspected it.
      return null;
    }
    this.fencingCounter += 1;
    const nowIso = new Date(params.nowMs).toISOString();
    const expIso = new Date(params.nowMs + params.leaseTtlMs).toISOString();
    this.current = {
      lock_name: "provisioning_global_apply_lock",
      owner_id: params.ownerId,
      fencing_token: this.fencingCounter,
      idempotency_key: params.idempotencyKey,
      acquired_at_utc: nowIso,
      lease_expires_at_utc: expIso,
      last_heartbeat_at_utc: nowIso,
    };
    return { ...this.current };
  }

  async heartbeat(params: {
    ownerId: string;
    fencingToken: number;
    leaseTtlMs: number;
    nowMs: number;
  }): Promise<GlobalApplyLockLease | null> {
    if (!this.current) return null;
    if (this.current.owner_id !== params.ownerId || this.current.fencing_token !== params.fencingToken) {
      return null;
    }
    const expiresMs = Date.parse(this.current.lease_expires_at_utc);
    // Fail-closed: once lease_expires_at_utc is reached (now >= expires), heartbeat cannot resurrect it.
    if (params.nowMs >= expiresMs) {
      return null;
    }
    this.current = {
      ...this.current,
      last_heartbeat_at_utc: new Date(params.nowMs).toISOString(),
      lease_expires_at_utc: new Date(params.nowMs + params.leaseTtlMs).toISOString(),
    };
    return { ...this.current };
  }

  async verifyLease(params: {
    ownerId: string;
    fencingToken: number;
    nowMs: number;
  }): Promise<boolean> {
    if (!this.current) return false;
    if (this.current.owner_id !== params.ownerId || this.current.fencing_token !== params.fencingToken) {
      return false;
    }
    const expiresMs = Date.parse(this.current.lease_expires_at_utc);
    return params.nowMs < expiresMs;
  }

  async release(params: { ownerId: string; fencingToken: number }): Promise<boolean> {
    if (!this.current) return false;
    if (this.current.owner_id !== params.ownerId || this.current.fencing_token !== params.fencingToken) {
      return false;
    }
    this.current = null;
    return true;
  }

  async reconcileExpired(params: { nowMs: number }): Promise<ExpiredLockReconciliation> {
    if (!this.current) return { reconciled: false, stale_lease: null };
    const expiresMs = Date.parse(this.current.lease_expires_at_utc);
    if (params.nowMs < expiresMs) {
      return { reconciled: false, stale_lease: null };
    }
    const stale = { ...this.current };
    this.current = null;
    return { reconciled: true, stale_lease: stale };
  }

  async inspect(): Promise<GlobalApplyLockLease | null> {
    return this.current ? { ...this.current } : null;
  }
}

/**
 * In-memory authoritative state store for onboarding sessions, approvals, and provisioning idempotency.
 */
export class InMemoryProvisioningStateStore implements ProvisioningStateStore {
  private readonly sessions = new Map<string, OnboardingSessionRecord>();
  private readonly approvals = new Map<string, ProvisioningApprovalRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  setSession(session: OnboardingSessionRecord): void {
    this.sessions.set(session.session_id, { ...session });
  }

  setApproval(approval: ProvisioningApprovalRecord): void {
    this.approvals.set(approval.approval_id, { ...approval });
  }

  async getSession(sessionId: string): Promise<OnboardingSessionRecord | null> {
    const row = this.sessions.get(sessionId);
    return row ? { ...row } : null;
  }

  async getApproval(approvalId: string): Promise<ProvisioningApprovalRecord | null> {
    const row = this.approvals.get(approvalId);
    return row ? { ...row } : null;
  }

  async claimApproval(params: { approvalId: string; ownerId: string; nowUtc: string }): Promise<boolean> {
    const row = this.approvals.get(params.approvalId);
    if (!row || row.revoked_at_utc) return false;
    if (row.claimed_by && row.claimed_by !== params.ownerId) return false;
    row.claimed_by = params.ownerId;
    row.claimed_at_utc = params.nowUtc;
    return true;
  }

  async getIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | null> {
    const row = this.idempotency.get(idempotencyKey);
    return row ? { ...row, result: row.result ? structuredClone(row.result) : null } : null;
  }

  async claimIdempotency(params: {
    idempotencyKey: string;
    intakePayloadHash: string;
    ownerId: string;
    nowUtc: string;
  }): Promise<
    | { outcome: "claimed" }
    | { outcome: "duplicate_settled"; record: IdempotencyRecord }
    | { outcome: "in_progress"; record: IdempotencyRecord }
    | { outcome: "conflict"; record: IdempotencyRecord }
  > {
    const existing = this.idempotency.get(params.idempotencyKey);
    if (existing) {
      const snapshot: IdempotencyRecord = {
        ...existing,
        result: existing.result ? structuredClone(existing.result) : null,
      };
      if (existing.intake_payload_hash !== params.intakePayloadHash) {
        return { outcome: "conflict", record: snapshot };
      }
      if (existing.state === "settled" && existing.result) {
        return { outcome: "duplicate_settled", record: snapshot };
      }
      return { outcome: "in_progress", record: snapshot };
    }
    this.idempotency.set(params.idempotencyKey, {
      idempotency_key: params.idempotencyKey,
      intake_payload_hash: params.intakePayloadHash,
      state: "in_progress",
      owner_id: params.ownerId,
      started_at_utc: params.nowUtc,
      result: null,
    });
    return { outcome: "claimed" };
  }

  async settleIdempotency(params: {
    idempotencyKey: string;
    ownerId: string;
    result: ProvisioningResult;
  }): Promise<void> {
    const existing = this.idempotency.get(params.idempotencyKey);
    if (!existing) return;
    // If reconciliation already marked this run ambiguous, never overwrite with a stale completion.
    if (existing.state === "settled" && existing.result?.ambiguous) return;
    if (existing.owner_id !== params.ownerId && existing.state === "settled") return;
    existing.state = "settled";
    existing.result = structuredClone(params.result);
  }

  async releasePreApplyClaims(params: {
    idempotencyKey: string;
    approvalId: string;
    ownerId: string;
  }): Promise<void> {
    const idem = this.idempotency.get(params.idempotencyKey);
    if (idem && idem.state === "in_progress" && idem.owner_id === params.ownerId) {
      this.idempotency.delete(params.idempotencyKey);
    }
    const approval = this.approvals.get(params.approvalId);
    if (approval && approval.claimed_by === params.ownerId) {
      approval.claimed_by = null;
      approval.claimed_at_utc = null;
    }
  }

  async markOrphanedAmbiguous(params: {
    idempotencyKey: string;
    nowUtc: string;
    reason: string;
  }): Promise<ProvisioningResult | null> {
    const existing = this.idempotency.get(params.idempotencyKey);
    if (!existing || existing.state === "settled") return existing?.result ?? null;
    const revMatch = existing.idempotency_key.match(/:v(\d+)$/);
    const revision = revMatch ? Number(revMatch[1]) : 1;
    const result: ProvisioningResult = {
      schema_version: PROVISIONING_SCHEMA_VERSION,
      idempotency_key: existing.idempotency_key,
      revision,
      status: "partial_failed",
      ambiguous: true,
      slug: "",
      demo_url: null,
      manual_book_url: null,
      admin_email: null,
      credential_secret_ref: null,
      readiness_checks: emptyReadinessChecks(),
      resources_created: [],
      cleanup_manifest: emptyCleanupManifest(),
      completed_at_utc: params.nowUtc,
      error_step: "apply_lock_reconciliation",
      error_code: "LOCK_LEASE_EXPIRED_ORPHANED",
      error_message: params.reason,
      plan_hash: null,
    };
    existing.state = "settled";
    existing.result = result;
    return structuredClone(result);
  }
}

/**
 * Manages 0600 credential files outside the git repository and maps them to opaque `credential_secret_ref` handles.
 * Never exposes file contents or raw credentials in logs, stdout, stderr, or provisioning results.
 */
export class LocalFileCredentialSecretStore implements CredentialSecretStore {
  private readonly refToPath = new Map<string, string>();
  private readonly baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = resolve(baseDir ?? join(tmpdir(), "invly-provisioning-credentials"));
  }

  async allocateCredentialFilePath(slug: string, idempotencyKey: string): Promise<string> {
    await mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    await chmod(this.baseDir, 0o700).catch(() => undefined);
    const keyHash = createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 12);
    const nonce = randomBytes(8).toString("hex");
    return join(this.baseDir, `${slug}-${keyHash}-${nonce}.json`);
  }

  async sealAndCreateRef(filePath: string): Promise<string | null> {
    try {
      const info = await stat(filePath);
      if (!info.isFile()) return null;
      await chmod(filePath, 0o600);
      const refId = createHash("sha256")
        .update(`${filePath}:${info.size}:${info.ino}:${randomBytes(16).toString("hex")}`)
        .digest("hex")
        .slice(0, 32);
      const opaqueRef = `file0600:${refId}`;
      this.refToPath.set(opaqueRef, filePath);
      return opaqueRef;
    } catch {
      return null;
    }
  }

  resolvePathForAuthorizedConsumer(opaqueRef: string): string | null {
    return this.refToPath.get(opaqueRef) ?? null;
  }
}
