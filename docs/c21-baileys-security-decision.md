# Technical Decision Memo (C2.1): `@whiskeysockets/baileys` Upgrade (`>= 7.0.2`) vs. Application-Level Security Backport

- **Date:** 2026-12-08
- **Scope:** Approved C2.1 research & recommendation only (**no `package.json` / `pnpm-lock.yaml` upgrade applied yet**)
- **Related Specification:** `spesifikasi-omnichannel-onboarding-invly.md` v1.5.3 (§1.1 #2/#4, §5.2 T-5, §5.4, §6.2, §8.1 T04/T07/T10/T19, §8.4 #3/#4)
- **Target Codebase:** `apps/api/package.json`, `apps/api/src/messaging/baileys.provider.ts`, `apps/api/src/messaging/link-preview.ts`
- **Out of Scope (Protected Stack):** `~/vps-restore/www/site/wa-gateway` (separate PM2 process, untouched)

---

## 1. Executive Recommendation

**Recommendation: Choose Option A (Upgrade `@whiskeysockets/baileys` to a pinned `>= 7.0.2` release in C2.2) *combined with* mandatory application-layer defense-in-depth guards (custom safe `https.Agent` + `maxRedirects: 0` + 2 MB stream cap + `401/403/440/500` session-stop).**

**Why Option A + Application Guards wins over Option B (stay on `6.7.23` + backport only):**
1. **Backporting in application code cannot fix `GHSA-xq6x-f65q-gm4j` (Noise handshake certificate signature validation) or internal stanza-crash bugs (`GHSA-mpch-h3qj-2v56`) without monkey-patching `node_modules`.**
2. **Prospex's Baileys integration surface is remarkably narrow:** only **2 source files** (`apps/api/src/messaging/baileys.provider.ts` and `apps/api/src/messaging/link-preview.ts`) import `@whiskeysockets/baileys` (8 symbols total).
3. **The ESM barrier is already crossed:** the currently installed `@whiskeysockets/baileys@6.7.23` ALREADY ships with `"type": "module"`, and Prospex runs on **Node.js 22+** (`apps/api/Dockerfile`: `node:22-alpine` / `node:22-bookworm-slim`; local runtime: Node `v24.22.1`), which supports `require(esm)` for CommonJS NestJS builds.
4. **Why application-layer guards are STILL mandatory even after upgrading to `>= 7.0.2`:** Baileys `7.0.2` restricts media redirects to `*.whatsapp.net` (up to 5 hops), but **does not** enforce our strict T-5 / T19 requirements (`maxRedirects: 0` default fail-closed, DNS-level IPv4/IPv6/IPv4-mapped-IPv6 pinning against DNS rebinding via `isBlockedAddress` / `safeLookup`, and a hard `2,097,152`-byte stream abort), nor does it implement our `401/403/440/500` session-stop state machine (`baileys.provider.ts:238-266`).

> **Fallback Gate:** If a spike at the start of C2.2 uncovers an unresolvable native/CJS-interop issue with `7.x` in `node:22-alpine` / `node:22-bookworm-slim` (e.g., Rust `baileys-core` binary or top-level await breaking NestJS CJS), execute **Option B+ (temporary C2.2 mitigation on `6.7.23`)** via a custom media downloader that bypasses Baileys' `getHttpStream()` entirely (using Prospex's `undici` safe fetcher + `getMediaKeys` / `aes-256-cbc` decryptor) plus `pnpm patch` for `noise-handler.js`, and log a tracked security exception for Founder sign-off before pilot.

---

## 2. Current State Verified in Code (`@whiskeysockets/baileys@6.7.23`)

### 2.1 Prospex Usage Surface (Verified)
Only two files in the monorepo import `@whiskeysockets/baileys`:

| File | Imported Symbols | Notes |
|---|---|---|
| `apps/api/src/messaging/baileys.provider.ts:6` | `makeWASocket`, `Browsers`, `DisconnectReason`, `fetchLatestBaileysVersion`, `useMultiFileAuthState`, `type AnyMessageContent`, `type WASocket` | Does NOT yet call `downloadMediaMessage` (drops captionless media at line `217`), does NOT subscribe to `messages.update`, does NOT pass `getMessage`. |
| `apps/api/src/messaging/link-preview.ts:2` | `extractImageThumb` | Already bypasses Baileys' `getUrlInfo` and fetches HTML/images through `apps/api/src/marketing/url-fetch.ts` (`isBlockedAddress`, `validatePublicUrl`, `safeLookup`). |

