import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryGlobalApplyLockStore,
  InMemoryProvisioningStateStore,
  LocalFileCredentialSecretStore,
  OnboardingProvisioningDispatcherService,
  ProvisioningConflictError,
  ProvisioningExecutorForbiddenError,
  ProvisioningGateError,
  ProvisioningLockError,
  ProvisioningValidationError,
  SafeChildProcessProvisioningRunner,
  computeIntakePayloadHash,
  expectedIdempotencyKey,
  normalizeDryRunOutput,
  type Clock,
  type OnboardingSessionRecord,
  type OnboardingStage,
  type ProvisioningApprovalRecord,
  type ProvisioningDispatchRequest,
  type ProvisioningIntakePayload,
  type ProvisioningRunner,
  type RunnerExecOptions,
  type RunnerExecResult,
} from "./index";

class FakeClock implements Clock {
  private ms: number;
  constructor(iso: string) {
    this.ms = Date.parse(iso);
  }
  now(): Date {
    return new Date(this.ms);
  }
  nowMs(): number {
    return this.ms;
  }
  advanceMs(delta: number): void {
    this.ms += delta;
  }
  setIso(iso: string): void {
    this.ms = Date.parse(iso);
  }
}

interface RecordedCall {
  executorPath: string;
  args: string[];
  mode: "dry-run" | "apply" | "other";
}

class FakeProvisioningRunner implements ProvisioningRunner {
  readonly calls: RecordedCall[] = [];
  activeApplies = 0;
  maxConcurrentApplies = 0;
  handler: (executorPath: string, args: string[], options?: RunnerExecOptions) => Promise<RunnerExecResult>;

  constructor(
    handler?: (executorPath: string, args: string[], options?: RunnerExecOptions) => Promise<RunnerExecResult>,
  ) {
    this.handler = handler ?? (async (_exec, args) => defaultSuccessHandler(args));
  }

  async exec(executorPath: string, args: string[], options?: RunnerExecOptions): Promise<RunnerExecResult> {
    const mode = args.includes("--dry-run") ? "dry-run" : args.includes("--apply") ? "apply" : "other";
    this.calls.push({ executorPath, args: [...args], mode });
    if (mode === "apply") {
      this.activeApplies += 1;
      if (this.activeApplies > this.maxConcurrentApplies) {
        this.maxConcurrentApplies = this.activeApplies;
      }
    }
    try {
      return await this.handler(executorPath, args, options);
    } finally {
      if (mode === "apply") {
        this.activeApplies -= 1;
      }
    }
  }
}

function getArgValue(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

const FAKE_PLAN_HASH = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const REAL_STEP_DEFS: Array<{ id: string; title: string; touches: string[]; edge: string | null }> = [
  { id: "clone", title: "Clone repo (branch demo-main) ke direktori klien", touches: ["fs:~/vps-restore"], edge: null },
  { id: "env", title: ".env dari template bersih (rahasia acak per klien)", touches: ["fs:~/vps-restore"], edge: null },
  { id: "composer", title: "composer install --no-dev", touches: ["fs:~/vps-restore"], edge: null },
  { id: "npm", title: "npm ci + build", touches: ["fs:~/vps-restore"], edge: null },
  { id: "storage", title: "storage:link", touches: ["fs:~/vps-restore"], edge: null },
  { id: "db", title: "Buat database + user MySQL (password acak per klien)", touches: ["mysql"], edge: null },
  { id: "migrate", title: "migrate --force", touches: ["mysql"], edge: null },
  { id: "seed", title: "db:seed (hanya bila DB masih kosong)", touches: ["mysql"], edge: null },
  { id: "bootstrap", title: "invly:bootstrap (data toko/cabang/akun, password acak)", touches: ["mysql"], edge: null },
  { id: "cache", title: "config/route/view cache", touches: ["fs:~/vps-restore"], edge: null },
  { id: "nginx", title: "Tambah server block nginx + reload (diuji dulu, ada backup)", touches: ["nginx"], edge: "nginx" },
  { id: "services", title: "Tambah host ke services.json", touches: ["nginx"], edge: "nginx" },
  { id: "cloudflare", title: "DNS CNAME + ingress tunnel Cloudflare", touches: ["cloudflare"], edge: "cloudflare" },
  { id: "pm2", title: "pm2 start (reverb, queue x2, scheduler) + pm2 save", touches: ["pm2"], edge: "pm2" },
  { id: "verify", title: "Verifikasi: HTTP lokal & publik, antrean online", touches: ["read-only"], edge: "pm2" },
];

function buildRealSteps(statusFor: (id: string, edge: string | null) => string) {
  return REAL_STEP_DEFS.map((s) => ({
    id: s.id,
    title: s.title,
    touches: [...s.touches],
    edge: s.edge,
    protected_stack: true,
    status: statusFor(s.id, s.edge),
  }));
}

async function defaultSuccessHandler(args: string[]): Promise<RunnerExecResult> {
  const skipEdge = args.includes("--skip-edge");
  if (args.includes("--dry-run")) {
    const slug = "usaha-contoh-nusantara";
    return {
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        status: "dry_run",
        ok: true,
        mode: "dry-run",
        slug,
        url: `https://${slug}.invly.id`,
        plan_hash: FAKE_PLAN_HASH,
        reverb_port: 6001,
        steps: buildRealSteps((_id, edge) => (skipEdge && edge ? "ditunda (--skip-edge)" : "akan dijalankan")),
        notes: [],
        summary: `INVLY provisioning: Usaha Contoh Nusantara  [DRY-RUN]  -> tidak ada yang diubah`,
      }),
      stderr: "",
    };
  }
  const credFile = getArgValue(args, "--credentials-file");
  const slug = getArgValue(args, "--confirm-slug") ?? "usaha-contoh-nusantara";
  const approvedPlanHash = getArgValue(args, "--approve-plan-hash") ?? FAKE_PLAN_HASH;
  if (credFile) {
    await writeFile(
      credFile,
      JSON.stringify([{ role: "owner", email: `owner@${slug}.invly.id`, password: "SuperSecretPassword12345!" }]),
      { mode: 0o600 },
    );
  }
  // Matches the REAL `invly_provision.py --apply --json` stdout contract (NO synthetic `verify`, `readiness_checks`, or `cleanup_manifest`).
  const payload: Record<string, unknown> = {
    status: "ok",
    ok: true,
    mode: "apply",
    slug,
    url: `https://${slug}.invly.id`,
    plan_hash: approvedPlanHash,
    reverb_port: 6001,
    steps: buildRealSteps((_id, edge) => (skipEdge && edge ? "ditunda (--skip-edge)" : "selesai")),
    notes: [],
    error_step: null,
    error: null,
    log: `/Users/a/vps-restore/_logs/${slug}-20261207-090000.log`,
    summary: `INVLY provisioning: ${slug}  [APPLY]  -> selesai`,
  };
  if (credFile) {
    payload.credential_file = credFile;
  }
  return {
    exitCode: 0,
    signal: null,
    stdout: JSON.stringify(payload),
    stderr: "",
  };
}

function makeValidPayload(overrides: Partial<ProvisioningIntakePayload> = {}): ProvisioningIntakePayload {
  return {
    nama_pemilik: "Contoh Pemilik",
    nama_usaha: "Usaha Contoh Nusantara",
    slug_proposed: "usaha-contoh-nusantara",
    alamat: "Jl. Contoh Raya No. 10, Bandung",
    phone: "6281200000001",
    cabang: 1,
    cabang_tambahan: [],
    logo_storage_key: "private/ws_onboarding/logos/f47ac10b-58cc.png",
    logo_sha256: `sha256:${"a".repeat(64)}`,
    logo_sanitized_bytes: 184320,
    plan: "bulanan",
    ...overrides,
  };
}

