import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVISIONING_APPLY_LOCK,
  PROVISIONING_APPROVAL_MAX_TTL_MS,
  PROVISIONING_CLI_APPROVAL_MAX_SECONDS,
  PROVISIONING_CLOCK,
  PROVISIONING_CREDENTIAL_STORE,
  PROVISIONING_DEFAULT_HEARTBEAT_MS,
  PROVISIONING_DEFAULT_LOCK_TTL_MS,
  PROVISIONING_DISPATCHER_OPTIONS,
  PROVISIONING_RUNNER,
  PROVISIONING_SCHEMA_VERSION,
  PROVISIONING_STATE_STORE,
  ProvisioningConflictError,
  ProvisioningGateError,
  ProvisioningLockError,
  ProvisioningValidationError,
  type Clock,
  type CredentialSecretStore,
  type GlobalApplyLockStore,
  type ProvisioningApprovalRecord,
  type ProvisioningDispatchRequest,
  type ProvisioningDispatcherOptions,
  type ProvisioningResult,
  type ProvisioningRunner,
  type ProvisioningStateStore,
  type ValidatedProvisioningIntakePayload,
} from "./provisioning.types";
import {
  emptyCleanupManifest,
  emptyReadinessChecks,
  normalizeApplyResult,
  normalizeDryRunOutput,
  parseProvisioningJson,
} from "./provisioning-normalizer";
import {
  computeIntakePayloadHash,
  validateIdempotencyKeyFormat,
  validateProvisioningExecutor,
  validateProvisioningPayload,
} from "./provisioning-validator";

const DEFAULT_BASE_DOMAIN = "invly.id";
const DEFAULT_SITE_BASE_PATH = "/Users/a/vps-restore/www/site";

/**
 * `onboarding-provisioning-dispatcher` v1 (spec §5.3, §6.1, T13/T16/T17).
 *
 * Enforces the 6 atomic security & reliability gates before invoking `invly_provision.py`:
 * 1. Executor allowlist (forbids `setup-invly-client.py`) & strict T-1 character allowlist on all intake fields.
 * 2. Authoritative approval & session state gate (`now < expires_at_utc` fail-closed, matching revision/hash, not opted_out/handoff_pending).
 * 3. Revision idempotency (`prov:{lead_id}:v{revision}`: same payload returns existing result; conflict rejects 409).
 * 4. Global `apply = 1` concurrency lease lock (`provisioning_global_apply_lock`) with TTL, heartbeat, and ambiguous-state reconciliation.
 * 5. Mandatory `invly_provision.py --dry-run --json` before any `--apply` invocation, executed via safe arg array (`shell: false`).
 * 6. Result normalization (`completed` / `pending` / `failed` / `partial_failed`) with `cleanup_manifest`, full readiness checks,
 *    and opaque `credential_secret_ref` (0600 file ref; never raw credentials in stdout/stderr/logs/payload).
 */
@Injectable()
export class OnboardingProvisioningDispatcherService {
  private readonly logger = new Logger(OnboardingProvisioningDispatcherService.name);
  private readonly options: Required<
    Pick<
      ProvisioningDispatcherOptions,
      | "defaultExecutorPath"
      | "lockTtlMs"
      | "heartbeatIntervalMs"
      | "dryRunTimeoutMs"
      | "applyTimeoutMs"
      | "baseDomain"
      | "siteBasePath"
      | "tempDir"
      | "ownerIdPrefix"
    >
  > & { allowedExecutorPaths?: string[] };