### 2.2 Concrete Security & Reliability Defects Verified in Installed `6.7.23`

Direct inspection of `apps/api/node_modules/@whiskeysockets/baileys` and `apps/api/src/messaging/baileys.provider.ts` confirms five concrete gaps:

1. **Media Download Host-Confusion & Redirect SSRF (`lib/Utils/messages-media.js:387-395, 426-431`):**
   - `getUrlFromDirectPath(directPath)` computes `` `https://mmg.whatsapp.net${directPath}` `` without verifying `directPath.startsWith("/")`. A crafted `directPath` beginning with `@attacker.tld/...` or `.attacker.tld/...` changes the resolved authority/host.
   - `downloadEncryptedContent()` calls `axios.get(downloadUrl, { ...(options || {}), headers, maxBodyLength: Infinity, maxContentLength: Infinity })`:
     - Uses `axios` default **`maxRedirects: 5`** with no cross-origin/IP validation on redirect hops.
     - **Unconditionally overwrites `maxBodyLength` and `maxContentLength` to `Infinity`**, ignoring caller-supplied byte limits unless enforced externally on the response stream.
2. **Process-Crashing Unhandled Stream Error (`lib/Utils/messages-media.js:482` — `GHSA-mpch-h3qj-2v56`, High):**
   - `return fetched.pipe(output, { end: true })` does not attach an `'error'` listener to `fetched`. A mid-body network drop or malformed stanza can emit an unhandled `'error'` event and crash the entire Node.js API process.
3. **Noise Handshake Certificate Verification Bypass (`lib/Utils/noise-handler.js:83-87` — `GHSA-xq6x-f65q-gm4j`, High):**
   - `processHandshake()` checks only `issuerSerial !== WA_CERT_DETAILS.SERIAL` without cryptographically verifying the WhatsApp certificate chain signature, allowing an active MITM to forge Noise server certificates.
4. **Retry-Receipt Message Spoofing (`GHSA-mchp-4q3r-rw7m`, High):**
   - In `6.x` / `7.0.0–7.0.1`, caching incoming messages in the retry store allowed a malicious sender to abuse retry receipts to make the client re-send received messages as its own. Prospex currently mitigates this incidentally by not providing `getMessage` to `makeWASocket` (`baileys.provider.ts:172-182`), but any future addition of `getMessage` for outbound retry/reconciliation (`T09`/`T18`) would expose this bug on `6.7.23`.
5. **Session-Stop Missing for `403`, `440`, `500` (`apps/api/src/messaging/baileys.provider.ts:238-266`):**
   - `onConnection()` only halts reconnects and sets `paused: true` on `DisconnectReason.loggedOut` (`401`). `forbidden` (`403`), `connectionReplaced` (`440`), and `badSession` (`500`) fall through into the `MAX_RECONNECTS = 8` exponential-backoff reconnect loop, causing session-fighting and elevated ban risk (`T04`/`T10`).

---

## 3. Option Comparison: Upgrade to `>= 7.0.2` vs. Backport on `6.7.23`