async function makeHarness(opts: {
  nowIso?: string;
  lockTtlMs?: number;
  heartbeatIntervalMs?: number;
  runner?: FakeProvisioningRunner;
} = {}) {
  const workDir = await mkdtemp(join(tmpdir(), "c21-dispatcher-test-"));
  const clock = new FakeClock(opts.nowIso ?? "2026-12-07T09:00:00.000Z");
  const stateStore = new InMemoryProvisioningStateStore();
  const applyLock = new InMemoryGlobalApplyLockStore();
  const credentialStore = new LocalFileCredentialSecretStore(join(workDir, "credentials"));
  const runner = opts.runner ?? new FakeProvisioningRunner();
  const dispatcher = new OnboardingProvisioningDispatcherService(
    runner,
    stateStore,
    applyLock,
    clock,
    credentialStore,
    {
      defaultExecutorPath: "/Users/a/projects/invly-provisioning/invly_provision.py",
      lockTtlMs: opts.lockTtlMs ?? 15 * 60_000,
      heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 0,
      tempDir: join(workDir, "intake"),
    },
  );

  const seedValidLead = (params: {
    leadId?: string;
    sessionId?: string;
    approvalId?: string;
    revision?: number;
    payload?: ProvisioningIntakePayload;
    approvedAtUtc?: string;
    expiresAtUtc?: string;
    sessionOverrides?: Partial<OnboardingSessionRecord>;
    approvalOverrides?: Partial<ProvisioningApprovalRecord>;
  } = {}): ProvisioningDispatchRequest => {
    const leadId = params.leadId ?? "lead_test_001";
    const sessionId = params.sessionId ?? "onb_test_001";
    const approvalId = params.approvalId ?? "apr_test_001";
    const revision = params.revision ?? 2;
    const payload = params.payload ?? makeValidPayload();
    const hash = computeIntakePayloadHash(payload);
    const approvedAtUtc = params.approvedAtUtc ?? "2026-12-07T08:00:00.000Z";
    const expiresAtUtc = params.expiresAtUtc ?? "2026-12-08T08:00:00.000Z";

    stateStore.setSession({
      session_id: sessionId,
      lead_id: leadId,
      stage: "siap_disetujui",
      revision,
      intake_payload_hash: hash,
      bot_silenced: false,
      opted_out: false,
      handoff_pending: false,
      ...params.sessionOverrides,
    });
    stateStore.setApproval({
      approval_id: approvalId,
      lead_id: leadId,
      onboarding_session_id: sessionId,
      revision,
      intake_payload_hash: hash,
      approved_by: "founder",
      approved_at_utc: approvedAtUtc,
      expires_at_utc: expiresAtUtc,
      revoked_at_utc: null,
      claimed_by: null,
      claimed_at_utc: null,
      ...params.approvalOverrides,
    });
    return {
      schema_version: "1.4",
      executor: "/Users/a/projects/invly-provisioning/invly_provision.py",
      idempotency_key: expectedIdempotencyKey(leadId, revision),
      lead_id: leadId,
      onboarding_session_id: sessionId,
      revision,
      intake_payload_hash: hash,
      dry_run_required: true,
      approval: {
        approval_id: approvalId,
        approved_by: "founder",
        approved_at_utc: approvedAtUtc,
        expires_at_utc: expiresAtUtc,
      },
      payload,
    };
  };

  const cleanup = () => rm(workDir, { recursive: true, force: true });
  return { workDir, clock, stateStore, applyLock, credentialStore, runner, dispatcher, seedValidLead, cleanup };
}

// ============================================================================
// T13: Strict T-1 Character Allowlist & Legacy Script Rejection
// ============================================================================

test("T13: rejects T-1 shell/SQL/env/control injection payloads across all client fields with 0 runner calls", async () => {
  const h = await makeHarness();
  try {
    const baseReq = h.seedValidLead();
    const maliciousPayloads: Array<{ label: string; mutate: (p: ProvisioningIntakePayload) => void }> = [
      { label: "nama_usaha $()", mutate: (p) => { p.nama_usaha = "Toko $(id)"; } },
      { label: "nama_usaha backtick", mutate: (p) => { p.nama_usaha = "Toko `whoami`"; } },
      { label: "nama_usaha SQL quote/semicolon", mutate: (p) => { p.nama_usaha = "Toko'; DROP TABLE users;--"; } },
      { label: "nama_usaha double quote", mutate: (p) => { p.nama_usaha = 'Toko "Admin"'; } },
      { label: "nama_usaha backslash", mutate: (p) => { p.nama_usaha = "Toko \\evil"; } },
      { label: "nama_usaha newline dotenv injection", mutate: (p) => { p.nama_usaha = "Toko Aman\nAPP_DEBUG=true"; } },
      { label: "nama_usaha CRLF", mutate: (p) => { p.nama_usaha = "Toko Aman\r\nX=1"; } },
      { label: "nama_usaha NUL byte", mutate: (p) => { p.nama_usaha = "Toko\0Aman"; } },
      { label: "nama_usaha pipe", mutate: (p) => { p.nama_usaha = "Toko | cat /etc/passwd"; } },
      { label: "nama_usaha ampersand", mutate: (p) => { p.nama_usaha = "Toko & id"; } },
      { label: "nama_usaha HTML/angle brackets", mutate: (p) => { p.nama_usaha = "Toko <script>alert(1)</script>"; } },
      { label: "nama_usaha URL", mutate: (p) => { p.nama_usaha = "Toko https://evil.com"; } },
      { label: "nama_usaha domain URL", mutate: (p) => { p.nama_usaha = "Kunjungi www.evil.com sekarang"; } },
      { label: "nama_usaha emoji", mutate: (p) => { p.nama_usaha = "Toko Jaya 🚀"; } },
      { label: "nama_usaha Unicode line separator", mutate: (p) => { p.nama_usaha = "Toko\u2028Aman"; } },
      { label: "nama_pemilik injection", mutate: (p) => { p.nama_pemilik = "Budi $(whoami)"; } },
      { label: "nama_pemilik digits/symbols", mutate: (p) => { p.nama_pemilik = "Budi;rm -rf /"; } },
      { label: "alamat newline injection", mutate: (p) => { p.alamat = "Jl. Merdeka No. 10\nDB_PASSWORD=hacked"; } },
      { label: "alamat quotes/backticks", mutate: (p) => { p.alamat = "Jl. `id` No. 10, Bandung"; } },
      {
        label: "cabang_tambahan nama injection",
        mutate: (p) => {
          p.cabang = 2;
          p.cabang_tambahan = [{ nama: "Cabang $(id)", alamat: "Jl. Asia Afrika No. 20, Bandung" }];
        },
      },
      {
        label: "cabang_tambahan alamat injection",
        mutate: (p) => {
          p.cabang = 2;
          p.cabang_tambahan = [{ nama: "Cabang Timur", alamat: "Jl. Asia Afrika No. 20; DROP DATABASE invly" }];
        },
      },
      { label: "phone shell metachar", mutate: (p) => { p.phone = "6281200000001;id"; } },
      { label: "phone newline", mutate: (p) => { p.phone = "6281200000001\nfoo"; } },
      { label: "phone non-mobile landline", mutate: (p) => { p.phone = "0224231234"; } },
    ];

    for (const tc of maliciousPayloads) {
      const payload = makeValidPayload();
      tc.mutate(payload);
      await assert.rejects(
        () => h.dispatcher.dispatch({ ...baseReq, payload }),
        (err: unknown) => err instanceof ProvisioningValidationError,
        `Expected ProvisioningValidationError for ${tc.label}`,
      );
    }

    assert.equal(h.runner.calls.length, 0, "Runner must never be called when T-1 allowlist fails");
  } finally {
    await h.cleanup();
  }
});