  constructor(
    @Inject(PROVISIONING_RUNNER) private readonly runner: ProvisioningRunner,
    @Inject(PROVISIONING_STATE_STORE) private readonly stateStore: ProvisioningStateStore,
    @Inject(PROVISIONING_APPLY_LOCK) private readonly applyLock: GlobalApplyLockStore,
    @Inject(PROVISIONING_CLOCK) private readonly clock: Clock,
    @Inject(PROVISIONING_CREDENTIAL_STORE) private readonly credentialStore: CredentialSecretStore,
    @Optional() @Inject(PROVISIONING_DISPATCHER_OPTIONS) opts?: ProvisioningDispatcherOptions,
  ) {
    this.options = {
      defaultExecutorPath: opts?.defaultExecutorPath ?? "/Users/a/projects/invly-provisioning/invly_provision.py",
      allowedExecutorPaths: opts?.allowedExecutorPaths,
      lockTtlMs: opts?.lockTtlMs ?? PROVISIONING_DEFAULT_LOCK_TTL_MS,
      heartbeatIntervalMs: opts?.heartbeatIntervalMs ?? PROVISIONING_DEFAULT_HEARTBEAT_MS,
      dryRunTimeoutMs: opts?.dryRunTimeoutMs ?? 120_000,
      applyTimeoutMs: opts?.applyTimeoutMs ?? 10 * 60_000,
      baseDomain: opts?.baseDomain ?? DEFAULT_BASE_DOMAIN,
      siteBasePath: opts?.siteBasePath ?? DEFAULT_SITE_BASE_PATH,
      tempDir: opts?.tempDir ?? join(tmpdir(), "invly-provisioning-intake"),
      ownerIdPrefix: opts?.ownerIdPrefix ?? "dispatcher",
    };
  }

  /**
   * Explicitly reconciles an expired `provisioning_global_apply_lock` left behind by a dead worker:
   * marks the orphaned in-progress job as `partial_failed` with `ambiguous: true` (NO auto-retry)
   * and clears the stale lock so future jobs can proceed.
   */
  async reconcileExpiredLock(): Promise<{ reconciled: boolean; orphanedResult: ProvisioningResult | null }> {
    const nowMs = this.clock.nowMs();
    const rec = await this.applyLock.reconcileExpired({ nowMs });
    if (!rec.reconciled || !rec.stale_lease) {
      return { reconciled: false, orphanedResult: null };
    }
    const orphanedResult = await this.stateStore.markOrphanedAmbiguous({
      idempotencyKey: rec.stale_lease.idempotency_key,
      nowUtc: new Date(nowMs).toISOString(),
      reason: `Global apply lock lease held by ${rec.stale_lease.owner_id} expired at ${rec.stale_lease.lease_expires_at_utc}; marked ambiguous without auto-retry`,
    });
    this.logger.warn(
      `Reconciled expired provisioning_global_apply_lock for ${rec.stale_lease.idempotency_key} (fencing=${rec.stale_lease.fencing_token})`,
    );
    return { reconciled: true, orphanedResult };
  }