| Dimension | Option A: Upgrade `@whiskeysockets/baileys` to `>= 7.0.2` (+ App Guards) | Option B: Stay on `6.7.23` + Application Backport Only |
|---|---|---|
| **Media-host & redirect SSRF (`T19`)** | Upstream blocks non-HTTPS & non-`*.whatsapp.net` redirects (max 5 hops) + strips auth headers; **plus** our custom `https.Agent` (`isBlockedAddress` + `safeLookup` + `maxRedirects: 0` + 2 MB stream cap) enforces strict zero-redirect & DNS-rebinding defense. | Must bypass Baileys' `downloadContentFromMessage` / `getHttpStream` or inject strict URL/directPath validator + custom `https.Agent` (`maxRedirects: 0`) + stream byte limiter + `fetched.on('error')` handling. |
| **Noise cert validation (`GHSA-xq6x-f65q-gm4j`)** | **Fixed natively in `>= 7.0.2`.** | **NOT fixable in app code** without maintaining a custom `pnpm patch` on `noise-handler.js`. |
| **Mid-stream crash & malformed stanza DoS (`GHSA-mpch-h3qj-2v56`)** | **Fixed natively in `>= 7.0.2`.** | Media stream crash avoidable only if bypassing `downloadEncryptedContent`; **malformed stanza crashes remain unpatched** without `pnpm patch`. |
| **Retry receipt spoofing (`GHSA-mchp-4q3r-rw7m`)** | **Fixed natively in `>= 7.0.2`.** | Only avoided while `getMessage` is omitted; blocks safe future use of `getMessage` for `T09`/`T18`. |
| **Session-stop `401/403/440/500` (`T04`/`T10`)** | Implemented in `baileys.provider.ts` (same work either way). | Implemented in `baileys.provider.ts` (same work either way). |
| **Breaking changes & migration surface** | **Moderate (localized to 2 files + auth migration check):** see §4 below. | **Low immediate code churn**, but high ongoing security/maintenance debt on an EOL `6.x` branch. |
| **Docker / Native build risk** | Medium — verify `node:22-alpine` builder + `node:22-bookworm-slim` runner compatibility (especially if a `7.x` release pulls native/Rust bindings or changes transitive deps). | Low — current `6.7.23` already builds and runs in existing Dockerfiles. |
| **Estimated Effort (C2.2)** | **1.5–2.5 person-days** (upgrade + `baileys.provider.ts` LID/auth adaptation + safe media agent + session-stop + `T04`/`T07`/`T10`/`T19` tests + Docker build test). | **1.0–1.5 person-days** (custom safe media downloader bypassing `getHttpStream` + session-stop + `pnpm patch` for Noise/stanza + tests), **plus recurring patch maintenance**. |
| **Residual Security Risk** | **Low** (all 3 High GHSAs patched upstream + strict app-level SSRF/2 MB/session-stop guards). | **Medium–High** (unpatched `6.x` protocol/stanza/Noise surface; fragile patches; diverges from upstream WhatsApp protocol updates). |

---

## 4. Breaking Changes Inventory (`6.7.23` → `>= 7.0.2`) & Impact on Prospex