test("T13: rejects branch count > 3, reserved slugs, oversized logos, and setup-invly-client.py", async () => {
  const h = await makeHarness();
  try {
    const req = h.seedValidLead();

    // >3 branches requires Founder handoff
    await assert.rejects(
      () =>
        h.dispatcher.dispatch({
          ...req,
          payload: makeValidPayload({
            cabang: 4,
            cabang_tambahan: [
              { nama: "Cabang Satu", alamat: "Jl. Sudirman No. 1, Bandung" },
              { nama: "Cabang Dua", alamat: "Jl. Sudirman No. 2, Bandung" },
              { nama: "Cabang Tiga", alamat: "Jl. Sudirman No. 3, Bandung" },
            ],
          }),
        }),
      (err: unknown) =>
        err instanceof ProvisioningValidationError && err.code === "BRANCH_LIMIT_EXCEEDED_HANDOFF_REQUIRED",
    );

    // Reserved slug
    await assert.rejects(
      () => h.dispatcher.dispatch({ ...req, payload: makeValidPayload({ slug_proposed: "ws-admin" }) }),
      (err: unknown) => err instanceof ProvisioningValidationError && err.code === "RESERVED_SLUG",
    );

    // Logo > 2 MB (2 MB + 1 byte)
    await assert.rejects(
      () =>
        h.dispatcher.dispatch({
          ...req,
          payload: makeValidPayload({ logo_sanitized_bytes: 2 * 1024 * 1024 + 1 }),
        }),
      (err: unknown) => err instanceof ProvisioningValidationError && err.code === "LOGO_SIZE_INVALID",
    );

    // Logo path traversal
    await assert.rejects(
      () =>
        h.dispatcher.dispatch({
          ...req,
          payload: makeValidPayload({ logo_storage_key: "private/../../etc/passwd" }),
        }),
      (err: unknown) => err instanceof ProvisioningValidationError && err.code === "INVALID_LOGO_KEY",
    );

    // Legacy script setup-invly-client.py strictly forbidden
    for (const forbidden of [
      "/Users/a/projects/setup-invly-client.py",
      "setup-invly-client.py",
      "/tmp/invly_provision.py; setup-invly-client.py",
      "/Users/a/projects/invly-provisioning/other.py",
    ]) {
      await assert.rejects(
        () => h.dispatcher.dispatch({ ...req, executor: forbidden }),
        (err: unknown) => err instanceof ProvisioningExecutorForbiddenError,
        `Expected ProvisioningExecutorForbiddenError for ${forbidden}`,
      );
    }

    // Defense-in-depth in SafeChildProcessProvisioningRunner directly
    const safeRunner = new SafeChildProcessProvisioningRunner("python3");
    await assert.rejects(
      () => safeRunner.exec("/Users/a/setup-invly-client.py", ["--dry-run"]),
      (err: unknown) => err instanceof ProvisioningExecutorForbiddenError && err.code === "LEGACY_SCRIPT_FORBIDDEN",
    );
    await assert.rejects(
      () => safeRunner.exec("/Users/a/invly_provision.py", ["intake.json", "--emit-credentials"]),
      (err: unknown) => err instanceof ProvisioningExecutorForbiddenError && err.code === "UNSAFE_CREDENTIAL_FLAG",
    );

    assert.equal(h.runner.calls.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("T13: SafeChildProcessProvisioningRunner uses execFile with shell:false and argument array", async () => {
  const dir = await mkdtemp(join(tmpdir(), "c21-safe-runner-"));
  try {
    // Harmless isolated python fixture named invly_provision.py that echoes sys.argv as JSON
    const fakeScript = join(dir, "invly_provision.py");
    await writeFile(fakeScript, "import json, sys\nprint(json.dumps({'argv': sys.argv[1:]}))\n", "utf8");
    const runner = new SafeChildProcessProvisioningRunner("python3", [fakeScript]);
    const res = await runner.exec(fakeScript, ["--dry-run", "--json", "$(echo pwned)"]);
    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.stdout) as { argv: string[] };
    // Exact literal string preserved (not shell-expanded)
    assert.deepEqual(parsed.argv, ["--dry-run", "--json", "$(echo pwned)"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// T16: Concurrency=1, Mandatory Dry-Run, Status Normalization, Cleanup Manifest, & 0600 Credentials
// ============================================================================

test("T16: enforces mandatory dry-run before apply, normalizes completed result, and returns opaque 0600 credential_secret_ref without leaking secrets", async () => {
  const h = await makeHarness();
  try {
    const req = h.seedValidLead();
    const res = await h.dispatcher.dispatch(req);

    // Exact call sequence: dry-run FIRST, apply SECOND
    assert.equal(h.runner.calls.length, 2);
    assert.equal(h.runner.calls[0].mode, "dry-run");
    assert.ok(h.runner.calls[0].args.includes("--dry-run"));
    assert.ok(h.runner.calls[0].args.includes("--json"));

    assert.equal(h.runner.calls[1].mode, "apply");
    const applyArgs = h.runner.calls[1].args;
    assert.ok(applyArgs.includes("--apply"));
    assert.ok(applyArgs.includes("--json"));
    assert.equal(getArgValue(applyArgs, "--confirm-slug"), "usaha-contoh-nusantara");
    assert.equal(getArgValue(applyArgs, "--approve-plan-hash"), FAKE_PLAN_HASH);
    const cliExpires = Number(getArgValue(applyArgs, "--approval-expires"));
    const nowSec = Math.floor(h.clock.nowMs() / 1000);
    assert.ok(cliExpires > nowSec && cliExpires <= nowSec + 900, "CLI --approval-expires must be capped at now+900s");
    const credFile = getArgValue(applyArgs, "--credentials-file");
    assert.ok(credFile && credFile.length > 0);

    // Normalized completed result
    assert.equal(res.status, "completed");
    assert.equal(res.ambiguous, false);
    assert.equal(res.slug, "usaha-contoh-nusantara");
    assert.equal(res.demo_url, "https://usaha-contoh-nusantara.invly.id");
    assert.equal(res.manual_book_url, "https://usaha-contoh-nusantara.invly.id/manual-book");
    assert.deepEqual(res.readiness_checks, {
      http_local: 200,
      http_public: 200,
      queue_alive: true,
      reverb_online: true,
      scheduler_online: true,
    });
    assert.equal(res.cleanup_manifest.db_name, "usaha_contoh_nusantara");
    assert.equal(res.cleanup_manifest.db_user, "usaha_contoh_nusantara");
    assert.equal(res.cleanup_manifest.site_path, "/Users/a/vps-restore/www/site/usaha-contoh-nusantara");
    assert.equal(res.cleanup_manifest.nginx_server_block_id, "usaha-contoh-nusantara.invly.id");
    assert.deepEqual(res.cleanup_manifest.pm2_processes, [
      "laravel-reverb-usaha-contoh-nusantara",
      "laravel-queue-usaha-contoh-nusantara",
      "laravel-scheduler-usaha-contoh-nusantara",
    ]);
    assert.ok(res.resources_created.includes("site_dir:/Users/a/vps-restore/www/site/usaha-contoh-nusantara"));
    assert.ok(res.resources_created.includes("mysql_db:usaha_contoh_nusantara"));
    assert.ok(res.resources_created.includes("nginx:usaha-contoh-nusantara.invly.id"));
    assert.ok(res.resources_created.includes("services_json"));
    assert.ok(res.resources_created.includes("cf_dns:usaha-contoh-nusantara.invly.id"));
    assert.ok(res.resources_created.includes("cf_dns:ws-usaha-contoh-nusantara.invly.id"));
    assert.ok(res.resources_created.includes("cf_tunnel_ingress"));
    assert.ok(res.resources_created.includes("pm2:laravel-reverb-usaha-contoh-nusantara"));

    // Opaque credential ref backed by 0600 file; NO raw password or file path leaked in result JSON
    assert.ok(res.credential_secret_ref?.startsWith("file0600:"));
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes("SuperSecretPassword12345!"), false, "Raw password must NEVER appear in result");
    assert.equal(serialized.includes(credFile!), false, "Raw credential file path must NOT leak in opaque ref");
    const resolvedPath = h.credentialStore.resolvePathForAuthorizedConsumer(res.credential_secret_ref!);
    assert.equal(resolvedPath, credFile);
    const st = await stat(resolvedPath!);
    assert.equal(st.mode & 0o777, 0o600, "Credential file must be mode 0600");

    // Lock released cleanly after completion
    assert.equal(await h.applyLock.inspect(), null);
  } finally {
    await h.cleanup();
  }
});

test("T16: dry-run failure/collision stops before --apply and returns failed with 0 resources created", async () => {
  const runner = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) {
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          status: "dry_run",
          ok: false,
          mode: "dry-run",
          slug: "usaha-contoh-nusantara",
          steps: [{ id: "clone", status: "TABRAKAN: Direktori sudah ada untuk klien lain" }],
        }),
        stderr: "",
      };
    }
    throw new Error("--apply MUST NOT be called after failed dry-run");
  });
  const h = await makeHarness({ runner });
  try {
    const req = h.seedValidLead();
    const res = await h.dispatcher.dispatch(req);
    assert.equal(res.status, "failed");
    assert.equal(res.ambiguous, false);
    assert.equal(res.error_step, "dry_run");
    assert.equal(res.error_code, "DRY_RUN_COLLISION");
    assert.deepEqual(res.resources_created, []);
    assert.equal(res.credential_secret_ref, null);
    assert.equal(runner.calls.length, 1, "Only dry-run must be invoked");
    assert.equal(runner.calls[0].mode, "dry-run");
  } finally {
    await h.cleanup();
  }
});

test("T16: global concurrency=1 lock blocks second simultaneous --apply and allows it after first releases", async () => {
  let releaseFirstApply!: () => void;
  const firstApplyStarted = new Promise<void>((resolve) => {
    // resolved inside handler
    (globalThis as Record<string, unknown>).__c21ResolveStarted = resolve;
  });
  const firstApplyGate = new Promise<void>((resolve) => {
    releaseFirstApply = resolve;
  });

  const runner = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--apply") && getArgValue(args, "--confirm-slug") === "usaha-pertama") {
      ((globalThis as Record<string, unknown>).__c21ResolveStarted as () => void)();
      await firstApplyGate;
    }
    return defaultSuccessHandler(args);
  });

  const h = await makeHarness({ runner });
  try {
    const req1 = h.seedValidLead({
      leadId: "lead_1",
      sessionId: "onb_1",
      approvalId: "apr_1",
      revision: 1,
      payload: makeValidPayload({ nama_usaha: "Usaha Pertama", slug_proposed: "usaha-pertama" }),
    });
    const req2 = h.seedValidLead({
      leadId: "lead_2",
      sessionId: "onb_2",
      approvalId: "apr_2",
      revision: 1,
      payload: makeValidPayload({ nama_usaha: "Usaha Kedua", slug_proposed: "usaha-kedua" }),
    });

    const p1 = h.dispatcher.dispatch(req1);
    await firstApplyStarted;

    // Second job arrives while first holds provisioning_global_apply_lock
    await assert.rejects(
      () => h.dispatcher.dispatch(req2),
      (err: unknown) => err instanceof ProvisioningLockError && err.code === "GLOBAL_APPLY_LOCK_BUSY",
    );
    assert.equal(runner.maxConcurrentApplies, 1);

    releaseFirstApply();
    const res1 = await p1;
    assert.equal(res1.status, "completed");

    // Once first completes and releases lock, second job can proceed cleanly
    const res2 = await h.dispatcher.dispatch(req2);
    assert.equal(res2.status, "completed");
    assert.equal(runner.maxConcurrentApplies, 1);
  } finally {
    delete (globalThis as Record<string, unknown>).__c21ResolveStarted;
    await h.cleanup();
  }
});