  async dispatch(request: ProvisioningDispatchRequest): Promise<ProvisioningResult> {
    // ── Gate 1: Executor allowlist, idempotency key format, strict T-1 allowlist, canonical payload hash ──
    const executorPath = validateProvisioningExecutor(
      request.executor ?? this.options.defaultExecutorPath,
      this.options.allowedExecutorPaths,
    );
    validateIdempotencyKeyFormat(request.idempotency_key, request.lead_id, request.revision);

    const validated = validateProvisioningPayload(request.payload);
    const computedHash = computeIntakePayloadHash(request.payload);
    if (request.intake_payload_hash !== computedHash) {
      throw new ProvisioningValidationError(
        "PAYLOAD_HASH_MISMATCH",
        "intake_payload_hash does not match canonical hash of validated intake payload",
      );
    }

    // ── Gate 3 (pre-check): Return settled idempotent result or reject payload conflict (409) ──
    const existingIdem = await this.stateStore.getIdempotency(request.idempotency_key);
    if (existingIdem) {
      if (existingIdem.intake_payload_hash !== computedHash) {
        throw new ProvisioningConflictError(
          "IDEMPOTENCY_PAYLOAD_CONFLICT",
          `Idempotency key ${request.idempotency_key} already exists with a different intake_payload_hash`,
        );
      }
      if (existingIdem.state === "settled" && existingIdem.result) {
        return existingIdem.result;
      }
      throw new ProvisioningConflictError(
        "PROVISIONING_ALREADY_IN_PROGRESS",
        `Provisioning for ${request.idempotency_key} is already in progress`,
      );
    }

    // ── Gate 2: Authoritative approval & session state gate (fail-closed) ──
    const ownerId = `${this.options.ownerIdPrefix}-${randomBytes(6).toString("hex")}`;
    const approval = await this.assertApprovalAndSessionGate(request, { allowClaimedByOwnerId: ownerId });

    // ── Gate 3 (atomic claim): Claim revision idempotency key and approval atomically ──
    const claimNowUtc = this.clock.now().toISOString();
    const idemClaim = await this.stateStore.claimIdempotency({
      idempotencyKey: request.idempotency_key,
      intakePayloadHash: computedHash,
      ownerId,
      nowUtc: claimNowUtc,
    });
    if (idemClaim.outcome === "conflict") {
      throw new ProvisioningConflictError(
        "IDEMPOTENCY_PAYLOAD_CONFLICT",
        `Idempotency key ${request.idempotency_key} already exists with a different intake_payload_hash`,
      );
    }
    if (idemClaim.outcome === "duplicate_settled" && idemClaim.record.result) {
      return idemClaim.record.result;
    }
    if (idemClaim.outcome === "in_progress") {
      throw new ProvisioningConflictError(
        "PROVISIONING_ALREADY_IN_PROGRESS",
        `Provisioning for ${request.idempotency_key} is already in progress`,
      );
    }

    const approvalClaimed = await this.stateStore.claimApproval({
      approvalId: approval.approval_id,
      ownerId,
      nowUtc: claimNowUtc,
    });
    if (!approvalClaimed) {
      await this.stateStore.releasePreApplyClaims({
        idempotencyKey: request.idempotency_key,
        approvalId: approval.approval_id,
        ownerId,
      });
      throw new ProvisioningGateError(
        "APPROVAL_ALREADY_CLAIMED",
        `Approval ${approval.approval_id} has already been claimed or revoked`,
      );
    }

    // ── Gate 4: Acquire global apply=1 lock (`provisioning_global_apply_lock`) ──
    const lease = await this.applyLock.acquire({
      ownerId,
      idempotencyKey: request.idempotency_key,
      leaseTtlMs: this.options.lockTtlMs,
      nowMs: this.clock.nowMs(),
    });
    if (!lease) {
      await this.stateStore.releasePreApplyClaims({
        idempotencyKey: request.idempotency_key,
        approvalId: approval.approval_id,
        ownerId,
      });
      const currentLock = await this.applyLock.inspect();
      const expired = currentLock ? this.clock.nowMs() >= Date.parse(currentLock.lease_expires_at_utc) : false;
      throw new ProvisioningLockError(
        expired ? "GLOBAL_APPLY_LOCK_EXPIRED_RECONCILIATION_REQUIRED" : "GLOBAL_APPLY_LOCK_BUSY",
        expired
          ? "Global apply lock lease has expired and requires explicit reconciliation before new applies"
          : "Another provisioning apply is currently active (global concurrency=1)",
        currentLock ? { active_idempotency_key: currentLock.idempotency_key } : undefined,
      );
    }

    let lockLost = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let intakeFilePath: string | null = null;
    let applyInvoked = false;

    const stopHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    try {
      if (this.options.heartbeatIntervalMs > 0) {
        heartbeatTimer = setInterval(() => {
          void this.applyLock
            .heartbeat({
              ownerId,
              fencingToken: lease.fencing_token,
              leaseTtlMs: this.options.lockTtlMs,
              nowMs: this.clock.nowMs(),
            })
            .then((renewed) => {
              if (!renewed) lockLost = true;
            })
            .catch(() => {
              lockLost = true;
            });
        }, this.options.heartbeatIntervalMs);
        heartbeatTimer.unref?.();
      }

      intakeFilePath = await this.writeTempIntakeFile(request, validated);

      // ── Gate 5: Mandatory `--dry-run --json` before ANY `--apply` invocation ──
      const dryRunArgs = [
        intakeFilePath,
        "--dry-run",
        "--json",
        ...(request.skip_edge ? ["--skip-edge"] : []),
      ];
      const dryRunExec = await this.runner.exec(executorPath, dryRunArgs, {
        timeoutMs: this.options.dryRunTimeoutMs,
      });
      const dryRun = normalizeDryRunOutput(dryRunExec);
      const approvedPlanHash = dryRun.planHash?.trim() ?? "";
      if (!dryRun.ok || approvedPlanHash.length === 0) {
        const errorCode =
          dryRun.errorCode ??
          (dryRun.collisions.length > 0
            ? "DRY_RUN_COLLISION"
            : approvedPlanHash.length === 0
              ? "DRY_RUN_MISSING_PLAN_HASH"
              : "DRY_RUN_FAILED");
        const failedResult: ProvisioningResult = {
          schema_version: PROVISIONING_SCHEMA_VERSION,
          idempotency_key: request.idempotency_key,
          revision: request.revision,
          status: "failed",
          ambiguous: false,
          slug: validated.slug,
          demo_url: null,
          manual_book_url: null,
          admin_email: null,
          credential_secret_ref: null,
          readiness_checks: emptyReadinessChecks(),
          resources_created: [],
          cleanup_manifest: emptyCleanupManifest(),
          completed_at_utc: this.clock.now().toISOString(),
          error_step: "dry_run",
          error_code: errorCode,
          error_message:
            dryRun.errorMessage ??
            "Dry-run failed or did not return a valid non-empty plan_hash (fail-closed)",
          plan_hash: dryRun.planHash,
        };
        await this.stateStore.settleIdempotency({
          idempotencyKey: request.idempotency_key,
          ownerId,
          result: failedResult,
        });
        return failedResult;
      }

      // ── Re-verify Gate 2 & lock lease immediately before invoking `--apply` (closes T17 race window) ──
      const verifiedApproval = await this.assertApprovalAndSessionGate(request, { allowClaimedByOwnerId: ownerId });
      const lockStillValidBeforeApply =
        !lockLost &&
        (await this.applyLock.verifyLease({
          ownerId,
          fencingToken: lease.fencing_token,
          nowMs: this.clock.nowMs(),
        }));
      if (!lockStillValidBeforeApply) {
        await this.stateStore.releasePreApplyClaims({
          idempotencyKey: request.idempotency_key,
          approvalId: verifiedApproval.approval_id,
          ownerId,
        });
        throw new ProvisioningLockError(
          "LOCK_LEASE_LOST_BEFORE_APPLY",
          "Global apply lock lease expired before --apply started; aborting safely",
        );
      }

      // ── Gate 6: Safe `--apply --json` invocation with 0600 credentials file ──
      const credentialFilePath = await this.credentialStore.allocateCredentialFilePath(
        validated.slug,
        request.idempotency_key,
      );
      const nowEpochSec = Math.floor(this.clock.nowMs() / 1000);
      const approvalExpiresEpochSec = Math.floor(Date.parse(verifiedApproval.expires_at_utc) / 1000);
      const cliApprovalExpiresEpoch = Math.min(
        approvalExpiresEpochSec,
        nowEpochSec + PROVISIONING_CLI_APPROVAL_MAX_SECONDS,
      );

      if (!approvedPlanHash) {
        throw new ProvisioningGateError(
          "DRY_RUN_MISSING_PLAN_HASH",
          "Cannot invoke --apply without a valid non-empty plan_hash from --dry-run",
        );
      }

      const applyArgs = [
        intakeFilePath,
        "--apply",
        "--json",
        "--confirm-slug",
        validated.slug,
        "--approve-plan-hash",
        approvedPlanHash,
        "--approval-expires",
        String(cliApprovalExpiresEpoch),
        "--credentials-file",
        credentialFilePath,
        ...(request.skip_edge ? ["--skip-edge"] : []),
      ];

      applyInvoked = true;
      let applyExec: { exitCode: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut?: boolean };
      try {
        applyExec = await this.runner.exec(executorPath, applyArgs, {
          timeoutMs: this.options.applyTimeoutMs,
        });
      } catch (execErr) {
        applyExec = {
          exitCode: null,
          signal: "SIGKILL",
          stdout: "",
          stderr: execErr instanceof Error ? execErr.message : String(execErr),
          timedOut: false,
        };
      }

      stopHeartbeat();
      const leaseValidAfterApply =
        !lockLost &&
        (await this.applyLock.verifyLease({
          ownerId,
          fencingToken: lease.fencing_token,
          nowMs: this.clock.nowMs(),
        }));

      // Seal any generated credential file (preferring `credential_file` emitted in stdout) as 0600
      // and obtain an opaque ref (never raw credentials or raw filesystem paths).
      const parsedApply = parseProvisioningJson(applyExec.stdout);
      const emittedCredPath =
        typeof parsedApply?.credential_file === "string" && parsedApply.credential_file.trim().length > 0
          ? parsedApply.credential_file.trim()
          : null;
      const opaqueCredRef =
        (emittedCredPath ? await this.credentialStore.sealAndCreateRef(emittedCredPath) : null) ??
        (await this.credentialStore.sealAndCreateRef(credentialFilePath));

      const normalized = normalizeApplyResult({
        idempotencyKey: request.idempotency_key,
        revision: request.revision,
        validated,
        execResult: applyExec,
        dryRunPlanHash: approvedPlanHash,
        credentialSecretRef: leaseValidAfterApply ? opaqueCredRef : null,
        ambiguousFromLock: !leaseValidAfterApply,
        completedAtUtc: this.clock.now().toISOString(),
        baseDomain: this.options.baseDomain,
        siteBasePath: this.options.siteBasePath,
        skipEdge: Boolean(request.skip_edge),
      });

      await this.stateStore.settleIdempotency({
        idempotencyKey: request.idempotency_key,
        ownerId,
        result: normalized,
      });
      return normalized;
    } catch (err) {
      if (!applyInvoked) {
        await this.stateStore.releasePreApplyClaims({
          idempotencyKey: request.idempotency_key,
          approvalId: approval.approval_id,
          ownerId,
        });
      }
      throw err;
    } finally {
      stopHeartbeat();
      if (intakeFilePath) {
        await unlink(intakeFilePath).catch(() => undefined);
      }
      await this.applyLock
        .release({ ownerId, fencingToken: lease.fencing_token })
        .catch(() => undefined);
    }
  }