| Breaking Change in Baileys `7.x` | Impact on Prospex | Concrete Migration Action |
|---|---|---|
| **1. Native ESM (`"type": "module"`) + Node `>= 20`** | **Low.** `6.7.23` already declares `"type": "module"`, and Prospex runs Node 22 (`Dockerfile`) / Node 24 (local). However, NestJS compiles to CommonJS (`tsconfig.json: "module": "commonjs"`). If `7.x` introduces top-level `await`, synchronous `require()` would throw `ERR_REQUIRE_ASYNC_MODULE`. | Verify `pnpm --filter @prospex/api build && node dist/main` (smoke import check) in C2.2; if top-level await exists, load Baileys lazily via dynamic `import("@whiskeysockets/baileys")` inside `BaileysProvider` / `link-preview.ts` (isolated to 2 files). |
| **2. LID-first addressing (`@lid` vs `@s.whatsapp.net`) & auth state keys** | **Medium.** `7.x` enforces LID support and adds auth-state key categories (`lid-mapping`, `device-list`, `tctoken`). `isJidUser` is replaced by `isPnUser`; `onWhatsApp()` behavior around LIDs changed (`getLIDForPN`). | Prospex does NOT import `isJidUser` (`phoneFromKey()` already parses `@s.whatsapp.net` and `@lid` + `senderPn` in `apps/api/src/messaging/phone.ts:35-39`). Verify `useMultiFileAuthState()` handles the new key categories cleanly and test existing `ws_outreach` auth-dir migration vs fresh QR pairing for `ws_onboarding`. |
| **3. `printQRInTerminal` option removed** | **Trivial.** `baileys.provider.ts:176` sets `printQRInTerminal: false`. | Remove the deprecated `printQRInTerminal` property from `makeWASocket({...})`. |
| **4. Media decryption MAC validation on streams** | **Low–Medium.** `7.x` validates media MAC and throws on mismatch/truncation (`Media MAC mismatch` / `Media file is truncated`). | Always buffer via bounded stream reader (`<= 2,097,152` bytes) with full `try/catch` and MAC verification before passing bytes to the isolated image decoder (C2.3). |
| **5. `extractImageThumb` in `link-preview.ts`** | **Low.** `apps/api/src/messaging/link-preview.ts:2,118` imports `extractImageThumb(img.bytes, 192)`. | Verify signature/export compatibility in `7.0.2` (or replace with Prospex's own bounded `sharp` thumbnailer in C2.3 so `link-preview.ts` has zero Baileys dependency). |
| **6. `onWhatsApp()` return shape & `messages.update` ACK types** | **Low.** Used in `baileys.provider.ts:138` (`resolve()`). | Add unit/contract tests against `7.0.2` types for `onWhatsApp`, `messages.update` (`SERVER_ACK`, `DELIVERY_ACK`, `READ`), and `DisconnectReason` codes (`401`, `403`, `408`, `428`, `440`, `500`). |

---

## 5. Mandatory Application-Layer Guards (Required Regardless of Baileys Version)

Even on `@whiskeysockets/baileys >= 7.0.2`, C2.2 **must** implement the following guards in `apps/api/src/messaging/`:

1. **Strict Anti-SSRF Safe Media Fetcher (`T19`):**
   - Validate media `url` and `directPath` BEFORE calling Baileys:
     - Require `https:` protocol, no userinfo/credentials, standard port `443`, and strict hostname allowlist (`mmg.whatsapp.net` or `*.whatsapp.net` with exact suffix check).
     - Require `directPath` to start with `/` and contain no `@`, whitespace, control chars, or `..`.
   - Pass a dedicated `https.Agent` reusing `isBlockedAddress()` + `safeLookup()` from `apps/api/src/marketing/url-fetch.ts` (blocking IPv4 private/loopback/link-local/CGNAT, IPv6 `::1`/`fc00::/7`/`fe80::/10`, and IPv4-mapped IPv6 `::ffff:0:0/96` at socket-connect time to prevent DNS rebinding).
   - Set `maxRedirects: 0` (fail-closed) by default; if WhatsApp CDN redirects are ever enabled, cap at 2 hops with full host + DNS + IP re-validation on every hop.
   - Enforce a hard **`2,097,152`-byte (2 MB)** abort on the inbound download stream (destroy stream immediately on `bytesRead > 2_097_152`, never relying on `axios`'s `maxContentLength`).
2. **Session-Stop Guard on `401 / 403 / 440 / 500` (`T04` / `T10`):**
   - In `BaileysProvider.onConnection()` (`baileys.provider.ts:237-266`), treat `DisconnectReason.loggedOut` (`401`), `DisconnectReason.forbidden` (`403`), `DisconnectReason.connectionReplaced` (`440`), and `DisconnectReason.badSession` (`500`) uniformly as **session-stop**:
     - `0` auto-reconnects, `s.stopping = true`, `paused = true`, emit `ALERT-06`, require explicit P3 Founder action to resume.
     - Keep `timedOut` (`408`) and `connectionClosed` (`428`) as transient reconnects (max 8 attempts) and `restartRequired` (`515`) as single pairing reconnect.
   - Only delete `WA_AUTH_DIR/<workspaceId>` on `401` (`loggedOut`) or explicit P3 Founder reset — do **not** silently wipe auth files on `440` (`connectionReplaced`) before checking for duplicate processes.
3. **Link Preview Client-Input Isolation (`T-5`):**
   - Disable `buildLinkPreview` / `maybePreview` for any URL originating from client/untrusted text in onboarding flows; permit previews only for allowlisted owned URLs through `url-fetch.ts`.

---

## 6. Action Plan & Rollback (For C2.2 Execution)

1. **In C2.2 (isolated worker branch, NOT C2.1):**
   - Pin `@whiskeysockets/baileys` to an exact audited `>= 7.0.2` version in `apps/api/package.json` (no caret `^`).
   - Run a 2-hour compatibility spike: `pnpm install`, `pnpm --filter @prospex/api build`, `node -e "require('./apps/api/dist/messaging/baileys.provider')"`, and `docker build` verification on `node:22-alpine` + `node:22-bookworm-slim`.
   - Implement the §5 guards (safe media agent, captionless media intake for `ws_onboarding`, `messages.update` ACK listener, `401/403/440/500` session-stop, singleton `WA_AUTH_DIR` fencing).
   - Verify with deterministic mock tests (`T04`, `T07`, `T10`, `T19`) without touching any live WhatsApp session or `wa-gateway`.
2. **Rollback:**
   - Because `ws_onboarding` starts with a fresh dedicated auth directory and `wa-gateway` is completely isolated, rolling back a Baileys upgrade before pilot is a single `git revert` of the C2.2 PR.
   - If the 2-hour C2.2 spike hits a blocking CJS/native incompatibility, immediately pivot to **Option B+** (custom `undici` media downloader + `pnpm patch` for `noise-handler.js` + `401/403/440/500` session-stop) and record the exception for Founder sign-off before C2 exit.