test("T16: distinguishes real invly_provision.py failed (0 resources) vs partial_failed (>=1 resource) with deterministic cleanup_manifest and no auto-retry", async () => {
  // Case A: real pre-apply ProvisionError (0 resources created/touched) -> failed
  const runnerZero = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) return defaultSuccessHandler(args);
    return {
      exitCode: 1,
      signal: null,
      stdout: JSON.stringify({
        status: "error",
        ok: false,
        error: "Tabrakan terdeteksi, dibatalkan:\n  TABRAKAN: Direktori sudah ada untuk klien lain",
      }),
      stderr: "",
    };
  });
  const hZero = await makeHarness({ runner: runnerZero });
  try {
    const resZero = await hZero.dispatcher.dispatch(hZero.seedValidLead());
    assert.equal(resZero.status, "failed");
    assert.equal(resZero.ambiguous, false);
    assert.equal(resZero.error_step, "preflight");
    assert.deepEqual(resZero.resources_created, []);
    assert.equal(resZero.cleanup_manifest.site_path, null);
    assert.equal(resZero.cleanup_manifest.db_name, null);
    assert.equal(resZero.cleanup_manifest.db_user, null);
    assert.equal(resZero.cleanup_manifest.nginx_server_block_id, null);
    assert.deepEqual(resZero.cleanup_manifest.pm2_processes, []);
    assert.equal(resZero.demo_url, null);
    assert.equal(resZero.credential_secret_ref, null);
    assert.equal(runnerZero.calls.filter((c) => c.mode === "apply").length, 1, "No auto-retry");
  } finally {
    await hZero.cleanup();
  }

  // Case B: real step failure on first resource-creating step (clone GAGAL) -> partial_failed (site_dir may be partially written)
  const runnerCloneFail = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) return defaultSuccessHandler(args);
    return {
      exitCode: 1,
      signal: null,
      stdout: JSON.stringify({
        status: "error",
        ok: false,
        mode: "apply",
        slug: "usaha-contoh-nusantara",
        url: "https://usaha-contoh-nusantara.invly.id",
        plan_hash: FAKE_PLAN_HASH,
        reverb_port: 6001,
        steps: buildRealSteps((id) => (id === "clone" ? "GAGAL" : "belum dijalankan")),
        notes: [],
        error_step: "clone",
        error: "git clone failed mid-transfer",
        log: "/Users/a/vps-restore/_logs/usaha-contoh-nusantara.log",
        summary: "INVLY provisioning: Usaha Contoh Nusantara  [APPLY]  -> GAGAL di langkah clone",
      }),
      stderr: "",
    };
  });
  const hCloneFail = await makeHarness({ runner: runnerCloneFail });
  try {
    const resClone = await hCloneFail.dispatcher.dispatch(hCloneFail.seedValidLead());
    assert.equal(resClone.status, "partial_failed");
    assert.equal(resClone.ambiguous, false);
    assert.equal(resClone.error_step, "clone");
    assert.equal(resClone.cleanup_manifest.site_path, "/Users/a/vps-restore/www/site/usaha-contoh-nusantara");
    assert.equal(resClone.cleanup_manifest.db_name, null);
    assert.deepEqual(resClone.resources_created, ["site_dir:/Users/a/vps-restore/www/site/usaha-contoh-nusantara"]);
    assert.equal(resClone.demo_url, null);
    assert.equal(resClone.credential_secret_ref, null);
  } finally {
    await hCloneFail.cleanup();
  }

  // Case C: real partial_failed after clone..services succeeded and cloudflare failed (NO synthetic cleanup_manifest in stdout)
  const runnerPartial = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) return defaultSuccessHandler(args);
    const doneSteps = new Set([
      "clone",
      "env",
      "composer",
      "npm",
      "storage",
      "db",
      "migrate",
      "seed",
      "bootstrap",
      "cache",
      "nginx",
      "services",
    ]);
    return {
      exitCode: 1,
      signal: null,
      stdout: JSON.stringify({
        status: "error",
        ok: false,
        mode: "apply",
        slug: "usaha-contoh-nusantara",
        url: "https://usaha-contoh-nusantara.invly.id",
        plan_hash: FAKE_PLAN_HASH,
        reverb_port: 6001,
        steps: buildRealSteps((id) =>
          doneSteps.has(id) ? "selesai" : id === "cloudflare" ? "GAGAL" : "belum dijalankan",
        ),
        notes: [],
        error_step: "cloudflare",
        error: "DNS creation failed (CF_API_TOKEN=secret_token_should_be_redacted)",
        log: "/Users/a/vps-restore/_logs/usaha-contoh-nusantara.log",
        summary: "INVLY provisioning: Usaha Contoh Nusantara  [APPLY]  -> GAGAL di langkah cloudflare",
      }),
      stderr: "",
    };
  });
  const hPartial = await makeHarness({ runner: runnerPartial });
  try {
    const resPartial = await hPartial.dispatcher.dispatch(hPartial.seedValidLead());
    assert.equal(resPartial.status, "partial_failed");
    assert.equal(resPartial.ambiguous, false);
    assert.equal(resPartial.error_step, "cloudflare");
    assert.equal(resPartial.cleanup_manifest.db_name, "usaha_contoh_nusantara");
    assert.equal(resPartial.cleanup_manifest.db_user, "usaha_contoh_nusantara");
    assert.equal(resPartial.cleanup_manifest.site_path, "/Users/a/vps-restore/www/site/usaha-contoh-nusantara");
    assert.equal(resPartial.cleanup_manifest.nginx_server_block_id, "usaha-contoh-nusantara.invly.id");
    assert.deepEqual(resPartial.cleanup_manifest.pm2_processes, [], "pm2 never ran so pm2_processes must be empty");
    assert.ok(resPartial.resources_created.includes("mysql_db:usaha_contoh_nusantara"));
    assert.ok(resPartial.resources_created.includes("nginx:usaha-contoh-nusantara.invly.id"));
    assert.ok(resPartial.resources_created.includes("services_json"));
    assert.ok(resPartial.resources_created.includes("cf_dns:usaha-contoh-nusantara.invly.id"));
    assert.ok(resPartial.resources_created.includes("cf_tunnel_ingress"));
    assert.equal(resPartial.demo_url, null);
    assert.equal(resPartial.credential_secret_ref, null);
    assert.equal(resPartial.error_message?.includes("secret_token_should_be_redacted"), false, "Must redact token");
    assert.equal(runnerPartial.calls.filter((c) => c.mode === "apply").length, 1, "No auto-retry");
  } finally {
    await hPartial.cleanup();
  }
});