  private async assertApprovalAndSessionGate(
    request: ProvisioningDispatchRequest,
    opts: { allowClaimedByOwnerId?: string } = {},
  ): Promise<ProvisioningApprovalRecord> {
    const approvalInput = request.approval;
    if (!approvalInput || typeof approvalInput.approval_id !== "string" || approvalInput.approval_id.trim().length === 0) {
      throw new ProvisioningGateError("APPROVAL_REQUIRED", "A valid approval_id is required before provisioning");
    }

    const session = await this.stateStore.getSession(request.onboarding_session_id);
    if (!session || session.lead_id !== request.lead_id) {
      throw new ProvisioningGateError("SESSION_NOT_FOUND", "Authoritative onboarding session not found for lead");
    }
    if (session.opted_out || session.stage === "opted_out") {
      throw new ProvisioningGateError("SESSION_OPTED_OUT", "Provisioning blocked: session is opted_out");
    }
    if (
      session.handoff_pending ||
      session.bot_silenced ||
      session.stage === "handoff_pending" ||
      session.stage === "human_active"
    ) {
      throw new ProvisioningGateError(
        "SESSION_HANDOFF_PENDING",
        "Provisioning blocked: session is in handoff_pending / human_active state",
      );
    }
    if (session.stage === "closed" || session.stage === "converted") {
      throw new ProvisioningGateError(
        "SESSION_TERMINAL",
        `Provisioning blocked: session is already in terminal stage "${session.stage}"`,
      );
    }
    if (session.stage !== "siap_disetujui") {
      throw new ProvisioningGateError(
        "SESSION_STAGE_NOT_READY",
        `Provisioning blocked: session stage must be "siap_disetujui" (got "${session.stage}")`,
        { stage: session.stage, required_stage: "siap_disetujui" },
      );
    }

    const approval = await this.stateStore.getApproval(approvalInput.approval_id);
    if (!approval) {
      throw new ProvisioningGateError("APPROVAL_NOT_FOUND", "Approval record not found");
    }
    if (approval.revoked_at_utc) {
      throw new ProvisioningGateError("APPROVAL_REVOKED", "Approval has been revoked");
    }
    if (
      approval.lead_id !== request.lead_id ||
      approval.onboarding_session_id !== request.onboarding_session_id
    ) {
      throw new ProvisioningGateError("APPROVAL_SCOPE_MISMATCH", "Approval does not belong to this lead/session");
    }
    if (approval.approved_by !== approvalInput.approved_by || approval.expires_at_utc !== approvalInput.expires_at_utc) {
      throw new ProvisioningGateError("APPROVAL_METADATA_MISMATCH", "Approval metadata does not match authoritative record");
    }
    if (approval.revision !== request.revision || session.revision !== request.revision) {
      throw new ProvisioningGateError(
        "STALE_APPROVAL_REVISION",
        `Approval/session revision mismatch (request=${request.revision}, approval=${approval.revision}, session=${session.revision})`,
      );
    }
    if (
      approval.intake_payload_hash !== request.intake_payload_hash ||
      session.intake_payload_hash !== request.intake_payload_hash
    ) {
      throw new ProvisioningGateError(
        "STALE_APPROVAL_PAYLOAD_HASH",
        "Approval/session intake_payload_hash does not match request payload (intake modified after approval)",
      );
    }
    if (approval.claimed_by && approval.claimed_by !== opts.allowClaimedByOwnerId) {
      throw new ProvisioningGateError("APPROVAL_ALREADY_CLAIMED", "Approval was already claimed by another execution");
    }

    const approvedAtMs = Date.parse(approval.approved_at_utc);
    const expiresAtMs = Date.parse(approval.expires_at_utc);
    if (!Number.isFinite(approvedAtMs) || !Number.isFinite(expiresAtMs) || expiresAtMs <= approvedAtMs) {
      throw new ProvisioningGateError("APPROVAL_TIMESTAMP_INVALID", "Approval timestamps are invalid");
    }
    if (expiresAtMs - approvedAtMs > PROVISIONING_APPROVAL_MAX_TTL_MS) {
      throw new ProvisioningGateError(
        "APPROVAL_TTL_EXCEEDED",
        "Approval TTL exceeds the maximum allowed 24 hours",
      );
    }

    // Fail-closed exact-expiry gate: `now >= expires_at_utc` (including exact equality) is EXPIRED.
    const nowMs = this.clock.nowMs();
    if (nowMs >= expiresAtMs) {
      throw new ProvisioningGateError(
        "APPROVAL_EXPIRED",
        `Approval expired at ${approval.expires_at_utc} (fail-closed on now >= expires_at_utc)`,
        { now_utc: new Date(nowMs).toISOString(), expires_at_utc: approval.expires_at_utc },
      );
    }

    return approval;
  }

  private async writeTempIntakeFile(
    request: ProvisioningDispatchRequest,
    validated: ValidatedProvisioningIntakePayload,
  ): Promise<string> {
    await mkdir(this.options.tempDir, { recursive: true, mode: 0o700 });
    const filePath = join(this.options.tempDir, `intake-${validated.slug}-${randomBytes(8).toString("hex")}.json`);
    const intakeJson: Record<string, unknown> = {
      nama_usaha: validated.nama_usaha,
      nama_pemilik: validated.nama_pemilik,
      alamat: validated.alamat,
      nomor_toko: validated.phone,
      slug: validated.slug,
      lead_id: request.lead_id,
      idempotency_key: request.idempotency_key,
    };
    if (validated.cabang_tambahan.length > 0) {
      intakeJson.cabang_tambahan = validated.cabang_tambahan;
    }
    if (validated.plan) {
      intakeJson.plan = validated.plan;
    }
    if (validated.domain) {
      intakeJson.domain = validated.domain;
    }
    await writeFile(filePath, JSON.stringify(intakeJson, null, 2), { encoding: "utf8", mode: 0o600 });
    await chmod(filePath, 0o600).catch(() => undefined);
    return filePath;
  }
}