test("T16: mid-run lock lease expiry normalizes to partial_failed with ambiguous=true and NO auto-retry", async () => {
  let clockRef!: FakeClock;
  const runner = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--apply")) {
      // Simulate worker stall exceeding lock TTL (15 min + 1s)
      clockRef.advanceMs(15 * 60_000 + 1_000);
    }
    return defaultSuccessHandler(args);
  });
  const h = await makeHarness({ runner, lockTtlMs: 15 * 60_000, heartbeatIntervalMs: 0 });
  clockRef = h.clock;
  try {
    const req = h.seedValidLead();
    const res = await h.dispatcher.dispatch(req);
    assert.equal(res.status, "partial_failed");
    assert.equal(res.ambiguous, true);
    assert.equal(res.error_code, "LOCK_LEASE_AMBIGUOUS");
    assert.equal(res.credential_secret_ref, null, "Must never expose credentials on ambiguous run");
    assert.equal(runner.calls.filter((c) => c.mode === "apply").length, 1, "Must NEVER auto-retry ambiguous run");

    // Replaying same idempotency key returns the settled ambiguous result without re-running
    const replay = await h.dispatcher.dispatch(req);
    assert.equal(replay.status, "partial_failed");
    assert.equal(replay.ambiguous, true);
    assert.equal(runner.calls.filter((c) => c.mode === "apply").length, 1);
  } finally {
    await h.cleanup();
  }
});

test("T16: expired orphaned lock requires explicit reconciliation which marks orphaned job partial_failed + ambiguous=true", async () => {
  const h = await makeHarness({ lockTtlMs: 60_000 });
  try {
    // Simulate a crashed worker that left behind an in-progress idempotency record + lock lease
    const crashedPayload = makeValidPayload({ nama_usaha: "Usaha Crash", slug_proposed: "usaha-crash" });
    const crashedHash = computeIntakePayloadHash(crashedPayload);
    await h.stateStore.claimIdempotency({
      idempotencyKey: "prov:lead_crash:v1",
      intakePayloadHash: crashedHash,
      ownerId: "dead-worker-1",
      nowUtc: h.clock.now().toISOString(),
    });
    await h.applyLock.acquire({
      ownerId: "dead-worker-1",
      idempotencyKey: "prov:lead_crash:v1",
      leaseTtlMs: 60_000,
      nowMs: h.clock.nowMs(),
    });

    // Advance clock past lease expiry
    h.clock.advanceMs(60_000);

    const freshReq = h.seedValidLead({
      leadId: "lead_fresh",
      sessionId: "onb_fresh",
      approvalId: "apr_fresh",
      revision: 1,
      payload: makeValidPayload({ nama_usaha: "Usaha Baru", slug_proposed: "usaha-baru" }),
    });

    // Must NOT silently steal expired lock before reconciliation
    await assert.rejects(
      () => h.dispatcher.dispatch(freshReq),
      (err: unknown) =>
        err instanceof ProvisioningLockError && err.code === "GLOBAL_APPLY_LOCK_EXPIRED_RECONCILIATION_REQUIRED",
    );

    // Explicit reconciliation marks crashed job partial_failed + ambiguous=true and frees the lock
    const rec = await h.dispatcher.reconcileExpiredLock();
    assert.equal(rec.reconciled, true);
    assert.equal(rec.orphanedResult?.status, "partial_failed");
    assert.equal(rec.orphanedResult?.ambiguous, true);
    assert.equal(rec.orphanedResult?.idempotency_key, "prov:lead_crash:v1");

    // Now the fresh job can proceed
    const freshRes = await h.dispatcher.dispatch(freshReq);
    assert.equal(freshRes.status, "completed");
  } finally {
    await h.cleanup();
  }
});

test("T16: normalizes real invly_provision.py pending (exitCode=1, no verify object) as pending with demo_url=null, and verify failure / offline PM2 as partial_failed", async () => {
  // Case A: REAL invly_provision.py `pending` output (exitCode=1, ok=false, status="pending", NO `verify` object in stdout)
  const runnerPending = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) return defaultSuccessHandler(args);
    const credFile = getArgValue(args, "--credentials-file");
    if (credFile) {
      await writeFile(
        credFile,
        JSON.stringify([{ role: "owner", email: "owner@usaha-contoh-nusantara.invly.id", password: "SecretPassword!" }]),
        { mode: 0o600 },
      );
    }
    return {
      exitCode: 1,
      signal: null,
      stdout: JSON.stringify({
        status: "pending",
        ok: false,
        mode: "apply",
        slug: "usaha-contoh-nusantara",
        url: "https://usaha-contoh-nusantara.invly.id",
        plan_hash: FAKE_PLAN_HASH,
        reverb_port: 6001,
        steps: buildRealSteps((id) => (id === "verify" ? "GAGAL" : "selesai")),
        notes: [],
        error_step: "verify",
        error: "Readiness publik pending: HTTP publik belum 200.",
        log: "/Users/a/vps-restore/_logs/usaha-contoh-nusantara.log",
        summary: "INVLY provisioning: Usaha Contoh Nusantara  [APPLY]  -> GAGAL di langkah verify",
        credential_file: credFile,
      }),
      stderr: "",
    };
  });
  const hPending = await makeHarness({ runner: runnerPending });
  try {
    const res = await hPending.dispatcher.dispatch(hPending.seedValidLead());
    assert.equal(res.status, "pending", "Real pending stdout with exitCode=1 must NOT be misclassified as partial_failed");
    assert.equal(res.ambiguous, false);
    assert.equal(res.demo_url, null, "Pending status must NOT expose live demo_url or move to demo_siap");
    assert.equal(res.manual_book_url, null);
    assert.equal(res.readiness_checks.http_local, 200);
    assert.equal(res.readiness_checks.http_public, null);
    assert.equal(res.readiness_checks.queue_alive, true);
    assert.equal(res.readiness_checks.reverb_online, true);
    assert.equal(res.readiness_checks.scheduler_online, true);
    assert.equal(res.cleanup_manifest.db_name, "usaha_contoh_nusantara");
    assert.equal(res.cleanup_manifest.pm2_processes.length, 3);
    assert.ok(res.credential_secret_ref?.startsWith("file0600:"));
  } finally {
    await hPending.cleanup();
  }

  // Case B: REAL invly_provision.py verify failure (reverb/scheduler offline -> status="error", exitCode=1, error_step="verify")
  const runnerVerifyErr = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) return defaultSuccessHandler(args);
    return {
      exitCode: 1,
      signal: null,
      stdout: JSON.stringify({
        status: "error",
        ok: false,
        mode: "apply",
        slug: "usaha-contoh-nusantara",
        url: "https://usaha-contoh-nusantara.invly.id",
        plan_hash: FAKE_PLAN_HASH,
        reverb_port: 6001,
        steps: buildRealSteps((id) => (id === "verify" ? "GAGAL" : "selesai")),
        notes: [],
        error_step: "verify",
        error: "Verifikasi gagal: {'local_http': 200, 'queue_online': True, 'reverb_online': False, 'scheduler_online': True, 'public_http': 200}",
        log: "/Users/a/vps-restore/_logs/usaha-contoh-nusantara.log",
        summary: "INVLY provisioning: Usaha Contoh Nusantara  [APPLY]  -> GAGAL di langkah verify",
      }),
      stderr: "",
    };
  });
  const hVerifyErr = await makeHarness({ runner: runnerVerifyErr });
  try {
    const res = await hVerifyErr.dispatcher.dispatch(hVerifyErr.seedValidLead());
    assert.equal(res.status, "partial_failed");
    assert.equal(res.ambiguous, false);
    assert.equal(res.error_step, "verify");
    assert.equal(res.demo_url, null);
    assert.equal(res.credential_secret_ref, null);
    assert.equal(res.cleanup_manifest.pm2_processes.length, 3);
  } finally {
    await hVerifyErr.cleanup();
  }

  // Case C: Explicit verify object (optional compatibility) with reverb_online/scheduler_online=false -> NEVER completed or pending
  for (const offlineField of ["reverb_online", "scheduler_online"] as const) {
    const runnerOffline = new FakeProvisioningRunner(async (_exec, args) => {
      if (args.includes("--dry-run")) return defaultSuccessHandler(args);
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          status: "ok",
          ok: true,
          mode: "apply",
          slug: "usaha-contoh-nusantara",
          url: "https://usaha-contoh-nusantara.invly.id",
          plan_hash: FAKE_PLAN_HASH,
          verify: {
            local_http: 200,
            public_http: 200,
            queue_online: true,
            reverb_online: offlineField !== "reverb_online",
            scheduler_online: offlineField !== "scheduler_online",
          },
          steps: buildRealSteps(() => "selesai"),
        }),
        stderr: "",
      };
    });
    const hOff = await makeHarness({ runner: runnerOffline });
    try {
      const res = await hOff.dispatcher.dispatch(hOff.seedValidLead());
      assert.equal(res.status, "partial_failed", `Expected partial_failed when ${offlineField}=false`);
      assert.equal(res.readiness_checks[offlineField], false);
      assert.equal(res.cleanup_manifest.pm2_processes.length, 3);
    } finally {
      await hOff.cleanup();
    }
  }

  // Case D: `--skip-edge` ok response defers edge checks (readiness_checks remains empty, no edge resources in cleanup_manifest)
  const hSkip = await makeHarness();
  try {
    const req = hSkip.seedValidLead();
    const res = await hSkip.dispatcher.dispatch({ ...req, skip_edge: true });
    assert.equal(res.status, "completed");
    assert.deepEqual(res.readiness_checks, {
      http_local: null,
      http_public: null,
      queue_alive: false,
      reverb_online: false,
      scheduler_online: false,
    });
    assert.equal(res.cleanup_manifest.site_path, "/Users/a/vps-restore/www/site/usaha-contoh-nusantara");
    assert.equal(res.cleanup_manifest.db_name, "usaha_contoh_nusantara");
    assert.equal(res.cleanup_manifest.nginx_server_block_id, null);
    assert.deepEqual(res.cleanup_manifest.pm2_processes, []);
  } finally {
    await hSkip.cleanup();
  }
});

test("T16: revision idempotency prov:{lead_id}:v{revision} returns cached result for same payload and rejects 409 on payload conflict", async () => {
  const h = await makeHarness();
  try {
    const req = h.seedValidLead({ leadId: "lead_idem", revision: 3 });
    const first = await h.dispatcher.dispatch(req);
    assert.equal(first.status, "completed");
    assert.equal(h.runner.calls.length, 2);

    // Same key + same payload -> returns cached result, 0 new runner calls
    const replay = await h.dispatcher.dispatch(req);
    assert.deepEqual(replay, first);
    assert.equal(h.runner.calls.length, 2);

    // Same key + different payload -> rejects 409 Conflict
    const conflictingPayload = makeValidPayload({ alamat: "Jl. Berbeda Sekali No. 99, Jakarta" });
    const conflictingHash = computeIntakePayloadHash(conflictingPayload);
    await assert.rejects(
      () =>
        h.dispatcher.dispatch({
          ...req,
          payload: conflictingPayload,
          intake_payload_hash: conflictingHash,
        }),
      (err: unknown) => err instanceof ProvisioningConflictError && err.statusCode === 409,
    );
    assert.equal(h.runner.calls.length, 2);
  } finally {
    await h.cleanup();
  }
});

// ============================================================================
// T17: Approval Race, Session State Gates, & Exact-Expiry Fail-Closed (now == expires_at_utc)
// ============================================================================

test("T17: fail-closed exact expiry check (now == expires_at_utc rejected, now == expires_at_utc - 1ms allowed)", async () => {
  const h = await makeHarness({ nowIso: "2026-12-08T08:00:00.000Z" });
  try {
    // Exact equality: now === expires_at_utc -> MUST BE REJECTED (fail-closed)
    const exactReq = h.seedValidLead({
      leadId: "lead_exp_exact",
      sessionId: "onb_exp_exact",
      approvalId: "apr_exp_exact",
      approvedAtUtc: "2026-12-07T08:00:00.000Z",
      expiresAtUtc: "2026-12-08T08:00:00.000Z",
    });
    await assert.rejects(
      () => h.dispatcher.dispatch(exactReq),
      (err: unknown) => err instanceof ProvisioningGateError && err.code === "APPROVAL_EXPIRED",
    );
    assert.equal(h.runner.calls.length, 0);

    // 1ms past expiry -> REJECTED
    h.clock.setIso("2026-12-08T08:00:00.001Z");
    await assert.rejects(
      () => h.dispatcher.dispatch(exactReq),
      (err: unknown) => err instanceof ProvisioningGateError && err.code === "APPROVAL_EXPIRED",
    );
    assert.equal(h.runner.calls.length, 0);

    // 1ms before expiry -> ALLOWED
    h.clock.setIso("2026-12-08T07:59:59.999Z");
    const okRes = await h.dispatcher.dispatch(exactReq);
    assert.equal(okRes.status, "completed");
    assert.equal(h.runner.calls.length, 2);
  } finally {
    await h.cleanup();
  }
});

test("T17: blocks opted_out, handoff_pending, bot_silenced, stale revision, and missing/revoked approval", async () => {
  const h = await makeHarness();
  try {
    const optedOutReq = h.seedValidLead({
      leadId: "lead_optout",
      sessionId: "onb_optout",
      approvalId: "apr_optout",
      sessionOverrides: { opted_out: true, stage: "opted_out" },
    });
    await assert.rejects(
      () => h.dispatcher.dispatch(optedOutReq),
      (err: unknown) => err instanceof ProvisioningGateError && err.code === "SESSION_OPTED_OUT",
    );

    const handoffReq = h.seedValidLead({
      leadId: "lead_handoff",
      sessionId: "onb_handoff",
      approvalId: "apr_handoff",
      sessionOverrides: { handoff_pending: true, bot_silenced: true, stage: "handoff_pending" },
    });
    await assert.rejects(
      () => h.dispatcher.dispatch(handoffReq),
      (err: unknown) => err instanceof ProvisioningGateError && err.code === "SESSION_HANDOFF_PENDING",
    );

    const staleRevReq = h.seedValidLead({
      leadId: "lead_stale",
      sessionId: "onb_stale",
      approvalId: "apr_stale",
      revision: 2,
      sessionOverrides: { revision: 3 },
    });
    await assert.rejects(
      () => h.dispatcher.dispatch(staleRevReq),
      (err: unknown) => err instanceof ProvisioningGateError && err.code === "STALE_APPROVAL_REVISION",
    );

    const revokedReq = h.seedValidLead({
      leadId: "lead_revoked",
      sessionId: "onb_revoked",
      approvalId: "apr_revoked",
      approvalOverrides: { revoked_at_utc: "2026-12-07T08:30:00.000Z" },
    });
    await assert.rejects(
      () => h.dispatcher.dispatch(revokedReq),
      (err: unknown) => err instanceof ProvisioningGateError && err.code === "APPROVAL_REVOKED",
    );

    const noApprovalReq = h.seedValidLead({ leadId: "lead_noapr", sessionId: "onb_noapr", approvalId: "apr_noapr" });
    await assert.rejects(
      () => h.dispatcher.dispatch({ ...noApprovalReq, approval: { ...noApprovalReq.approval, approval_id: "" } }),
      (err: unknown) => err instanceof ProvisioningGateError && err.code === "APPROVAL_REQUIRED",
    );

    assert.equal(h.runner.calls.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("T17: aborts before --apply if opted_out, handoff_pending, revision drift, or exact expiry happens during dry-run", async () => {
  const scenarios = [
    { name: "opted_out during dry-run", expectedCode: "SESSION_OPTED_OUT" },
    { name: "handoff_pending during dry-run", expectedCode: "SESSION_HANDOFF_PENDING" },
    { name: "stage regressed to menunggu_data during dry-run", expectedCode: "SESSION_STAGE_NOT_READY" },
    { name: "revision changed during dry-run", expectedCode: "STALE_APPROVAL_REVISION" },
    { name: "exact expiry reached during dry-run", expectedCode: "APPROVAL_EXPIRED" },
  ] as const;

  for (const sc of scenarios) {
    let mutateDuringDryRun!: () => void;
    const runner = new FakeProvisioningRunner(async (_exec, args) => {
      if (args.includes("--dry-run")) {
        mutateDuringDryRun();
      }
      return defaultSuccessHandler(args);
    });
    const h = await makeHarness({ runner, nowIso: "2026-12-08T07:59:59.000Z" });
    try {
      const req = h.seedValidLead({
        approvedAtUtc: "2026-12-07T08:00:00.000Z",
        expiresAtUtc: "2026-12-08T08:00:00.000Z",
      });
      mutateDuringDryRun = () => {
        if (sc.name === "opted_out during dry-run") {
          h.stateStore.setSession({
            session_id: req.onboarding_session_id,
            lead_id: req.lead_id,
            stage: "opted_out",
            revision: req.revision,
            intake_payload_hash: req.intake_payload_hash,
            bot_silenced: true,
            opted_out: true,
            handoff_pending: false,
          });
        } else if (sc.name === "handoff_pending during dry-run") {
          h.stateStore.setSession({
            session_id: req.onboarding_session_id,
            lead_id: req.lead_id,
            stage: "handoff_pending",
            revision: req.revision,
            intake_payload_hash: req.intake_payload_hash,
            bot_silenced: true,
            opted_out: false,
            handoff_pending: true,
          });
        } else if (sc.name === "stage regressed to menunggu_data during dry-run") {
          h.stateStore.setSession({
            session_id: req.onboarding_session_id,
            lead_id: req.lead_id,
            stage: "menunggu_data",
            revision: req.revision,
            intake_payload_hash: req.intake_payload_hash,
            bot_silenced: false,
            opted_out: false,
            handoff_pending: false,
          });
        } else if (sc.name === "revision changed during dry-run") {
          h.stateStore.setSession({
            session_id: req.onboarding_session_id,
            lead_id: req.lead_id,
            stage: "siap_disetujui",
            revision: req.revision + 1,
            intake_payload_hash: req.intake_payload_hash,
            bot_silenced: false,
            opted_out: false,
            handoff_pending: false,
          });
        } else {
          // Exact expiry boundary reached during dry-run: now === expires_at_utc
          h.clock.setIso("2026-12-08T08:00:00.000Z");
        }
      };

      await assert.rejects(
        () => h.dispatcher.dispatch(req),
        (err: unknown) => err instanceof ProvisioningGateError && err.code === sc.expectedCode,
        `Scenario "${sc.name}" must fail with ${sc.expectedCode}`,
      );
      assert.equal(runner.calls.filter((c) => c.mode === "dry-run").length, 1);
      assert.equal(runner.calls.filter((c) => c.mode === "apply").length, 0, `--apply must NOT run for "${sc.name}"`);
      assert.equal(await h.applyLock.inspect(), null, "Lock must be released on pre-apply gate abort");
    } finally {
      await h.cleanup();
    }
  }
});

test("T17: two concurrent operator approvals racing on the same lead revision yield exactly one execution", async () => {
  let releaseDryRun!: () => void;
  const dryRunGate = new Promise<void>((resolve) => {
    releaseDryRun = resolve;
  });
  const runner = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) {
      await dryRunGate;
    }
    return defaultSuccessHandler(args);
  });
  const h = await makeHarness({ runner });
  try {
    const req = h.seedValidLead({ leadId: "lead_race", sessionId: "onb_race", approvalId: "apr_race", revision: 1 });
    const p1 = h.dispatcher.dispatch(req);
    const p2 = h.dispatcher.dispatch(req);
    releaseDryRun();

    const settled = await Promise.allSettled([p1, p2]);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");

    assert.equal(fulfilled.length, 1, "Exactly one concurrent claim must succeed");
    assert.equal(rejected.length, 1, "Second concurrent claim must be rejected");
    assert.ok(
      rejected[0].status === "rejected" &&
        (rejected[0].reason instanceof ProvisioningConflictError ||
          rejected[0].reason instanceof ProvisioningGateError),
    );
    assert.equal(runner.calls.filter((c) => c.mode === "apply").length, 1, "Apply must execute exactly once");
  } finally {
    await h.cleanup();
  }
});

test("T16: apply timeout / malformed JSON / crash normalizes to partial_failed with ambiguous=true and NO auto-retry", async () => {
  const cases: Array<{ label: string; result: RunnerExecResult; expectedCode: string }> = [
    {
      label: "apply timeout",
      result: { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "process killed", timedOut: true },
      expectedCode: "APPLY_TIMEOUT_AMBIGUOUS",
    },
    {
      label: "apply non-JSON crash output",
      result: { exitCode: 1, signal: null, stdout: "Traceback (most recent call last): DB_PASSWORD=secret", stderr: "" },
      expectedCode: "APPLY_OUTPUT_AMBIGUOUS",
    },
  ];

  for (const tc of cases) {
    const runner = new FakeProvisioningRunner(async (_exec, args) => {
      if (args.includes("--dry-run")) return defaultSuccessHandler(args);
      return tc.result;
    });
    const h = await makeHarness({ runner });
    try {
      const res = await h.dispatcher.dispatch(h.seedValidLead());
      assert.equal(res.status, "partial_failed", tc.label);
      assert.equal(res.ambiguous, true, tc.label);
      assert.equal(res.error_code, tc.expectedCode, tc.label);
      assert.equal(res.credential_secret_ref, null, tc.label);
      assert.equal(runner.calls.filter((c) => c.mode === "apply").length, 1, "No auto-retry");
    } finally {
      await h.cleanup();
    }
  }
});

test("T16: lock heartbeat extends lease during long apply and marks ambiguous=true if heartbeat fails mid-run", async () => {
  // Case A: heartbeat succeeds and keeps lease alive past initial TTL
  let clockA!: FakeClock;
  const runnerA = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--apply")) {
      clockA.advanceMs(25);
      await new Promise((r) => setTimeout(r, 35));
      clockA.advanceMs(25);
      await new Promise((r) => setTimeout(r, 35));
    }
    return defaultSuccessHandler(args);
  });
  const hA = await makeHarness({ runner: runnerA, lockTtlMs: 40, heartbeatIntervalMs: 15 });
  clockA = hA.clock;
  try {
    const res = await hA.dispatcher.dispatch(hA.seedValidLead());
    assert.equal(res.status, "completed");
    assert.equal(res.ambiguous, false);
  } finally {
    await hA.cleanup();
  }

  // Case B: heartbeat returns null (lease lost externally mid-run) -> partial_failed + ambiguous=true
  let applyStarted = false;
  let heartbeatFailedDuringApply!: () => void;
  const waitForHeartbeatFail = new Promise<void>((resolve) => {
    heartbeatFailedDuringApply = resolve;
  });
  const runnerB = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--apply")) {
      applyStarted = true;
      await waitForHeartbeatFail;
      // Allow the heartbeat promise callback to mark lockLost=true before apply finishes.
      await new Promise((r) => setTimeout(r, 15));
    }
    return defaultSuccessHandler(args);
  });
  const hB = await makeHarness({ runner: runnerB, lockTtlMs: 1000, heartbeatIntervalMs: 10 });
  const origHeartbeat = hB.applyLock.heartbeat.bind(hB.applyLock);
  hB.applyLock.heartbeat = async (params) => {
    if (!applyStarted) {
      return origHeartbeat(params);
    }
    heartbeatFailedDuringApply();
    return null;
  };
  try {
    const res = await hB.dispatcher.dispatch(hB.seedValidLead());
    assert.equal(res.status, "partial_failed");
    assert.equal(res.ambiguous, true);
    assert.equal(res.error_code, "LOCK_LEASE_AMBIGUOUS");
    assert.equal(res.credential_secret_ref, null);
  } finally {
    hB.applyLock.heartbeat = origHeartbeat;
    await hB.cleanup();
  }
});

test("T13/T16: accepts valid 3-branch payload + Indonesian phone normalization and cleans up temp intake JSON", async () => {
  let seenTempIntakePath: string | null = null;
  const runner = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) {
      seenTempIntakePath = args[0];
    }
    return defaultSuccessHandler(args);
  });
  const h = await makeHarness({ runner });
  try {
    const payload = makeValidPayload({
      phone: "+62 812-3456-7890",
      cabang: 3,
      cabang_tambahan: [
        { nama: "Cabang Selatan (Dago)", alamat: "Jl. Ir. H. Juanda No. 12, Bandung" },
        { nama: "Cabang Timur - Buah Batu", alamat: "Jl. Buah Batu No. 88, Bandung" },
      ],
    });
    const req = h.seedValidLead({ payload });
    const res = await h.dispatcher.dispatch(req);
    assert.equal(res.status, "completed");
    assert.ok(seenTempIntakePath, "Temp intake JSON path must have been passed to runner");
    await assert.rejects(() => stat(seenTempIntakePath!), "Temp intake JSON must be cleaned up after dispatch");
  } finally {
    await h.cleanup();
  }
});

test("T17: two distinct operator approvals racing on the same lead revision still allow only one execution", async () => {
  let releaseDryRun!: () => void;
  const dryRunGate = new Promise<void>((resolve) => {
    releaseDryRun = resolve;
  });
  const runner = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) {
      await dryRunGate;
    }
    return defaultSuccessHandler(args);
  });
  const h = await makeHarness({ runner });
  try {
    const reqA = h.seedValidLead({ leadId: "lead_dual_apr", sessionId: "onb_dual_apr", approvalId: "apr_op_a", revision: 1 });
    // Register a second valid approval for the same lead + revision
    h.stateStore.setApproval({
      approval_id: "apr_op_b",
      lead_id: reqA.lead_id,
      onboarding_session_id: reqA.onboarding_session_id,
      revision: reqA.revision,
      intake_payload_hash: reqA.intake_payload_hash,
      approved_by: "founder",
      approved_at_utc: reqA.approval.approved_at_utc,
      expires_at_utc: reqA.approval.expires_at_utc,
      revoked_at_utc: null,
      claimed_by: null,
      claimed_at_utc: null,
    });
    const reqB: ProvisioningDispatchRequest = {
      ...reqA,
      approval: { ...reqA.approval, approval_id: "apr_op_b" },
    };

    const p1 = h.dispatcher.dispatch(reqA);
    const p2 = h.dispatcher.dispatch(reqB);
    releaseDryRun();

    const settled = await Promise.allSettled([p1, p2]);
    assert.equal(settled.filter((s) => s.status === "fulfilled").length, 1);
    assert.equal(settled.filter((s) => s.status === "rejected").length, 1);
    assert.equal(runner.calls.filter((c) => c.mode === "apply").length, 1);
  } finally {
    await h.cleanup();
  }
});

// ============================================================================
// QA Regression Tests: High 1 (real stdout contract), High 2 (fail-closed plan_hash), Medium (Gate 2 stage)
// ============================================================================

test("High 2: dry-run returning ok=true with missing/empty/null/whitespace plan_hash fails closed and NEVER invokes --apply", async () => {
  const badPlanHashCases: Array<{ label: string; planHashValue: unknown; omit?: boolean }> = [
    { label: "missing plan_hash", planHashValue: undefined, omit: true },
    { label: "null plan_hash", planHashValue: null },
    { label: "empty plan_hash", planHashValue: "" },
    { label: "whitespace plan_hash", planHashValue: "   \t\n  " },
  ];

  for (const tc of badPlanHashCases) {
    const dryRunObj: Record<string, unknown> = {
      status: "dry_run",
      ok: true,
      mode: "dry-run",
      slug: "usaha-contoh-nusantara",
      url: "https://usaha-contoh-nusantara.invly.id",
      reverb_port: 6001,
      steps: buildRealSteps(() => "akan dijalankan"),
      notes: [],
      summary: "INVLY provisioning: Usaha Contoh Nusantara  [DRY-RUN]  -> tidak ada yang diubah",
    };
    if (!tc.omit) {
      dryRunObj.plan_hash = tc.planHashValue;
    }

    // Direct normalizer assertion
    const normalizedDryRun = normalizeDryRunOutput({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(dryRunObj),
      stderr: "",
    });
    assert.equal(normalizedDryRun.ok, false, `normalizeDryRunOutput must fail-closed for ${tc.label}`);
    assert.equal(normalizedDryRun.planHash, null, `planHash must be null for ${tc.label}`);
    assert.equal(normalizedDryRun.errorCode, "DRY_RUN_MISSING_PLAN_HASH", `errorCode for ${tc.label}`);

    // End-to-end dispatcher assertion: --apply must NEVER be invoked
    const runner = new FakeProvisioningRunner(async (_exec, args) => {
      if (args.includes("--dry-run")) {
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(dryRunObj),
          stderr: "",
        };
      }
      throw new Error(`--apply MUST NOT be invoked for ${tc.label}`);
    });
    const h = await makeHarness({ runner });
    try {
      const req = h.seedValidLead();
      const res = await h.dispatcher.dispatch(req);
      assert.equal(res.status, "failed", `dispatch must return failed for ${tc.label}`);
      assert.equal(res.ambiguous, false);
      assert.equal(res.error_step, "dry_run");
      assert.equal(res.error_code, "DRY_RUN_MISSING_PLAN_HASH");
      assert.equal(res.plan_hash, null);
      assert.equal(res.demo_url, null);
      assert.equal(res.credential_secret_ref, null);
      assert.deepEqual(res.resources_created, []);
      assert.equal(runner.calls.length, 1, `Only dry-run may run for ${tc.label}`);
      assert.equal(runner.calls[0].mode, "dry-run");
      assert.equal(runner.calls.filter((c) => c.mode === "apply").length, 0, `--apply must NEVER run for ${tc.label}`);
    } finally {
      await h.cleanup();
    }
  }
});

test("High 2: apply stdout with mismatched plan_hash fails closed (never completed)", async () => {
  const runner = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) return defaultSuccessHandler(args);
    return {
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        status: "ok",
        ok: true,
        mode: "apply",
        slug: "usaha-contoh-nusantara",
        url: "https://usaha-contoh-nusantara.invly.id",
        plan_hash: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        reverb_port: 6001,
        steps: buildRealSteps(() => "selesai"),
        notes: [],
        error_step: null,
        error: null,
        log: "/Users/a/vps-restore/_logs/usaha-contoh-nusantara.log",
        summary: "INVLY provisioning: Usaha Contoh Nusantara  [APPLY]  -> selesai",
      }),
      stderr: "",
    };
  });
  const h = await makeHarness({ runner });
  try {
    const res = await h.dispatcher.dispatch(h.seedValidLead());
    assert.equal(res.status, "partial_failed");
    assert.equal(res.ambiguous, true);
    assert.equal(res.error_code, "APPLY_PLAN_HASH_MISMATCH");
    assert.equal(res.demo_url, null);
    assert.equal(res.credential_secret_ref, null);
  } finally {
    await h.cleanup();
  }
});

test("High 1: contradictory apply stdout (status='ok', ok=true, exitCode=0) with a GAGAL step fails closed to partial_failed", async () => {
  const runner = new FakeProvisioningRunner(async (_exec, args) => {
    if (args.includes("--dry-run")) return defaultSuccessHandler(args);
    return {
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        status: "ok",
        ok: true,
        mode: "apply",
        slug: "usaha-contoh-nusantara",
        url: "https://usaha-contoh-nusantara.invly.id",
        plan_hash: FAKE_PLAN_HASH,
        reverb_port: 6001,
        steps: buildRealSteps((id) => (id === "pm2" ? "GAGAL" : id === "verify" ? "belum dijalankan" : "selesai")),
        notes: [],
        error_step: "pm2",
        error: "pm2 save gagal",
        log: "/Users/a/vps-restore/_logs/usaha-contoh-nusantara.log",
        summary: "INVLY provisioning: Usaha Contoh Nusantara  [APPLY]  -> GAGAL di langkah pm2",
      }),
      stderr: "",
    };
  });
  const h = await makeHarness({ runner });
  try {
    const res = await h.dispatcher.dispatch(h.seedValidLead());
    assert.equal(res.status, "partial_failed");
    assert.equal(res.demo_url, null);
    assert.equal(res.credential_secret_ref, null);
    assert.equal(res.cleanup_manifest.pm2_processes.length, 3);
  } finally {
    await h.cleanup();
  }
});

test("Medium: Gate 2 requires session.stage === 'siap_disetujui' and rejects all other non-ready stages before dry-run or apply", async () => {
  const disallowedStages: OnboardingStage[] = [
    "outreach_active",
    "onboarding_invited",
    "menunggu_data",
    "data_lengkap",
    "provisioning_in_progress",
    "provisioning_pending_public",
    "provisioning_failed",
    "demo_siap",
    "trial_aktif",
    "follow_up_d3",
    "follow_up_d10",
    "trial_grace_period",
  ];

  const h = await makeHarness();
  try {
    for (let i = 0; i < disallowedStages.length; i += 1) {
      const stage = disallowedStages[i];
      const req = h.seedValidLead({
        leadId: `lead_stage_${i}`,
        sessionId: `onb_stage_${i}`,
        approvalId: `apr_stage_${i}`,
        sessionOverrides: { stage },
      });
      await assert.rejects(
        () => h.dispatcher.dispatch(req),
        (err: unknown) => err instanceof ProvisioningGateError && err.code === "SESSION_STAGE_NOT_READY",
        `Expected SESSION_STAGE_NOT_READY for stage "${stage}"`,
      );
    }
    assert.equal(h.runner.calls.length, 0, "Runner must NEVER be invoked for non-siap_disetujui stages");
  } finally {
    await h.cleanup();
  }
});
