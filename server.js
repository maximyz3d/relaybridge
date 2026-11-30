// RelayBridge - local PowerShell + multi-AI-CLI bridge
// Runs on 127.0.0.1 only. Spawns real PTYs (node-pty) when available,
// falls back to child_process pipes otherwise.

const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { delegationRateLimitOptions } = require('./lib/delegation-rate-limit');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { queueTerminalInput } = require('./lib/terminal-input');
const { createTerminalQuotaObserver } = require('./lib/terminal-quota');
const { ANSWER_PROMPT, answerHealth } = require('./lib/answer-health');
const { readPerplexityState } = require('./lib/perplexity-diagnostics');
const { validateWorkspaceWriteContract } = require('./lib/workspace-write-contract');
const { RunSupervisor, normalizeProviderBudget } = require('./lib/run-supervisor');
const { createAttemptLifecycle } = require('./lib/attempt-lifecycle');
const { readOllamaStream, readProviderBody, LIMITS: HTTP_PROVIDER_LIMITS } = require('./lib/http-provider-stream');
const { parseHostedTerminal, classifyHttpTerminal } = require('./lib/http-provider-terminal');
const { resolveAttemptTiming, renderCliDeadline, nativeTransportState } = require('./lib/cli-deadline');
const { resolveConcurrencyPolicy } = require('./lib/concurrency-policy');
const { createSubscriptionUsage } = require('./lib/subscription-usage');
const { allocatedCreditStatus, createCreditPreferences, assertNoAllocatedCreditDispatch, CREDIT_SECRET_NAMES } = require('./lib/allocated-credit');
const { createFundingProfiles } = require('./lib/funding-profiles');
const { createQualificationAuthority } = require('./lib/api-agent-qualification');
const { ownerAttestedAdapters, ownerAttestedProviders } = require('./lib/owner-attested-credit');
const { createPrepaidAuthority, summarize: summarizePrepaidAuthorization } = require('./lib/prepaid-authorization');
const { createPromotionalAuthority, summarize: summarizePromotionalAuthorization } = require('./lib/promotional-authorization');
const { createCheckpointStore } = require('./lib/api-agent-checkpoint');
const { createApiAgentDispatcher } = require('./lib/api-agent-dispatch');
const { createCreditLedger } = require('./lib/credit-ledger');
const { createWorkspaceTools } = require('./lib/api-agent-tools');
const { WRITE_BOUNDARY: API_WRITE_BOUNDARY, READ_ONLY_BOUNDARY: API_READ_ONLY_BOUNDARY } = require('./lib/api-agent-patch');
const { assertCanonicalFunding, resolveFundingRoute, assertFundingSubscriptionAdmission, assertNoInternalFields, isApiDecision } = require('./lib/funding-routing');
const { createContinuity, workspacesOverlap } = require('./lib/continuity');
const { createUnifiedRuns } = require('./lib/unified-run');
const { resolveApiModel, apiModelForSeatAlias } = require('./lib/api-agent-wire');
const { createProgressAssessor } = require('./lib/progress-assessor');
const { parseCodexRateLimits, parseClaudeStreamRateLimit, parseClaudeStatuslineUsage, readCodexRateLimits, readClaudeNativeUsage } = require('./lib/native-usage');
const { refreshClaudeUsageViaPty } = require('./lib/claude-usage-probe');
const { parseCodexOutput } = require('./lib/codex-output');
const { validateProviderBudget } = require('./lib/provider-budget');
const { promptTransportLimits, preparePrompt, renderPromptSlot } = require('./lib/prompt-transport');
const { compileOutputProfile, listOutputProfiles, profileError } = require('./lib/output-profiles');
const { listWorkflowLibrary } = require('./lib/workflow-library');
const { parseNativeProviderOutput } = require('./lib/provider-output');
const { resolveProviderControls, validateControlRequest, modelControls } = require('./lib/execution-contract');
const { validationError } = require('./lib/validation-contract');
const { normalizeEffort } = require('./lib/effort-controls');
const { modelConfigStaleness, modelTierForTaskTier } = require('./lib/model-tiers');
const { buildRegistry, parseModelList } = require('./lib/model-registry');
const { extractClaudeAssistantCheckpoint, redactCheckpointSecrets } = require('./lib/partial-checkpoint');
const { guardProviderInput } = require('./lib/provider-input-guard');
const {
  captureWriterWorkspaceSnapshot,
  summarizeWriterWorkspaceDiff,
} = require('./lib/writer-diff-summary');
const { buildTaskPlan, costClassFor } = require('./lib/task-plan');
const { createWorkflowPipeline } = require('./lib/workflow-pipeline');
const { createWorkflowController } = require('./lib/workflow-controller');
const { createOwnedExecutionBackend, physicalOwnerHolder } = require('./lib/owned-execution-backend');
const { qualifyOwnedHost } = require('./lib/owned-host-qualification');
const { registerOwnedWorkflowRoutes } = require('./lib/owned-workflow-routes');
const { hash: ownerIdentityHash } = require('./lib/execution-owner');
const { createIncidentLog, taskFailureDetails } = require('./lib/incident-log');
const { createDeliveryReceiptSink } = require('./lib/delivery-receipts');
const { usageAmplification } = require('./lib/usage-amplification');
const { writerPermissionArgs, createCopilotDenialObserver, FLAGS: COPILOT_WRITER_FLAGS } = require('./lib/copilot-permission-policy');
const { sampleProcessCensus, validateChildProcessPolicy, fanoutWarnings, createCensusCpuTracker } = require('./lib/process-census');
const { cancelActiveRun } = require('./lib/active-run-cancel');
const { createDelegationCoordinator, delegationTaskTier } = require('./lib/delegation');
const { buildFuelGauge } = require('./lib/fuel-gauge');
const { buildQuotaSeatGroups } = require('./lib/quota-seat');
const providerAccounts = require('./lib/provider-accounts');
const { providerUsageCapability, providerUsageCapabilities } = require('./lib/provider-usage-capability');
const platform = require('./lib/platform');
const { resolveWindowsLaunch } = require('./lib/win-shim-launch');
const { createRequestLimiter, createOperationSlots, createReadOperationPool } = require('./lib/operation-admission');
const { readBoundedJson } = require('./lib/bounded-json-read');
const { validateBrowserUrl, browserOpeners } = require('./lib/browser-launch');
const { receiptStoreIdentity } = require('./lib/receipt-store-identity.cjs');
const { loadBuildIdentity } = require('./lib/build-identity.cjs');
const {
  resolveFilesystemPolicy, providerFilesystemEligibility,
  createIsolatedProviderHome, cleanupIsolatedProviderHome,
} = require('./lib/provider-filesystem-policy');
const { WebSocketServer } = require('ws');
const { spawn, spawnSync } = require('child_process');
const TIMEOUT_POLICY = require('./timeout-policy.cjs');
const ROOT = __dirname;
// USERPROFILE is Windows-only. On POSIX the same idea is HOME; without this
// fallback the allowed roots collapse to ROOT and the bridge can only reach
// its own source tree.
const USER_HOME = process.env.USERPROFILE || process.env.HOME || os.homedir() || ROOT;
const BRIDGE_BUILD_IDENTITY = loadBuildIdentity(ROOT);
const BRIDGE_VERSION = BRIDGE_BUILD_IDENTITY.version;
const BRIDGE_BUILD_ID = BRIDGE_BUILD_IDENTITY.buildId;
const LAUNCH_EXPECTED_BUILD_ID = String(process.env.RELAYBRIDGE_EXPECTED_BUILD_ID || '');
if (LAUNCH_EXPECTED_BUILD_ID &&
    (!BRIDGE_BUILD_IDENTITY.ready || BRIDGE_BUILD_ID !== LAUNCH_EXPECTED_BUILD_ID)) {
  throw new Error('RelayBridge source changed after build identity preparation; refusing to start');
}

// Start every repo-local ESM load before constructing the runtime, then await
// the same cached promises before opening the listener. Route handlers reuse
// these promises; they must never discover new executable source after the
// final build-identity check.
const ROUTER_MODULE_PROMISE = import('./mcp/router.mjs');
const MCP_SERVER_MODULE_PROMISE = import('./mcp/server.mjs');

// Cross-provider effort vocabulary.  `max` is deliberately an intent rather
// than a value we blindly pass to every CLI: Codex's highest normal value is
// `xhigh`, while other providers may expose a literal `max` flag.  The adapter
// below resolves the intent through provider-declared controls and records the
// value that was actually sent.

// ---- config ----
const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = '127.0.0.1';
const STATE_FILE = path.join(ROOT, '.state.json');
function envFirst(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== '') return value;
  }
  return '';
}

const CONFIG_FILE = envFirst('RELAYBRIDGE_CONFIG_FILE', 'PS_BRIDGE_CONFIG_FILE') || path.join(ROOT, 'cli-config.json');
const TOKEN_FILE = envFirst('RELAYBRIDGE_TOKEN_FILE', 'PS_BRIDGE_TOKEN_FILE') || path.join(ROOT, '.bridge-token');
const STARTED_AT = new Date().toISOString();
const INSTANCE_ID = crypto.randomUUID();

// ---- capability token file protection ----------------------------------
// POSIX mode bits are a no-op on NTFS. A token file created inside a user
// profile normally inherits whatever the parent tree grants, which on a machine
// with extra local/sandbox accounts can mean a long list of principals holding
// Modify on the bridge's capability token. Harden the DACL for that one file:
// remove inheritance, keep the current user, SYSTEM, and Administrators. This is
// deliberately best-effort â€” a failure is reported loudly and never causes the
// token to be deleted or rotated, because that would lock out live clients.
const TOKEN_ACL_SKIPPED = /^(1|true|yes)$/i.test(envFirst('RELAYBRIDGE_SKIP_TOKEN_ACL', 'PS_BRIDGE_SKIP_TOKEN_ACL'));
const SID_SYSTEM = 'S-1-5-18';
const SID_ADMINISTRATORS = 'S-1-5-32-544';

function runIcacls(args) {
  const result = spawnSync('icacls.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (result.error) return { ok: false, detail: result.error.message, stdout: '' };
  const stdout = String(result.stdout || '');
  if (result.status !== 0) {
    return { ok: false, detail: (String(result.stderr || '') || stdout).trim().split('\n')[0] || `icacls exited ${result.status}`, stdout };
  }
  return { ok: true, detail: '', stdout };
}

// The "(I)" inherited flag is not localized, unlike the principal names, so the
// count of inherited access-control entries is the portable readiness signal.
function readTokenAclState(filePath) {
  const listed = runIcacls([filePath]);
  if (!listed.ok) return { ok: false, detail: listed.detail, inherited: null, entries: null };
  const entries = listed.stdout
    .split(/\r?\n/)
    .filter((line) => /:\(/.test(line))
    .map((line) => line.replace(filePath, '').trim());
  return {
    ok: true,
    detail: '',
    inherited: entries.filter((line) => line.includes('(I)')).length,
    entries: entries.length,
  };
}

function currentUserSid() {
  const result = spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const match = /(S-[0-9]+(?:-[0-9]+)+)/.exec(String(result.stdout || ''));
  return match ? match[1] : null;
}

// POSIX used to assert "mode bits already restrict this file" without ever
// looking at the file. That claim is false on any filesystem that ignores mode
// bits: a checkout (or a RELAYBRIDGE_TOKEN_FILE / RELAYBRIDGE_DATA_DIR) under
// /mnt on WSL is DrvFs/9p mounted with no metadata option, where both the 0600
// in writeFileSync and the follow-up chmodSync succeed silently and leave the
// file 0777 — so the swallowing catch never fires, /api/health reported the
// token as protected, and every other local account could read full bridge
// control. Stat the result instead of describing it, and let the existing
// operator warning fire when the filesystem did not honour the request.
function verifyPosixTokenMode(filePath) {
  let mode;
  try { mode = fs.statSync(filePath).mode & 0o777; }
  catch (err) {
    return { platform: process.platform, applicable: true, hardened: false, detail: `could not stat the token file to verify its mode: ${err.message}` };
  }
  const octal = mode.toString(8).padStart(3, '0');
  const restricted = (mode & 0o077) === 0;
  return {
    platform: process.platform,
    applicable: true,
    hardened: restricted,
    mode: octal,
    detail: restricted
      ? `mode ${octal}: no group or other access`
      : `mode ${octal}: the filesystem did not honour the requested 0600 (a /mnt DrvFs or 9p mount does this) — every local account can read this token`,
  };
}

function hardenTokenFileAcl(filePath) {
  if (process.platform !== 'win32') return verifyPosixTokenMode(filePath);
  if (TOKEN_ACL_SKIPPED) return { platform: 'win32', applicable: true, hardened: null, skipped: true, detail: 'RELAYBRIDGE_SKIP_TOKEN_ACL is set' };
  const before = readTokenAclState(filePath);
  if (!before.ok) return { platform: 'win32', applicable: true, hardened: false, detail: `could not read the token ACL: ${before.detail}` };
  const sid = currentUserSid();
  if (!sid) {
    return { platform: 'win32', applicable: true, hardened: false, inheritedEntries: before.inherited, detail: 'could not resolve the current user SID; left the inherited ACL untouched' };
  }
  const applied = runIcacls([
    filePath,
    '/inheritance:r',
    '/grant:r', `*${sid}:(F)`,
    '/grant:r', `*${SID_SYSTEM}:(F)`,
    '/grant:r', `*${SID_ADMINISTRATORS}:(F)`,
  ]);
  if (!applied.ok) {
    return { platform: 'win32', applicable: true, hardened: false, inheritedEntries: before.inherited, detail: `icacls could not harden the token ACL: ${applied.detail}` };
  }
  const after = readTokenAclState(filePath);
  if (!after.ok) {
    return { platform: 'win32', applicable: true, hardened: false, detail: `applied the ACL but could not verify it: ${after.detail}` };
  }
  return {
    platform: 'win32',
    applicable: true,
    hardened: after.inherited === 0,
    inheritedEntriesBefore: before.inherited,
    inheritedEntriesAfter: after.inherited,
    principals: after.entries,
    alreadyProtected: before.inherited === 0,
    detail: after.inherited === 0
      ? `${before.inherited ? `removed ${before.inherited} inherited entries and ` : ''}granted the current user, SYSTEM, and Administrators`
      : `${after.inherited} inherited entries survived hardening`,
  };
}

let TOKEN_ACL = { applicable: false, hardened: null, detail: 'token supplied through RELAYBRIDGE_TOKEN or PS_BRIDGE_TOKEN; no file to protect' };

function loadOrCreateCapabilityToken() {
  const configured = String(envFirst('RELAYBRIDGE_TOKEN', 'PS_BRIDGE_TOKEN')).trim();
  if (/^[A-Fa-f0-9]{64}$/.test(configured)) return configured;
  let token = null;
  try {
    const saved = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (/^[A-Fa-f0-9]{64}$/.test(saved)) token = saved;
  } catch {}
  if (!token) {
    token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(TOKEN_FILE, token + '\n', { encoding: 'utf8', mode: 0o600 });
  }
  try { fs.chmodSync(TOKEN_FILE, 0o600); } catch {}
  try { TOKEN_ACL = hardenTokenFileAcl(TOKEN_FILE); }
  catch (err) { TOKEN_ACL = { applicable: true, hardened: false, detail: `token ACL hardening threw: ${err.message}` }; }
  if (TOKEN_ACL.applicable && TOKEN_ACL.hardened === false) {
    console.warn(`[RelayBridge] WARNING: the capability token file is not ACL-protected â€” ${TOKEN_ACL.detail}`);
    console.warn(`[RelayBridge]          ${TOKEN_FILE}`);
    console.warn('[RelayBridge]          Any account that can read it holds full bridge control. The token was NOT rotated or deleted.');
  }
  return token;
}

const CAPABILITY_TOKEN = loadOrCreateCapabilityToken();
function firstDefinedEnv(...names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(process.env, name)) {
      return { defined: true, name, value: String(process.env[name] || '') };
    }
  }
  return { defined: false, name: null, value: '' };
}

const ALLOWED_ROOTS_SETTING = firstDefinedEnv(
  'RELAYBRIDGE_ALLOWED_ROOTS', 'PS_BRIDGE_ALLOWED_ROOTS',
);
const ALLOWED_ROOTS_VALUE = ALLOWED_ROOTS_SETTING.value;
const ALLOWED_ROOTS = (ALLOWED_ROOTS_SETTING.defined
  ? ALLOWED_ROOTS_VALUE.split(';')  // ';' is the bridge's own cross-platform convention, not path.delimiter
  : [USER_HOME, ROOT])
  .map((value) => String(value).trim())
  .filter(Boolean)
  .map((value) => path.resolve(value));

const CWD_OUTSIDE_ALLOWED_ROOTS = 'cwd_outside_allowed_roots';
const CWD_OUTSIDE_REASON = 'The requested working directory resolves outside RelayBridge allowed roots.';
const CWD_IDENTITY_CHANGED = 'cwd_identity_changed';
const CWD_IDENTITY_CHANGED_REASON = 'The working directory identity changed after admission and before provider execution.';
const CWD_ENROLLMENT_GUIDANCE = 'Use an existing allowed working directory, or explicitly add the intended root to RELAYBRIDGE_ALLOWED_ROOTS and restart RelayBridge. RelayBridge did not change the allowlist.';

function pathIdentity(value) {
  const normalized = path.resolve(String(value));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function statDirectoryIdentity(value) {
  const stat = fs.statSync(value, { bigint: true });
  if (!stat.isDirectory()) throw new Error('not a directory');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function lexicalObjectIdentity(value) {
  const stat = fs.lstatSync(value, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function snapshotAllowedRoot(value) {
  const lexical = pathIdentity(value);
  try {
    const realpath = fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
    const canonical = pathIdentity(realpath);
    return {
      lexical,
      canonical,
      lexicalObjectIdentity: lexicalObjectIdentity(value),
      directoryIdentity: statDirectoryIdentity(realpath),
      available: true,
    };
  } catch {
    // A configured root that does not exist at startup is not silently enrolled
    // if it appears later.  Enrollment is a startup-time trust decision.
    return {
      lexical, canonical: null, lexicalObjectIdentity: null,
      directoryIdentity: null, available: false,
    };
  }
}

const ALLOWED_ROOT_SNAPSHOTS = ALLOWED_ROOTS.map(snapshotAllowedRoot);

function currentAllowedRootSnapshot(snapshot) {
  if (!snapshot?.available) return null;
  try {
    const realpath = fs.realpathSync.native
      ? fs.realpathSync.native(snapshot.lexical) : fs.realpathSync(snapshot.lexical);
    const canonical = pathIdentity(realpath);
    const currentLexicalObjectIdentity = lexicalObjectIdentity(snapshot.lexical);
    const directoryIdentity = statDirectoryIdentity(realpath);
    if (canonical !== snapshot.canonical
      || currentLexicalObjectIdentity !== snapshot.lexicalObjectIdentity
      || directoryIdentity !== snapshot.directoryIdentity) return null;
    return snapshot;
  } catch {
    return null;
  }
}

function pathIdentityHash(value, { raw = false } = {}) {
  const identity = raw ? String(value) : pathIdentity(value);
  // Host paths have low entropy and an unsalted digest is a dictionary oracle.
  // The installation capability is never returned in receipts, making these
  // stable identifiers useful to the local operator but non-reversible to a
  // receipt consumer.
  return crypto.createHmac('sha256', CAPABILITY_TOKEN).update(identity).digest('hex');
}

function opaqueIdentity(value) {
  return crypto.createHmac('sha256', CAPABILITY_TOKEN)
    .update(JSON.stringify(value)).digest('hex');
}

const CWD_POLICY_IDENTITY = opaqueIdentity(ALLOWED_ROOT_SNAPSHOTS.map((root) => ({
  lexical: root.lexical,
  canonical: root.canonical,
  lexicalObjectIdentity: root.lexicalObjectIdentity,
  directoryIdentity: root.directoryIdentity,
  available: root.available,
})));

function isInsideRoots(candidate, roots) {
  const normalized = pathIdentity(candidate);
  return roots.some((root) => {
    const normalizedRoot = pathIdentity(root);
    return normalized === normalizedRoot || normalized.startsWith(normalizedRoot + path.sep);
  });
}

function cwdOutsideAllowedRootsError(requested, normalized, canonical = null) {
  const allAllowedRootHashes = [...new Set(
    ALLOWED_ROOT_SNAPSHOTS.map((root) => pathIdentityHash(root.canonical || root.lexical)),
  )];
  const validation = {
    code: CWD_OUTSIDE_ALLOWED_ROOTS,
    field: 'cwd',
    reason: CWD_OUTSIDE_REASON,
    retryable: false,
    requestedRootHash: pathIdentityHash(requested, { raw: true }),
    normalizedRootHash: pathIdentityHash(normalized),
    canonicalRootHash: canonical ? pathIdentityHash(canonical) : null,
    allowedRootHashes: allAllowedRootHashes.slice(0, 32),
    allowedRootHashCount: allAllowedRootHashes.length,
    allowedRootHashesTruncated: allAllowedRootHashes.length > 32,
    guidance: CWD_ENROLLMENT_GUIDANCE,
    allowlistChanged: false,
    restartRequiredForEnrollment: true,
  };
  const error = new Error(CWD_OUTSIDE_REASON);
  error.code = CWD_OUTSIDE_ALLOWED_ROOTS;
  error.validation = validation;
  return error;
}

function cwdIdentityChangedError(expectedCwdIdentityHash, observedCwdIdentityHash) {
  const validation = {
    code: CWD_IDENTITY_CHANGED,
    field: 'cwd',
    reason: CWD_IDENTITY_CHANGED_REASON,
    retryable: false,
    expectedCwdIdentityHash,
    observedCwdIdentityHash,
    cwdPolicyId: CWD_POLICY_IDENTITY,
    guidance: 'Repeat admission with the intended working directory. RelayBridge did not execute a provider.',
  };
  const error = new Error(CWD_IDENTITY_CHANGED_REASON);
  error.code = CWD_IDENTITY_CHANGED;
  error.validation = validation;
  return error;
}

function isDirectory(value) {
  try { return fs.statSync(value).isDirectory(); }
  catch { return false; }
}

// Both spellings of a root are lexically inside it: the configured one and the
// real location verified at startup. RelayBridge stores canonical workspaces
// (realpath) and feeds them back here, and on macOS /var, /tmp and /etc are
// symlinks into /private, so a root configured as /var/... must also admit
// its own /private/var/... spelling. The canonical containment check in
// resolveAllowedCwd still decides, against the same startup snapshot.
function allowedRootSpellings(root) {
  return root.canonical && root.canonical !== root.lexical ? [root.lexical, root.canonical] : [root.lexical];
}

function isInsideAllowedRoot(candidate) {
  return isInsideRoots(candidate, ALLOWED_ROOT_SNAPSHOTS.flatMap(allowedRootSpellings));
}

function defaultAllowedCwd() {
  const preferred = path.resolve(USER_HOME);
  const candidates = [preferred, ...ALLOWED_ROOTS];
  const seen = new Set();
  for (const candidate of candidates) {
    const normalized = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (isInsideAllowedRoot(candidate) && isDirectory(candidate)) return candidate;
  }
  throw new Error('No usable default working directory exists inside the configured RelayBridge allowed roots.');
}

function resolveAllowedCwd(value, fallback) {
  const requested = value || fallback || defaultAllowedCwd();
  const resolved = path.resolve(requested);
  if (!isInsideAllowedRoot(resolved)) {
    throw cwdOutsideAllowedRootsError(requested, resolved);
  }
  const trustedLexicalRoots = ALLOWED_ROOT_SNAPSHOTS
    .filter((root) => isInsideRoots(resolved, allowedRootSpellings(root)))
    .map(currentAllowedRootSnapshot)
    .filter(Boolean);
  if (!trustedLexicalRoots.length) {
    throw cwdOutsideAllowedRootsError(requested, resolved);
  }
  if (!isDirectory(resolved)) throw new Error('The requested working directory is not an existing directory.');
  let canonical;
  try {
    const realpath = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    canonical = pathIdentity(realpath);
  } catch {
    throw new Error('The requested working directory could not be canonicalized.');
  }
  const trustedCanonicalRoots = ALLOWED_ROOT_SNAPSHOTS
    .map(currentAllowedRootSnapshot)
    .filter(Boolean);
  if (!trustedCanonicalRoots.some((root) => isInsideRoots(canonical, [root.canonical]))) {
    throw cwdOutsideAllowedRootsError(requested, resolved, canonical);
  }
  return resolved;
}

function captureAllowedCwdIdentity(value, fallback) {
  const resolved = resolveAllowedCwd(value, fallback);
  const realpath = fs.realpathSync.native
    ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  const canonical = pathIdentity(realpath);
  const directoryIdentity = statDirectoryIdentity(realpath);
  return {
    resolved,
    canonical,
    directoryIdentity,
    cwdIdentityHash: opaqueIdentity({ canonical, directoryIdentity }),
  };
}

function revalidateAllowedCwdIdentity(snapshot) {
  const current = captureAllowedCwdIdentity(snapshot.resolved);
  if (current.canonical !== snapshot.canonical
    || current.directoryIdentity !== snapshot.directoryIdentity) {
    throw cwdIdentityChangedError(snapshot.cwdIdentityHash, current.cwdIdentityHash);
  }
  return current;
}

function workspacePolicy() {
  let defaultCwd = null;
  let error = null;
  try { defaultCwd = defaultAllowedCwd(); }
  catch (err) { error = err.message; }
  const userProfile = path.resolve(USER_HOME);
  return {
    explicit: ALLOWED_ROOTS_SETTING.defined,
    allowedRoots: [...ALLOWED_ROOTS],
    defaultCwd,
    defaultSource: defaultCwd === userProfile ? 'user-profile' : (defaultCwd ? 'allowed-root' : null),
    error,
  };
}

function tokenMatches(value) {
  const supplied = Buffer.from(String(value || ''), 'utf8');
  const expected = Buffer.from(CAPABILITY_TOKEN, 'utf8');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

// ---- node-pty (optional) ----
let pty = null;
let ptyMode = process.env.PTY_MODE || 'auto';
if (ptyMode !== 'none') {
  try {
    pty = require('node-pty');
    const helper = platform.ensurePtySpawnHelperExecutable(path.dirname(require.resolve('node-pty/package.json')));
    for (const file of helper.fixed) console.log(`[RelayBridge] made node-pty helper executable: ${file}`);
    for (const { file, detail } of helper.failed) {
      console.warn(`[RelayBridge] node-pty helper is not executable and could not be fixed (${file}): ${detail}`);
      console.warn(`           terminals will fall back to pipe mode until you run: chmod +x "${file}"`);
    }
    console.log('[RelayBridge] node-pty loaded — using real PTY mode');
  } catch (err) {
    console.warn('[RelayBridge] node-pty unavailable, falling back to pipe mode.');
    console.warn('           ' + err.message);
    pty = null;
  }
}

// ---- persisted state (permissions toggle) ----
function loadState() {
  const stickyDangerous = envFirst('RELAYBRIDGE_ALLOW_STICKY_DANGEROUS', 'PS_BRIDGE_ALLOW_STICKY_DANGEROUS') === '1';
  const startDangerous = envFirst('RELAYBRIDGE_START_FULL_PERMISSIONS', 'PS_BRIDGE_START_FULL_PERMISSIONS') === '1';
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return {
      fullPermissions: stickyDangerous && (startDangerous || saved.fullPermissions === true),
    };
  } catch {
    return { fullPermissions: stickyDangerous && startDangerous };
  }
}
function saveState(s) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}
let state = loadState();

// ---- Persistent collabs (group chats) + projects -----------------------
const DATA_DIR = path.resolve(envFirst('RELAYBRIDGE_DATA_DIR', 'PS_BRIDGE_DATA_DIR') || path.join(ROOT, 'data'));
const CLAUDE_USAGE_PROBE_DIR = path.join(DATA_DIR, 'claude-usage-probe');
const GITHUB_REGISTRY_FILE = path.resolve(envFirst('RELAYBRIDGE_GITHUB_REPOS') || path.join(DATA_DIR, 'github-repos.json'));
const WSL_NATIVE_RUNTIME = platform.wslNativeRuntimeStatus({
  checkout: ROOT,
  data: DATA_DIR,
  token: TOKEN_FILE,
  config: CONFIG_FILE,
  githubRegistry: GITHUB_REGISTRY_FILE,
  node: process.execPath,
});
if (!WSL_NATIVE_RUNTIME.ok) {
  throw new Error(
    `RelayBridge refuses slow WSL /mnt execution for: ${WSL_NATIVE_RUNTIME.issues.join(', ')}. `
    + 'Move the checkout and runtime files under the Linux home directory, use Linux-native Node/CLIs, '
    + 'or explicitly set RELAYBRIDGE_ALLOW_SLOW_WSL_FS=1 to override.',
  );
}
const COLLABS_DIR = path.join(DATA_DIR, 'collabs');
const RUNS_DIR = path.join(DATA_DIR, 'runs');
const RECEIPTS_DIR = path.join(DATA_DIR, 'receipts');
const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
const RECEIPT_STORE_IDENTITY = receiptStoreIdentity(DATA_DIR);
const COLLAB_ID_RE = /^c_[a-z0-9]+_[a-z0-9]+$/;
for (const dir of [COLLABS_DIR, RUNS_DIR, RECEIPTS_DIR]) fs.mkdirSync(dir, { recursive: true });
if (!fs.existsSync(PROJECTS_FILE)) fs.writeFileSync(PROJECTS_FILE, JSON.stringify([], null, 2));

function listCollabs() {
  try {
    const files = fs.readdirSync(COLLABS_DIR).filter((f) => COLLAB_ID_RE.test(path.basename(f, '.json')) && f.endsWith('.json'));
    return files.map((f) => {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(COLLABS_DIR, f), 'utf8'));
        return {
          id: data.id,
          name: data.name || ('Collab ' + data.id),
          project: data.project || '',
          participants: data.participants || [],
          msgCount: (data.transcript || []).length,
          createdAt: data.createdAt,
          updatedAt: data.updatedAt,
        };
      } catch { return null; }
    }).filter(Boolean).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch { return []; }
}
function collabPath(id) {
  const value = String(id || '');
  if (!COLLAB_ID_RE.test(value)) throw new Error('invalid collaboration id');
  const resolved = path.resolve(COLLABS_DIR, `${value}.json`);
  if (path.dirname(resolved) !== path.resolve(COLLABS_DIR)) throw new Error('invalid collaboration path');
  return resolved;
}
function readCollab(id) {
  const fp = collabPath(id);
  if (!fs.existsSync(fp)) return null;
  return JSON.parse(fs.readFileSync(fp, 'utf8'));
}
function writeCollab(id, data) {
  const fp = collabPath(id);
  const now = Date.now();
  const record = {
    ...data,
    id,
    name: String(data?.name || '').slice(0, 200),
    project: String(data?.project || '').slice(0, 200),
    participants: Array.isArray(data?.participants)
      ? data.participants.filter((value) => /^[A-Za-z0-9_-]{1,64}$/.test(String(value))).slice(0, 20)
      : [],
    respond: Array.isArray(data?.respond)
      ? data.respond.filter((value) => /^[A-Za-z0-9_-]{1,64}$/.test(String(value))).slice(0, 20)
      : [],
    dropped: Array.isArray(data?.dropped)
      ? data.dropped.filter((value) => /^[A-Za-z0-9_-]{1,64}$/.test(String(value))).slice(0, 20)
      : [],
    transcript: Array.isArray(data?.transcript) ? data.transcript.slice(-1000) : [],
    sharedContext: String(data?.sharedContext || '').slice(0, 250000),
    createdAt: Number.isFinite(Number(data?.createdAt)) ? Number(data.createdAt) : now,
    updatedAt: now,
  };
  const tempPath = path.join(COLLABS_DIR, `.${id}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tempPath, JSON.stringify(record, null, 2), 'utf8');
    fs.renameSync(tempPath, fp);
  } finally {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
  }
  return record;
}
function deleteCollab(id) {
  const fp = collabPath(id);
  if (fs.existsSync(fp)) fs.unlinkSync(fp);
}
function listProjects() {
  try { return JSON.parse(fs.readFileSync(PROJECTS_FILE, 'utf8')); }
  catch { return []; }
}
function addProject(name) {
  const list = listProjects();
  if (!list.includes(name)) {
    list.push(name);
    fs.writeFileSync(PROJECTS_FILE, JSON.stringify(list, null, 2));
  }
  return list;
}
function newCollabId() {
  return 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function listAgentActivity(limit = 12) {
  const bounded = Math.max(1, Math.min(Number(limit) || 12, 50));
  const runs = fs.readdirSync(RUNS_DIR)
    .filter((name) => /^run_[A-Za-z0-9_-]+\.json$/.test(name))
    .map((name) => {
      try {
        const run = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, name), 'utf8'));
        return {
          runId: run.runId,
          mode: run.mode,
          status: run.status,
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
          providers: (run.members || []).map((member) => ({ kind: member.kind, role: member.role, succeeded: member.exitCode === 0 && !member.droppedOut })),
          consensusAchieved: run.consensusAchieved ?? null,
          consensusVerdict: run.synthesisAssessment?.verdict || null,
        };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, bounded);
  const receipts = [];
  const files = fs.readdirSync(RECEIPTS_DIR).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().reverse();
  for (const file of files) {
    const lines = fs.readFileSync(path.join(RECEIPTS_DIR, file), 'utf8').split(/\r?\n/).filter(Boolean).reverse();
    for (const line of lines) {
      try {
        const receipt = JSON.parse(line);
        receipts.push({
          receiptId: receipt.receiptId,
          timestamp: receipt.timestamp,
          event: receipt.event,
          status: receipt.status,
          provider: receipt.provider || null,
          runId: receipt.runId || null,
          routeId: receipt.routeId || null,
          failureClass: receipt.failureClass || null,
        });
      } catch {}
      if (receipts.length >= bounded) break;
    }
    if (receipts.length >= bounded) break;
  }
  return { runs, receipts };
}

function appendBridgeProviderReceipt({ kind, prompt, route, payload, startedAt, cooldownAuthorityChanged = false }) {
  const usage = payload.usage && typeof payload.usage === 'object' ? payload.usage : null;
  const modelInvocation = payload.model_invocation === false ? false
    : payload.model_invocation === null ? null : true;
  const estimatedInputTokens = estimateTokenCount(prompt);
  const estimatedOutputTokens = estimateTokenCount(payload.stdout || '');
  const actualInputTokens = nonnegativeUsageNumber(usage?.input_tokens);
  const actualOutputTokens = nonnegativeUsageNumber(usage?.output_tokens);
  const actualCacheReadTokens = nonnegativeUsageNumber(usage?.cache_read_input_tokens);
  const actualCacheCreationTokens = nonnegativeUsageNumber(usage?.cache_creation_input_tokens);
  const reportedTotalTokens = nonnegativeUsageNumber(usage?.total_tokens);
  const computedTotalTokens = actualInputTokens !== null && actualOutputTokens !== null
    ? safeTokenSum([
        actualInputTokens,
        actualOutputTokens,
        usage?.cache_input_included === true ? 0 : actualCacheReadTokens || 0,
        usage?.cache_input_included === true ? 0 : actualCacheCreationTokens || 0,
      ])
    : null;
  const actualTotalTokens = computedTotalTokens ?? reportedTotalTokens;
  const tokenUsageSource = modelInvocation === false ? 'not_invoked'
    : modelInvocation === null ? 'unknown'
    : actualTotalTokens !== null || actualInputTokens !== null || actualOutputTokens !== null
      ? 'provider_reported' : payload.cancelled ? 'unknown' : 'chars_div_4';
  const requestId = route?.request_id || null;
  const invocationId = route?.invocation_id || requestId;
  const attemptId = route?.attempt_id || (requestId ? `${requestId}:attempt:1` : null);
  const receipt = {
    receiptId: `rcpt_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
    timestamp: new Date().toISOString(),
    event: 'bridge_provider_call',
    bridgeBuildId: BRIDGE_BUILD_ID,
    receiptStoreId: RECEIPT_STORE_IDENTITY.id,
    status: payload.cancelled ? 'cancelled'
      : payload.exitCode === 0 && !payload.dropped_out ? 'completed'
        : payload.timed_out ? 'timed_out' : 'dropped',
    provider: kind,
    inputHash: crypto.createHash('sha256').update(String(prompt || '')).digest('hex'),
    inputChars: String(prompt || '').length,
    estimatedInputTokens,
    outputHash: crypto.createHash('sha256').update(String(payload.stdout || '')).digest('hex'),
    outputChars: String(payload.stdout || '').length,
    estimatedOutputTokens,
    estimatedTotalTokens: estimatedInputTokens + estimatedOutputTokens,
    actualInputTokens,
    actualOutputTokens,
    actualCacheReadInputTokens: actualCacheReadTokens,
    actualCacheCreationInputTokens: actualCacheCreationTokens,
    cacheInputIncluded: usage?.cache_input_included === true,
    actualTotalTokens,
    usageAmplification: usageAmplification({ cacheReadTokens: actualCacheReadTokens,
      cacheCreationTokens: actualCacheCreationTokens ?? 0, cacheInputIncluded: usage?.cache_input_included === true,
      inputTokens: actualInputTokens, outputTokens: actualOutputTokens, turns: payload.provider_num_turns }),
    actualThinkingTokens: nonnegativeUsageNumber(usage?.thinking_tokens),
    provider_reported_cost_usd: nonnegativeCostNumber(usage?.cost_usd),
    tokenUsageSource,
    tokenEstimateScope: tokenUsageSource === 'chars_div_4'
      ? (estimatedOutputTokens > 0 ? 'request_and_response_chars_only' : 'request_chars_only') : null,
    modelInvocation,
    requestId,
    invocationId,
    attemptId,
    physicalAttemptCount: Number.isSafeInteger(payload.physical_attempt_count) ? payload.physical_attempt_count : modelInvocation === false ? 0 : 1,
    runId: payload.runId || route?.run_id || null,
    transportLifecycle: payload.transport_lifecycle || null,
    processCensus: payload.process_census || null,
    processWarnings: payload.process_warnings || [],
    nativeTransport: payload.native_transport || null,
    providerState: payload.provider_state || null,
    outerReceiptId: route?.outer_receipt_id || null,
    modelUsage: Array.isArray(usage?.model_usage) ? usage.model_usage : [],
    vendorQuota: payload.vendor_quota || null,
    quotaEvidence: payload.quota_evidence || null,
    grounding: payload.grounding || null,
    cooldown: payload.cooldown || null,
    retryAt: nonnegativeUsageNumber(payload.retry_at),
    retryAfterSec: nonnegativeUsageNumber(payload.retry_after),
    providerActionRequired: payload.provider_action_required || null,
    providerRetryCount: nonnegativeUsageNumber(payload.provider_retries?.count),
    providerRetryDelayMs: nonnegativeUsageNumber(payload.provider_retries?.total_delay_ms),
    providerRetryMaxAttempt: nonnegativeUsageNumber(payload.provider_retries?.max_attempt),
    providerDeclaredMaxRetries: nonnegativeUsageNumber(payload.provider_retries?.declared_max_retries),
    providerRetryByError: payload.provider_retries?.by_error || {},
    providerRetryByStatus: payload.provider_retries?.by_status || {},
    providerRetryEvents: Array.isArray(payload.provider_retries?.events) ? payload.provider_retries.events : [],
    providerRetryEventsTruncated: payload.provider_retries?.truncated === true,
    providerRetryObservedEvents: nonnegativeUsageNumber(payload.provider_retries?.observed_events),
    providerRetryInvalidEvents: nonnegativeUsageNumber(payload.provider_retries?.invalid_events),
    providerRetryDuplicateEvents: nonnegativeUsageNumber(payload.provider_retries?.duplicate_events),
    resultSubtype: normalizeClaudeResultString(payload.result_subtype),
    outputDetector: payload.output_detector || null,
    resultSchemaDisagreement: payload.result_schema_disagreement === true,
    providerStopReason: normalizeClaudeResultString(payload.provider_stop_reason),
    providerTerminalCompatibility: payload.provider_terminal_compatibility === 'ollama_done_without_reason_v1' ? payload.provider_terminal_compatibility : null,
    transportDiagnosticCode: normalizeClaudeResultString(payload.transport_diagnostic_code),
    providerTerminalReason: normalizeClaudeResultString(payload.provider_terminal_reason),
    providerApiErrorStatus: nonnegativeUsageNumber(payload.provider_api_error_status),
    providerNumTurns: nonnegativeUsageNumber(payload.provider_num_turns),
    providerDurationMs: nonnegativeUsageNumber(payload.provider_duration_ms),
    providerApiDurationMs: nonnegativeUsageNumber(payload.provider_api_duration_ms),
    providerErrorCount: nonnegativeUsageNumber(payload.provider_error_count),
    providerErrorObserved: nonnegativeUsageNumber(payload.provider_error_observed),
    providerErrorInvalid: nonnegativeUsageNumber(payload.provider_error_invalid),
    providerErrorDiagnosticTruncated: payload.provider_error_diagnostic_truncated === true,
    providerDiagnosticChars: nonnegativeUsageNumber(payload.provider_diagnostic_chars),
    providerDiagnosticHash: typeof payload.provider_diagnostic_hash === 'string' && /^[a-f0-9]{64}$/.test(payload.provider_diagnostic_hash)
      ? payload.provider_diagnostic_hash : null,
    providerErrorHash: payload.provider_error_diagnostic
      ? crypto.createHash('sha256').update(String(payload.provider_error_diagnostic)).digest('hex') : null,
    partialResult: payload.partial_result === true,
    auditUsability: payload.audit_usability || null,
    groundingCitations: payload.grounding_citations || null,
    failureSentinel: normalizeClaudeResultString(payload.failure_sentinel),
    failureSentinelSource: normalizeClaudeResultString(payload.failure_sentinel_source),
    partialDiagnosticChars: payload.partial_result === true
      ? String(payload.partial_diagnostic || '').length : 0,
    partialDiagnosticHash: payload.partial_result === true
      ? crypto.createHash('sha256').update(String(payload.partial_diagnostic || '')).digest('hex') : null,
    partialDiagnosticTruncated: payload.partial_result === true
      ? payload.partial_diagnostic_truncated === true : false,
    partialCheckpointBytes: payload.partial_result === true
      ? nonnegativeUsageNumber(payload.partial_checkpoint_bytes) : 0,
    partialCheckpointOriginalBytes: payload.partial_result === true
      ? nonnegativeUsageNumber(payload.partial_checkpoint_original_bytes) : 0,
    partialCheckpointHash: payload.partial_result === true
      && /^[0-9a-f]{64}$/.test(String(payload.partial_checkpoint_hash || ''))
      ? payload.partial_checkpoint_hash : null,
    partialCheckpointTruncated: payload.partial_result === true
      ? payload.partial_checkpoint_truncated === true : false,
    partialCheckpointEventType: payload.partial_result === true
      ? normalizeClaudeResultString(payload.partial_checkpoint_event_type) : null,
    partialCheckpointMessageIdHash: payload.partial_result === true
      && /^[0-9a-f]{64}$/.test(String(payload.partial_checkpoint_message_id_hash || ''))
      ? payload.partial_checkpoint_message_id_hash : null,
    partialCheckpointUnavailableReason: payload.partial_result === true
      ? normalizeClaudeResultString(payload.partial_checkpoint_unavailable_reason) : null,
    partialCheckpointSelectionReason: payload.partial_result === true
      ? normalizeClaudeResultString(payload.partial_checkpoint_selection_reason) : null,
    cleanedOutputUnavailableReason: normalizeClaudeResultString(payload.cleaned_output_unavailable_reason),
    gracefulFinalization: payload.graceful_finalization && typeof payload.graceful_finalization === 'object'
      ? payload.graceful_finalization : null,
    writerDiffSummary: payload.writer_diff_summary && typeof payload.writer_diff_summary === 'object'
      ? payload.writer_diff_summary : null,
    stopReason: normalizeClaudeResultString(payload.stop_reason),
    supervisorStopReason: normalizeClaudeResultString(payload.supervisor_stop_reason),
    // S3 (Refs #133): a supervisor kill must carry the checkpoint saved just
    // before the process died, sourced from continuity.saveRun.
    stopCheckpointId: payload.stop_checkpoint_id || null,
    stopCheckpointPath: payload.stop_checkpoint_path || null,
    providerTimeoutSource: normalizeClaudeResultString(payload.provider_timeout_source),
    providerBudget: payload.provider_budget || null,
    providerBudgetEnforcement: normalizeClaudeResultString(payload.provider_budget_enforcement),
    providerPermissionDenialCount: nonnegativeUsageNumber(payload.provider_permission_denials?.count),
    providerPermissionDenialObserved: nonnegativeUsageNumber(payload.provider_permission_denials?.observed),
    providerPermissionDenialInvalid: nonnegativeUsageNumber(payload.provider_permission_denials?.invalid),
    providerPermissionDenialsTruncated: payload.provider_permission_denials?.truncated === true,
    providerPermissionDenialsByTool: payload.provider_permission_denials?.byTool || {},
    providerPermissionDenials: Array.isArray(payload.provider_permission_denials?.retained)
      ? payload.provider_permission_denials.retained : [],
    policyReason: normalizeClaudeResultString(payload.policy_reason),
    policyDetailHash: payload.policy_detail
      ? crypto.createHash('sha256').update(String(payload.policy_detail)).digest('hex') : null,
    transportOutputChars: nonnegativeUsageNumber(payload.transport_output_chars),
    transportOutputHash: normalizeClaudeResultString(payload.transport_output_hash, 64),
    progressAtCancellation: payload.cancelled && payload.progress
      ? payload.progress : null,
    cleanedOutputUnavailable: typeof payload.cleaned_output_unavailable === 'boolean'
      ? payload.cleaned_output_unavailable
      : payload.cancelled ? !String(payload.stdout || '').trim() : null,
    durationMs: Date.now() - startedAt,
    failureClass: payload.cancelled ? (payload.failureClass || 'cancelled')
      : payload.failureClass || (payload.rate_limited ? 'rate_limit'
        : payload.budget_exceeded ? 'budget'
          : payload.auth_failed ? 'auth'
            : payload.timed_out ? 'timeout'
              : payload.permission_denied ? 'policy'
                : payload.exitCode === 0 && !payload.dropped_out ? null : 'provider_error'),
    route,
  };
  if (receipt.cooldown && modelInvocation === true && cooldownAuthorityChanged) receipt.cooldown = { ...receipt.cooldown, sourceReceiptId: receipt.receiptId };
  appendBridgeReceiptRecord(receipt);
  return receipt;
}

function appendBridgeReceiptRecord(receipt) {
  const filePath = path.join(RECEIPTS_DIR, `${receipt.timestamp.slice(0, 10)}.jsonl`);
  const handle = fs.openSync(filePath, 'a');
  try {
    fs.writeFileSync(handle, `${JSON.stringify(receipt)}\n`, 'utf8');
    fs.fsyncSync(handle);
  } finally { fs.closeSync(handle); }
}

// Direct REST callers need the same durable zero-invocation accounting that an
// MCP outer receipt provides. Keep a small in-process index and fall back to the
// append-only store so a caller retrying the same requestId after a bridge
// restart dereferences the original rejection instead of appending a duplicate.
const preAdmissionReceiptByRequestId = new Map();
const MAX_PRE_ADMISSION_RECEIPT_SCAN_LINES = 500000;

function preAdmissionReceiptKey(requestId, rejectionFingerprint) {
  return `${requestId}:${rejectionFingerprint}`;
}

function findPreAdmissionReceiptByRequestId(requestId, rejectionFingerprint) {
  const cacheKey = preAdmissionReceiptKey(requestId, rejectionFingerprint);
  if (preAdmissionReceiptByRequestId.has(cacheKey)) {
    return preAdmissionReceiptByRequestId.get(cacheKey);
  }
  const requestToken = `\"requestId\":${JSON.stringify(requestId)}`;
  let scanned = 0;
  const files = fs.readdirSync(RECEIPTS_DIR)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .sort()
    .reverse();
  for (const file of files) {
    const lines = fs.readFileSync(path.join(RECEIPTS_DIR, file), 'utf8').split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if ((scanned += 1) > MAX_PRE_ADMISSION_RECEIPT_SCAN_LINES) return null;
      if (!lines[index] || !lines[index].includes(requestToken)) continue;
      try {
        const receipt = JSON.parse(lines[index]);
        if (receipt.event === 'bridge_provider_rejection'
          && receipt.requestId === requestId
          && receipt.rejectionFingerprint === rejectionFingerprint) {
          preAdmissionReceiptByRequestId.set(cacheKey, receipt);
          return receipt;
        }
      } catch {}
    }
  }
  return null;
}

function normalizeOneShotRequestId(body) {
  const supplied = String(body?.requestId || '');
  return /^[A-Za-z0-9._:-]{8,160}$/.test(supplied)
    ? supplied : `oneshot:${crypto.randomUUID()}`;
}

function canonicalAttemptIdentity(requestId) {
  return {
    invocationId: requestId,
    attemptId: `${requestId}:attempt:1`,
  };
}

function normalizeOuterReceiptId(body) {
  if (body?._relayClient !== 'mcp') return null;
  const value = String(body?.outerReceiptId || '');
  return /^rcpt_[A-Za-z0-9._:-]{1,180}$/.test(value) ? value : null;
}

function appendBridgePreAdmissionReceipt({
  kind,
  prompt,
  requestId,
  failureClass,
  httpStatus,
  startedAt,
  route = null,
  error,
  errorCode = null,
  validation = null,
}) {
  const promptText = typeof prompt === 'string' ? prompt : '';
  const inputHash = crypto.createHash('sha256').update(promptText).digest('hex');
  const rejectionFingerprint = crypto.createHash('sha256').update(JSON.stringify({
    kind: typeof kind === 'string' ? kind : null,
    inputHash,
    failureClass,
    httpStatus,
    errorCode,
    validation,
    route: route || null,
  })).digest('hex');
  const existing = findPreAdmissionReceiptByRequestId(requestId, rejectionFingerprint);
  if (existing) return { receipt: existing, deduplicated: true };
  const receipt = {
    receiptId: `rcpt_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
    timestamp: new Date().toISOString(),
    event: 'bridge_provider_rejection',
    bridgeBuildId: BRIDGE_BUILD_ID,
    bridgeInstanceId: INSTANCE_ID,
    receiptStoreId: RECEIPT_STORE_IDENTITY.id,
    status: 'rejected',
    httpStatus,
    provider: typeof kind === 'string' && kind ? kind : null,
    inputHash,
    inputChars: promptText.length,
    estimatedInputTokens: estimateTokenCount(promptText),
    outputHash: crypto.createHash('sha256').update('').digest('hex'),
    outputChars: 0,
    estimatedOutputTokens: 0,
    estimatedTotalTokens: estimateTokenCount(promptText),
    actualInputTokens: null,
    actualOutputTokens: null,
    actualCacheReadInputTokens: null,
    actualCacheCreationInputTokens: null,
    actualTotalTokens: null,
    actualThinkingTokens: null,
    provider_reported_cost_usd: null,
    tokenUsageSource: 'not_invoked',
    tokenEstimateScope: null,
    modelInvocation: false,
    requestId,
    invocationId: requestId,
    attemptId: requestId,
    physicalAttemptCount: 0,
    transportRetryCount: 0,
    providerRetryCount: 0,
    providerRetryDelayMs: 0,
    providerRetryMaxAttempt: 0,
    providerDeclaredMaxRetries: 0,
    providerRetryByError: {},
    providerRetryByStatus: {},
    providerRetryEvents: [],
    providerRetryEventsTruncated: false,
    providerRetryObservedEvents: 0,
    providerRetryInvalidEvents: 0,
    providerRetryDuplicateEvents: 0,
    transportReceiptId: null,
    durationMs: Math.max(0, Date.now() - startedAt),
    failureClass,
    errorCode,
    validation,
    rejectionFingerprint,
    errorHash: error
      ? crypto.createHash('sha256').update(String(error)).digest('hex') : null,
    route: route || {
      provider: typeof kind === 'string' && kind ? kind : null,
      request_id: requestId,
    },
  };
  appendBridgeReceiptRecord(receipt);
  preAdmissionReceiptByRequestId.set(
    preAdmissionReceiptKey(requestId, rejectionFingerprint), receipt,
  );
  return { receipt, deduplicated: false };
}

function setRejectionIdentityHeaders(res, receipt) {
  if (typeof res.setHeader !== 'function') return;
  res.setHeader('X-RelayBridge-Receipt-Id', receipt.receiptId);
  res.setHeader('X-RelayBridge-Request-Id', receipt.requestId);
  res.setHeader('X-RelayBridge-Build-Id', BRIDGE_BUILD_ID);
  res.setHeader('X-RelayBridge-Receipt-Store-Id', RECEIPT_STORE_IDENTITY.id);
}

function sendOneShotPreAdmissionRejection(res, {
  statusCode,
  payload,
  kind,
  prompt,
  requestId,
  failureClass,
  startedAt,
  route,
}) {
  const accounting = {
    model_invocation: false,
    physical_attempt_count: 0,
    token_usage_source: 'not_invoked',
    transportReceiptId: null,
    transport_retry_count: 0,
    provider_retries: ZERO_PROVIDER_RETRIES,
    requestId,
    invocationId: requestId,
    attemptId: requestId,
    bridgeBuildId: BRIDGE_BUILD_ID,
    receiptStoreId: RECEIPT_STORE_IDENTITY.id,
  };
  try {
    const { receipt, deduplicated } = appendBridgePreAdmissionReceipt({
      kind,
      prompt,
      requestId,
      failureClass,
      httpStatus: statusCode,
      startedAt,
      route,
      error: payload?.error,
      errorCode: payload?.errorCode || null,
      validation: payload?.validation || null,
    });
    setRejectionIdentityHeaders(res, receipt);
    return res.status(statusCode).json({
      ...payload,
      ...accounting,
      route: route || payload?.route || null,
      failureClass,
      receiptId: receipt.receiptId,
      receiptPersisted: true,
      receiptDeduplicated: deduplicated,
    });
  } catch (error) {
    const receiptId = `rcpt_unpersisted_${Date.now().toString(36)}`;
    setRejectionIdentityHeaders(res, { receiptId, requestId });
    return res.status(statusCode).json({
      ...payload,
      ...accounting,
      route: route || payload?.route || null,
      failureClass,
      receiptId,
      receiptPersisted: false,
      receiptDeduplicated: false,
      receiptPersistenceError: error.message,
    });
  }
}

function sendOneShotResult(res, payload, meta) {
  let cooldownObservation = null;
  const canDeliver = !res.writableEnded && !res.destroyed;
  if ((!canDeliver && meta?.persistAfterDisconnect !== true) || res._relayReceiptPersisted) return;
  const requestId = meta?.route?.request_id || null;
  payload = {
    ...payload,
    grounding: meta?.route?.grounding || null,
    requestId,
    invocationId: meta?.route?.invocation_id || requestId,
    attemptId: meta?.route?.attempt_id || (requestId ? `${requestId}:attempt:1` : null),
    physical_attempt_count: Number.isSafeInteger(payload.physical_attempt_count) ? payload.physical_attempt_count : payload.model_invocation === false ? 0 : 1,
  };
  const classified = classifyRunFailure({
    provider: meta?.kind,
    prompt: meta?.prompt,
    stdout: payload.stdout,
    transportStdout: meta?.transportStdout,
    stderr: payload.stderr,
    exitCode: payload.exitCode,
    elapsedMs: meta?.startedAt ? Date.now() - meta.startedAt : 0,
    // classifyRunFailure's stopReason means "the supervisor stopped this run",
    // and it short-circuits on any value before its INTERNAL_TIMEOUT patterns
    // run. stop_reason also carries provider-derived reasons — the CLI's own
    // internal timeout — so passing it turned the exact case
    // lib/provider-failure.js was written for (gemini, exit 1, "timeout waiting
    // for response") into supervisor_provider_internal_timeout with
    // failUp:false, writing a ledger failureKind that blames the bridge for a
    // provider fault. Paths that know about the supervisor say so explicitly;
    // older payloads that only carry stop_reason set it for bridge stops only.
    stopReason: Object.prototype.hasOwnProperty.call(payload, 'supervisor_stop_reason')
      ? payload.supervisor_stop_reason
      : payload.stop_reason,
    modelFlagSent: !!meta?.route?.model_flag_sent,
  });
  if (classified.partialResult) {
    payload = {
      ...payload,
      stdout: '',
      failureClass: payload.failureClass || classified.kind,
      result_subtype: classified.resultSubtype || payload.result_subtype,
      output_detector: classified.outputDetector || null,
      dropped_out: true,
      partial_result: true,
      failure_sentinel: classified.failureSentinel,
      failure_sentinel_source: classified.failureSentinelSource,
      partial_diagnostic: cleanOutput(classified.partialDiagnostic),
      stop_reason: payload.failureClass ? payload.stop_reason
        : classified.kind === 'provider_refusal' ? 'provider_refusal' : 'provider_incomplete_response',
      stop_detail: payload.failureClass ? payload.stop_detail : classified.detail,
    };
  } else if (classified.kind === 'incomplete_response' && !payload.dropped_out) {
    payload = {
      ...payload,
      failureClass: 'incomplete_response',
      dropped_out: true,
      stop_reason: 'provider_incomplete_response',
      stop_detail: classified.detail,
    };
  }
  if (payload.grounding?.required && !payload.grounding.evidence && payload.stdout && payload.model_invocation !== false) {
    try {
      const audit = verifyReferencedPaths(payload.stdout, meta.cwd);
      payload.grounding_citations = audit;
      payload.audit_usability = { required: true, usable: audit.confidence === 'likely-fabricated' ? false
        : audit.confidence === 'ok' ? true : null, confidence: audit.confidence || 'unverifiable',
        reason: audit.note || null };
      if (audit.note) payload.grounding_warning = audit.note;
    } catch {
      payload.audit_usability = { required: true, usable: null, confidence: 'unverifiable', reason: 'citation verification unavailable' };
    }
  }
  // Usage ledger: every run — CLI, local Ollama, hosted adapter — exits
  // through here, so this single hook catches them all. Wrapped because
  // accounting must never be able to break a response.
  try {
    if (meta && meta.kind && typeof recordRunUsage === 'function') {
      const ok = payload.exitCode === 0 && !payload.dropped_out;
      // Keep the local stop as the accounting cause; independently accepted
      // vendor quota evidence can still protect the shared subscription seat.
      const localBudgetStop = payload.failureClass === 'token_budget' || payload.supervisor_stop_reason === 'token_budget';
      const acceptedQuota = payload.provider_api_error_status === 429
        && payload.quota_evidence?.source === 'claude_terminal_api_status';
      const failureKind = localBudgetStop ? 'token_budget' : receiptFailureKind({
        supervisorStopReason: payload.supervisor_stop_reason,
        failureClass: payload.failureClass,
        apiErrorStatus: payload.provider_api_error_status,
        rateLimited: payload.rate_limited,
        authFailed: payload.auth_failed,
        actionRequiredKind: payload.provider_action_required?.kind,
        classifiedKind: classified.kind,
      });
      const cooldownKind = localBudgetStop ? (acceptedQuota ? 'rate_limited' : null) : failureKind;
      const effectiveQuotaSeat = payload.route?.quota_seat || meta.route?.quota_seat
        || quotaSeatForProvider(meta.kind);
      if (failureKind === 'rate_limited') {
        const vendorQuota = normalizeQualitativeQuotaExhaustion(payload.quota_evidence) || parseGrokQuota429({
          provider: meta.kind,
          rateLimited: payload.rate_limited,
          failureClass: payload.failureClass,
          text: vendorEvidenceText({ stdout: payload.stdout, stderr: payload.stderr,
            includeStdout: true, supervisorStopReason: payload.supervisor_stop_reason }),
          model: payload.route?.resolved_model_identity || payload.model || null,
        });
        if (vendorQuota) {
          payload.vendor_quota = usageLedger.observeVendorQuota({
            ...vendorQuota,
            quotaSeat: effectiveQuotaSeat,
          });
        }
      }
      recordRunUsage({
        kind: meta.kind, route: payload.route || meta.route, usage: payload.usage,
        // Same precedence the vendor-quota parse above uses: the model the
        // provider says answered, then the one the route asked for.
        model: payload.route?.resolved_model_identity || payload.model || null,
        startedAt: meta.startedAt, ok, failureKind,
      });
      try {
        if (ok) {
          cooldowns.noteSuccess(effectiveQuotaSeat, { startedAt: meta.startedAt });
          // A model-scoped cooldown is keyed by provider rather than account.
          // A successful call through any linked account proves that model is
          // available again, while the account-specific clear above remains
          // isolated to the subscription that paid for this run.
          const providerCooldown = cooldowns.status(meta.kind);
          if (effectiveQuotaSeat !== meta.kind && providerCooldown.cooling
            && providerCooldown.scope === 'model') cooldowns.noteSuccess(meta.kind, { startedAt: meta.startedAt });
        }
        else if (cooldownKind) {
          // An explicitly model-scoped vendor observation must not cool every
          // model on the account. Generic 429/overload evidence has no narrower
          // scope, so it conservatively applies to the shared quota seat.
          const cooldownSeat = payload.vendor_quota?.scope === 'model' ? meta.kind : effectiveQuotaSeat;
          const cooldown = cooldowns.noteFailure(cooldownSeat, cooldownKind, {
            retryAfterSec: payload.vendor_quota?.kind === 'quota_exhausted' && payload.vendor_quota.reset.kind === 'provider_reset'
              ? payload.vendor_quota.reset.durationMs / 1000 : acceptedQuota
              ? parseRetryAfter(payload.provider_error_diagnostic || '')
              : parseRetryAfter(vendorEvidenceText({ stdout: payload.stdout, stderr: payload.stderr, includeStdout: true,
                supervisorStopReason: payload.supervisor_stop_reason }), payload.retry_after),
            scope: payload.vendor_quota?.scope === 'model' ? 'model' : 'account',
          });
          cooldownObservation = cooldown;
          if (cooldown?.until) {
            // Return the deadline actually committed by the shared cooldown
            // store. Workflow/task retry logic must not guess a shorter delay
            // and deliberately invoke a seat the router still considers cool.
            const activeQuota = usageLedger.activeVendorQuota(meta.kind,
              payload.route?.resolved_model_identity || payload.model || null, effectiveQuotaSeat);
            const vendorReset = activeQuota?.kind === 'quota_exhausted' ? Date.parse(activeQuota.reset.expiresAt) : NaN;
            payload.retry_at = Math.max(cooldown.until, Number.isFinite(vendorReset) ? vendorReset : 0);
            payload.retry_after = Math.max(1, Math.ceil((payload.retry_at - Date.now()) / 1000));
            payload.cooldown = {
              seat: cooldown.seat,
              until: cooldown.until,
              reason: cooldown.reason,
              source: cooldown.source,
              offences: cooldown.offences,
              scope: cooldown.scope,
              ...(cooldown.sourceReceiptId ? { sourceReceiptId: cooldown.sourceReceiptId } : {}),
            };
          }
        }
      } catch { /* cooldown bookkeeping must never break a response */ }
      try {
        const selectedAccountId = meta.accountId || payload.route?.account || meta.route?.account || null;
        if (selectedAccountId) {
          const changed = ok
            ? providerAccounts.clearAccountAuthFailure(DATA_DIR, meta.kind, selectedAccountId)
            : payload.auth_failed === true
              ? providerAccounts.noteAccountAuthFailure(
                  DATA_DIR, meta.kind, selectedAccountId, loadConfig()[meta.kind] || {},
                )
              : null;
          if (changed) invalidateAccountRegistry({ healthOnly: true });
          if (selectedAccountId === providerAccounts.DEFAULT_ACCOUNT_ID) {
            if (ok) updateDefaultAccountRuntimeAuth(meta.kind, true);
            else if (payload.auth_failed === true) updateDefaultAccountRuntimeAuth(meta.kind, false);
          }
        }
      } catch { /* account health bookkeeping must never break a response */ }
    }
  } catch { /* ignored on purpose */ }
  try {
    const receipt = appendBridgeProviderReceipt({ ...meta, payload, cooldownAuthorityChanged: cooldownObservation?.authorityChanged === true });
    res._relayReceiptPersisted = receipt.receiptId;
    if (cooldownObservation) {
      cooldowns.attachReceipt(cooldownObservation, receipt.receiptId);
      if (payload.cooldown) payload.cooldown = receipt.cooldown;
    }
    if (canDeliver) res.json({ ...payload, receiptId: receipt.receiptId, receiptPersisted: true });
    return payload;
  } catch (error) {
    if (canDeliver) res.json({ ...payload, receiptId: `rcpt_unpersisted_${Date.now().toString(36)}`, receiptPersisted: false, receiptPersistenceError: error.message });
    return payload;
  }
}

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

// Build a child-process environment that also sees user-level CLI installs.
// This covers npm shims, Antigravity's LocalAppData directory, and Python/uv
// console scripts under ~/.local/bin even when the long-lived server inherited
// PATH before a provider was installed.
// Resolve relative script paths in a CLI slot ("tools/pplx.js") to absolute
// paths under the bridge install dir. Without this, the script path gets
// looked up relative to the spawn cwd (which is the user's home dir), so
// `node tools/pplx.js` fails with `Cannot find module 'C:\\Users\\you\\tools\\pplx.js'`.
function resolveSlot(slot) {
  if (!Array.isArray(slot)) return slot;
  return slot.map((arg, i) => {
    if (i === 0 || typeof arg !== 'string') return arg;       // command itself / non-strings: leave alone
    if (path.isAbsolute(arg)) return arg;                      // already absolute
    if (!arg.includes('/') && !arg.includes('\\')) return arg; // just a flag, no path
    const candidate = path.join(ROOT, arg);
    return fs.existsSync(candidate) ? candidate : arg;
  });
}


function buildEnv(extras = {}, stripNames = []) {
  const env = { ...process.env, ...extras };
  const stripped = new Set([...(stripNames || []),
    'RELAYBRIDGE_ANTHROPIC_CREDIT_API_KEY', 'RELAYBRIDGE_OPENAI_CREDIT_API_KEY',
  ].map((name) => String(name).toUpperCase()));
  for (const key of Object.keys(env)) {
    if (stripped.has(key.toUpperCase())) delete env[key];
  }
  if (process.platform === 'win32') {
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'Path';
    const cur = env[pathKey] || '';
    const candidates = [
      path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin'),
      path.join(process.env.LOCALAPPDATA || '', 'cursor-agent'),
      path.join(USER_HOME, '.local', 'bin'),
      path.join(USER_HOME, '.cursor', 'bin'),
      path.join(process.env.APPDATA || '', 'npm'),
      path.join(process.env.LOCALAPPDATA || '', 'npm'),
      path.join(process.env.LOCALAPPDATA || '', 'RelayBridge', 'tools', 'perplexity-web-mcp', '.venv', 'Scripts'),
    ].filter((p) => p && fs.existsSync(p));
    const preferred = new Set(candidates.map((p) => p.toLowerCase()));
    const remaining = cur.split(';').filter((p) => p && !preferred.has(p.toLowerCase()));
    env[pathKey] = [...candidates, ...remaining].join(';');
  } else {
    // The comment above promised ~/.local/bin coverage while the whole
    // candidate block sat inside the win32 branch — including the POSIX-only
    // ~/.local/bin entry, which is what gives away that the guard is the bug.
    // On POSIX buildEnv returned the inherited PATH untouched, so a bridge
    // started without a login shell (a systemd unit, an MCP stdio launcher, a
    // desktop entry) hands every provider spawn, probe and PTY session a PATH
    // with no user-level npm/pip prefix on it: the dashboard reports every
    // seat "not installed" while the same commands work in the operator's own
    // shell. lib/platform.js dodges this with `bash -lc`, but no provider
    // spawn in this file goes through buildExecSpawn.
    const cur = env.PATH || '';
    const candidates = [
      path.join(USER_HOME, '.local', 'bin'),
      path.join(USER_HOME, '.npm-global', 'bin'),
      path.join(USER_HOME, '.cargo', 'bin'),
      path.join(USER_HOME, '.cursor', 'bin'),
      path.join(USER_HOME, 'bin'),
    ].filter((p) => p && fs.existsSync(p));
    const preferred = new Set(candidates);
    const remaining = cur.split(path.delimiter).filter((p) => p && !preferred.has(p));
    env.PATH = [...candidates, ...remaining].join(path.delimiter);
  }
  return env;
}

function normalizeEnvOverrides(raw, fieldName = 'oneshot_env') {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`${fieldName} must be an object of string environment values`);
  }
  const normalized = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key || key.includes('=') || key.includes('\0')) {
      throw new TypeError(`${fieldName} contains an invalid environment name`);
    }
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new TypeError(`${fieldName}.${key} must be a NUL-free string`);
    }
    normalized[key] = value;
  }
  return normalized;
}

// Windows interop binaries are executable-by-mode on WSL, so a naive POSIX PATH
// walk happily "finds" them. Opt back in with RELAYBRIDGE_ALLOW_WIN_INTEROP=1.
const ALLOW_WIN_INTEROP = /^(1|true|yes)$/i.test(String(process.env.RELAYBRIDGE_ALLOW_WIN_INTEROP || ''));
const WIN_EXEC_SUFFIX = /\.(exe|cmd|bat|ps1|com)$/i;

// Like resolveExecutable, but also reports what it deliberately walked past, so
// the dashboard can say WHY a seemingly-installed CLI is not on offer.
// A full PATH miss costs one statSync per PATH entry, and on WSL most of the
// inherited entries are 9p mounts under /mnt: ~90ms per miss here, against
// 0.015ms for a hit. /api/diag does one lookup per seat before it starts
// probing and the dashboard calls /api/diag from six places, so a sweep of
// mostly-not-installed seats spends seconds walking the same directories.
// Memoize on (command, PATH) for a short window — long enough to collapse a
// dashboard refresh burst, short enough that a CLI installed by hand outside
// the bridge appears on the next sweep. /api/install clears it outright.
const EXECUTABLE_CACHE_TTL_MS = 15000;
const executableCache = new Map();
function resolveExecutableInfo(command, env = buildEnv()) {
  // Key on the PATH the lookup will actually walk. Resolved the same
  // case-insensitive way as the walk itself: on Windows a spread of
  // process.env keeps the original casing ('Path'), and a plain-object read of
  // the wrong case would key every env to the same empty string.
  const pathKey = Object.keys(env || {}).find((k) => k.toUpperCase() === 'PATH') || 'Path';
  const cacheKey = `${command}\u0000${(env && env[pathKey]) || ''}`;
  const cached = executableCache.get(cacheKey);
  const now = Date.now();
  if (cached && cached.expires > now) return cached.value;
  const value = resolveExecutableInfoUncached(command, env);
  if (executableCache.size > 256) {
    for (const [key, entry] of executableCache) if (entry.expires <= now) executableCache.delete(key);
  }
  executableCache.set(cacheKey, { value, expires: now + EXECUTABLE_CACHE_TTL_MS });
  return value;
}

function resolveExecutableInfoUncached(command, env) {
  const none = { resolved: command, interopSkipped: [] };
  if (!command) return none;
  if (path.isAbsolute(command)) return { resolved: command, interopSkipped: [] };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'Path';
  // POSIX: no PATHEXT and no case-folding — walk PATH and take the first entry
  // that is a file with an execute bit. Returning `command` unchanged here (the
  // old non-win32 early return) made seat discovery's `resolved !== binary`
  // test permanently false, so every CLI reported "not installed" on Linux.
  if (process.platform !== 'win32') {
    if (command.includes('/')) return { resolved: command, interopSkipped: [] };
    // A .exe/.cmd name cannot be a native POSIX seat. On WSL it resolves
    // through /mnt interop and launches a Win32 process that cannot chdir into
    // the POSIX workspace; on plain Linux it never resolves at all.
    const namedWindowsBinary = !ALLOW_WIN_INTEROP && WIN_EXEC_SUFFIX.test(command);
    const interopSkipped = [];
    for (const dir of String(env[pathKey] || '').split(path.delimiter).filter(Boolean)) {
      const candidate = path.join(dir, command);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile() || !(st.mode & 0o111)) continue;
        // /mnt is the Windows filesystem reached over 9p. Everything there is
        // mode 777, so the execute bit proves nothing, and the Windows npm
        // prefix on the inherited PATH shadows real Linux installs.
        const isInterop = !ALLOW_WIN_INTEROP && candidate.startsWith('/mnt/');
        if (isInterop || namedWindowsBinary) { interopSkipped.push(candidate); continue; }
        return { resolved: candidate, interopSkipped };
      } catch {}
    }
    return { resolved: command, interopSkipped };
  }
  return { resolved: resolveExecutableWin32(command, env, pathKey), interopSkipped: [] };
}

function resolveExecutable(command, env = buildEnv()) {
  return resolveExecutableInfo(command, env).resolved;
}

function resolveExecutableWin32(command, env, pathKey) {
  const dirs = String(env[pathKey] || '').split(';').filter(Boolean);
  const hasExt = !!path.extname(command);
  const pathExt = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const names = hasExt ? [command] : pathExt.map((ext) => command + ext.toLowerCase());
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch {}
    }
  }
  return command;
}

function qualifiedProviderLaunch(file, args, env) {
  const launch = resolveWindowsLaunch({ file, args, env });
  if (launch.mode === 'unsupported') {
    throw Object.assign(new Error(launch.reason), {
      code: launch.code,
      validation: { code: launch.code, field: 'provider', reason: launch.reason },
    });
  }
  return { ...launch, env: { ...env, ...launch.envPatch } };
}

// Strip terminal noise from a CLI's captured output so Collab Mode shows clean
// chat text instead of raw escape codes and tool chatter. Removes ANSI color /
// cursor sequences, OSC sequences, lone carriage returns, and the Windows
// taskkill lines that agentic CLIs (e.g. Codex in exec mode) emit when they
// clean up child processes.
function cleanOutput(s) {
  if (!s) return '';
  let t = String(s);
  t = t.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');        // CSI (colors, cursor)
  t = t.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ''); // OSC
  t = t.replace(/\x1b[=>]/g, '');                          // misc escapes
  t = t.replace(/\r(?!\n)/g, '');                          // lone CR
  t = t.split('\n').filter((line) =>
    !/^\s*SUCCESS: The process with PID \d+/i.test(line) &&
    !/^\s*INFO:\s+(No tasks|sent a termination)/i.test(line)
  ).join('\n');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

function nonnegativeUsageNumber(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value : null;
}

function nonnegativeCostNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value : null;
}

function safeTokenSum(values) {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

function estimateTokenCount(text) {
  const chars = String(text || '').length;
  return chars ? Math.ceil(chars / 4) : 0;
}

// Claude Code's JSON result contains the subscription session's complete usage,
// including cache reads/creation and helper-model calls.  Counting only the
// top-level input/output pair can understate a real call by tens of thousands
// of tokens, so prefer the per-model census when it is present and retain the
// cache dimensions separately. Thinking tokens are a subset of output tokens
// and are never added to total_tokens a second time.
function normalizeClaudeJsonUsage(document) {
  const rows = [];
  let modelUsageComplete = true;
  if (document?.modelUsage && typeof document.modelUsage === 'object' && !Array.isArray(document.modelUsage)) {
    for (const [model, value] of Object.entries(document.modelUsage)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        modelUsageComplete = false;
        continue;
      }
      const inputTokens = nonnegativeUsageNumber(value.inputTokens ?? value.input_tokens);
      const outputTokens = nonnegativeUsageNumber(value.outputTokens ?? value.output_tokens);
      const cacheReadTokens = nonnegativeUsageNumber(value.cacheReadInputTokens ?? value.cache_read_input_tokens);
      const cacheCreationTokens = nonnegativeUsageNumber(value.cacheCreationInputTokens ?? value.cache_creation_input_tokens);
      if ([inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens]
        .some((tokenCount) => tokenCount === null)) {
        modelUsageComplete = false;
        continue;
      }
      const canonicalModel = typeof value.canonicalModel === 'string'
        ? value.canonicalModel.trim() : '';
      const modelKey = String(model).trim();
      const modelName = canonicalModel || modelKey;
      if (!modelName) {
        modelUsageComplete = false;
        continue;
      }
      rows.push({
        model: modelName.slice(0, 160),
        provider: typeof value.provider === 'string' ? value.provider.trim().slice(0, 80) : '',
        input_tokens: inputTokens ?? 0,
        output_tokens: outputTokens ?? 0,
        cache_read_input_tokens: cacheReadTokens ?? 0,
        cache_creation_input_tokens: cacheCreationTokens ?? 0,
        cost_usd: nonnegativeCostNumber(value.costUSD ?? value.cost_usd),
      });
    }
  }
  const top = document?.usage && typeof document.usage === 'object' && !Array.isArray(document.usage)
    ? document.usage : {};
  const sum = (name) => safeTokenSum(rows.map((row) => row[name]));
  let fromModels = modelUsageComplete && rows.length > 0;
  const modelTotals = fromModels ? {
    input: sum('input_tokens'),
    output: sum('output_tokens'),
    cacheRead: sum('cache_read_input_tokens'),
    cacheCreation: sum('cache_creation_input_tokens'),
  } : null;
  if (fromModels && Object.values(modelTotals).some((value) => value === null)) fromModels = false;
  const topHas = (name) => Object.prototype.hasOwnProperty.call(top, name);
  const inputTokens = fromModels ? modelTotals.input : nonnegativeUsageNumber(top.input_tokens);
  const outputTokens = fromModels ? modelTotals.output : nonnegativeUsageNumber(top.output_tokens);
  const cacheReadTokens = fromModels ? modelTotals.cacheRead
    : topHas('cache_read_input_tokens') ? nonnegativeUsageNumber(top.cache_read_input_tokens) : 0;
  const cacheCreationTokens = fromModels ? modelTotals.cacheCreation
    : topHas('cache_creation_input_tokens') ? nonnegativeUsageNumber(top.cache_creation_input_tokens) : 0;
  if (!fromModels && (inputTokens === null || outputTokens === null
    || cacheReadTokens === null || cacheCreationTokens === null)) return null;
  const thinkingCandidate = nonnegativeUsageNumber(top.output_tokens_details?.thinking_tokens);
  const thinkingLimit = topHas('output_tokens')
    ? nonnegativeUsageNumber(top.output_tokens) : outputTokens;
  const thinkingTokens = thinkingCandidate !== null
    && thinkingLimit !== null && thinkingCandidate <= thinkingLimit ? thinkingCandidate : null;
  const known = [inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens]
    .some((value) => value !== null);
  if (!known) return null;
  const totalTokens = safeTokenSum([
    inputTokens || 0,
    outputTokens || 0,
    cacheReadTokens || 0,
    cacheCreationTokens || 0,
  ]);
  if (totalTokens === null) return null;
  const modelCostsComplete = fromModels && rows.every((row) => row.cost_usd !== null);
  const providerCost = nonnegativeCostNumber(document?.total_cost_usd) !== null
    ? nonnegativeCostNumber(document.total_cost_usd)
    : modelCostsComplete
      ? nonnegativeCostNumber(rows.reduce((total, row) => total + Number(row.cost_usd || 0), 0))
      : null;
  return {
    input_tokens: inputTokens ?? 0,
    output_tokens: outputTokens ?? 0,
    cache_read_input_tokens: cacheReadTokens ?? 0,
    cache_creation_input_tokens: cacheCreationTokens ?? 0,
    total_tokens: totalTokens,
    thinking_tokens: thinkingTokens,
    cost_usd: providerCost,
    token_source: 'provider_reported',
    model_usage: fromModels
      ? rows.map((row) => ({ ...row, cost_usd: modelCostsComplete ? row.cost_usd : null }))
      : [],
  };
}

// Incremental Claude stream-json usage is authoritative when attached to a
// uniquely identified assistant message. Aggregate each message exactly once;
// the terminal result, when present, replaces the aggregate with the CLI's
// complete model census. Other providers remain explicitly terminal-only or
// unavailable rather than being policed with character-count guesses.
function createProviderUsageObserver(parserName, supervisor, { onTerminal = null, onEvent = null } = {}) {
  if (parserName !== 'claude_json') {
    return { record(chunk) { return String(chunk || '').length; }, flush() {} };
  }
  let partial = '';
  const seen = new Set();
  const cumulative = {
    input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0, total_tokens: 0, turns: 0,
  };
  // G5 follow-up (Refs #133): flush() is only ever called once, from
  // settleFromClose, and both providerExited call sites now call
  // supervisor.markExited() before consume()/flush() can run, which sets a
  // sticky RunSupervisor#exited flag. evaluate() itself now defaults latch
  // to false whenever that flag is set, so these calls no longer need to
  // thread a latch option explicitly -- record() during mid-stream 'data'
  // handling (process still alive, exited not yet set) keeps latching as
  // before, and anything reached after markExited() (flush(), or a
  // late-arriving 'data' event) never does.
  const consume = (line) => {
    if (supervisor.evaluate().action === 'kill') return false;
    let event;
    try { event = JSON.parse(line); } catch { return true; }
    if (onEvent) onEvent(event);
    if (event?.type === 'result') {
      const usage = normalizeClaudeJsonUsage(event);
      const turns = nonnegativeUsageNumber(event.num_turns);
      if (usage) supervisor.recordProviderUsage({ ...usage, turns }, { phase: 'terminal' });
      else if (turns !== null) supervisor.recordProviderUsage({ turns }, { phase: 'terminal' });
      if (typeof onTerminal === 'function'
          && !parseConfiguredOneShotOutput({ oneshot_output_parser: 'claude_json' }, line).parseError) {
        onTerminal(event);
      }
      return supervisor.evaluate().action !== 'kill';
    }
    if (event?.type !== 'assistant' || !event.message || typeof event.message !== 'object') return true;
    const id = typeof event.message.id === 'string' ? event.message.id.trim() : '';
    if (!id || seen.has(id)) return true;
    const usage = event.message.usage;
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return true;
    const values = {
      input_tokens: nonnegativeUsageNumber(usage.input_tokens),
      output_tokens: nonnegativeUsageNumber(usage.output_tokens),
      cache_read_input_tokens: nonnegativeUsageNumber(usage.cache_read_input_tokens ?? 0),
      cache_creation_input_tokens: nonnegativeUsageNumber(usage.cache_creation_input_tokens ?? 0),
    };
    if (Object.values(values).some((value) => value === null)) return true;
    const total = safeTokenSum(Object.values(values));
    if (total === null) return true;
    seen.add(id);
    for (const [key, value] of Object.entries(values)) cumulative[key] += value;
    cumulative.total_tokens += total;
    cumulative.turns += 1;
    supervisor.recordProviderUsage(cumulative, { phase: 'incremental' });
    return supervisor.evaluate().action !== 'kill';
  };
  return {
    record(chunk) {
      const text = String(chunk || '');
      const priorPartialLength = partial.length;
      const combined = partial + text;
      const separator = /\r?\n/g;
      let lineStart = 0;
      let match;
      while ((match = separator.exec(combined)) !== null) {
        const line = combined.slice(lineStart, match.index);
        lineStart = separator.lastIndex;
        if (consume(line) === false) {
          partial = '';
          return Math.max(0, Math.min(text.length, lineStart - priorPartialLength));
        }
      }
      partial = combined.slice(lineStart);
      return text.length;
    },
    flush() {
      if (partial.trim() && supervisor.evaluate().action !== 'kill') consume(partial);
      partial = '';
    },
  };
}

const CLAUDE_RETRY_ERROR_CATEGORIES = new Set([
  'authentication_failed',
  'oauth_org_not_allowed',
  'billing_error',
  'rate_limit',
  'overloaded',
  'invalid_request',
  'model_not_found',
  'server_error',
  'max_output_tokens',
  'unknown',
]);

const CLAUDE_TERMINAL_REASONS = new Set([
  'completed', 'max_turns', 'tool_deferred', 'aborted_streaming', 'aborted_tools',
  'hook_stopped', 'stop_hook_prevented', 'blocking_limit', 'rapid_refill_breaker',
  'prompt_too_long', 'image_error', 'model_error',
  // Claude Code 2.1.229 expanded TerminalReason beyond the currently
  // published SDK reference. Keep this census explicit and fail closed on
  // unknown future values, but accept the values emitted by the installed
  // subscription CLI so a valid result does not lose usage/error telemetry.
  'malformed_tool_use_exhausted', 'budget_exhausted',
  'structured_output_retry_exhausted', 'api_error', 'background_requested',
  'turn_setup_failed', 'tool_deferred_unavailable',
]);
const CLAUDE_PARTIAL_DIAGNOSTIC_MAX_CHARS = 12000;

function extractClaudeAssistantDiagnostic(events, maxChars = CLAUDE_PARTIAL_DIAGNOSTIC_MAX_CHARS) {
  const messages = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'assistant' || !event.message || typeof event.message !== 'object') continue;
    const id = typeof event.message.id === 'string' ? event.message.id.trim() : '';
    if (!id || !Array.isArray(event.message.content)) continue;
    const text = event.message.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    const cleaned = redactCheckpointSecrets(cleanOutput(text));
    if (!messages.has(id)) {
      messages.set(id, { text: cleaned, conflicted: false });
      continue;
    }
    const state = messages.get(id);
    if (state.conflicted || !cleaned) continue;
    const previous = state.text;
    // With --include-partial-messages Claude can emit the same message ID first
    // with no text and later with the cumulative text. Accept only monotonic
    // extensions; contradictory duplicate records remain ignored fail-closed.
    if (!previous || (cleaned.length > previous.length && cleaned.startsWith(previous))) {
      state.text = cleaned;
    } else if (previous !== cleaned && !previous.startsWith(cleaned)) state.conflicted = true;
  }
  const chunks = [...messages.values()]
    .filter((state) => !state.conflicted && state.text)
    .map((state) => state.text);
  const diagnostic = redactCheckpointSecrets(cleanOutput(chunks.join('\n\n')));
  if (!diagnostic || diagnostic.length <= maxChars) {
    return { text: diagnostic, truncated: false, originalChars: diagnostic.length };
  }
  return {
    text: diagnostic.slice(-maxChars),
    truncated: true,
    originalChars: diagnostic.length,
  };
}

function normalizeClaudeRetryEvents(events) {
  const retained = [];
  const seenIds = new Set();
  let totalEvents = 0;
  let invalidEvents = 0;
  let duplicateEvents = 0;
  let validCount = 0;
  let delayTotalMs = 0;
  let delayOverflow = false;
  let maxAttempt = 0;
  let declaredMaxRetries = 0;
  const byError = {};
  const byStatus = {};
  for (const event of events) {
    if (!event || event.type !== 'system' || event.subtype !== 'api_retry') continue;
    totalEvents += 1;
    const eventId = typeof event.uuid === 'string' ? event.uuid.trim().slice(0, 200) : '';
    if (!eventId) {
      invalidEvents += 1;
      continue;
    }
    if (seenIds.has(eventId)) {
      duplicateEvents += 1;
      continue;
    }
    seenIds.add(eventId);
    const attempt = nonnegativeUsageNumber(event.attempt);
    const maxRetries = nonnegativeUsageNumber(event.max_retries);
    const retryDelayMs = nonnegativeUsageNumber(event.retry_delay_ms);
    if (attempt === null || attempt < 1 || maxRetries === null || retryDelayMs === null) {
      invalidEvents += 1;
      continue;
    }
    const statusAbsent = event.error_status === null || event.error_status === undefined;
    const status = statusAbsent ? null : nonnegativeUsageNumber(event.error_status);
    if (!statusAbsent && (status === null || status < 100 || status > 599)) {
      invalidEvents += 1;
      continue;
    }
    const errorStatus = status;
    const rawCategory = typeof event.error === 'string' ? event.error.trim().toLowerCase() : '';
    const errorCategory = CLAUDE_RETRY_ERROR_CATEGORIES.has(rawCategory) ? rawCategory : 'unknown';
    const normalized = {
      event_id_hash: crypto.createHash('sha256').update(eventId).digest('hex'),
      attempt,
      max_retries: maxRetries,
      retry_delay_ms: retryDelayMs,
      error_status: errorStatus,
      error: errorCategory,
    };
    validCount += 1;
    const nextDelay = delayTotalMs + retryDelayMs;
    if (!Number.isSafeInteger(nextDelay)) delayOverflow = true;
    else if (!delayOverflow) delayTotalMs = nextDelay;
    maxAttempt = Math.max(maxAttempt, attempt);
    declaredMaxRetries = Math.max(declaredMaxRetries, maxRetries);
    byError[errorCategory] = (byError[errorCategory] || 0) + 1;
    const statusKey = errorStatus === null ? 'none' : String(errorStatus);
    byStatus[statusKey] = (byStatus[statusKey] || 0) + 1;
    if (retained.length < 256) retained.push(normalized);
  }
  return {
    count: validCount,
    total_delay_ms: delayOverflow ? null : delayTotalMs,
    max_attempt: maxAttempt,
    declared_max_retries: declaredMaxRetries,
    by_error: Object.fromEntries(Object.entries(byError).sort(([a], [b]) => a.localeCompare(b))),
    by_status: Object.fromEntries(Object.entries(byStatus).sort(([a], [b]) => a.localeCompare(b))),
    events: retained,
    truncated: validCount > retained.length,
    observed_events: totalEvents,
    invalid_events: invalidEvents,
    duplicate_events: duplicateEvents,
  };
}

function claudeResultFailureClass(subtype) {
  if (subtype === 'error_max_budget_usd') return 'budget';
  if (subtype === 'error_max_turns') return 'max_turns';
  if (subtype === 'error_max_structured_output_retries') return 'structured_output_retry_exhausted';
  if (subtype === 'error_during_execution') return 'provider_error';
  return /^error_/.test(subtype) ? 'provider_error' : null;
}

function claudeTerminalReasonFailureClass(reason) {
  if (!reason || reason === 'completed') return null;
  if (reason === 'rapid_refill_breaker') return 'context_refill_breaker';
  if (reason === 'budget_exhausted') return 'budget';
  if (reason === 'image_error' || reason === 'model_error') return 'provider_error';
  return reason;
}

function claudeApiStatusFailureClass(status, diagnostic = '') {
  return status === null ? null : classifyProviderHttpFailure(status, diagnostic);
}

function normalizeClaudeResultString(value, maxChars = 128) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maxChars) : null;
}

function normalizeClaudeResultErrors(value) {
  if (!Array.isArray(value)) {
    return { retained: [], count: 0, observed: 0, invalid: 0, truncated: false };
  }
  const retained = [];
  let retainedChars = 0;
  let count = 0;
  let invalid = 0;
  let clipped = false;
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) {
      invalid += 1;
      continue;
    }
    const raw = item.trim();
    if (raw.length > 1000) clipped = true;
    const normalized = raw.slice(0, 1000);
    count += 1;
    const remaining = 4000 - retainedChars;
    if (remaining <= 0 || retained.length >= 20) continue;
    const retainedError = normalized.slice(0, remaining);
    if (retainedError.length < normalized.length) clipped = true;
    retained.push(retainedError);
    retainedChars += retainedError.length;
  }
  return {
    retained,
    count,
    observed: value.length,
    invalid,
    truncated: clipped || count > retained.length,
  };
}

function normalizeClaudePermissionDenials(value) {
  if (!Array.isArray(value)) {
    return { retained: [], count: 0, observed: 0, invalid: 0, truncated: false, byTool: {} };
  }
  const retained = [];
  const byTool = Object.create(null);
  let count = 0;
  let invalid = 0;
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid += 1;
      continue;
    }
    const toolName = normalizeClaudeResultString(item.tool_name, 160);
    const toolUseId = normalizeClaudeResultString(item.tool_use_id, 200);
    if (!toolName || !toolUseId) {
      invalid += 1;
      continue;
    }
    count += 1;
    byTool[toolName] = (byTool[toolName] || 0) + 1;
    if (retained.length < 256) {
      retained.push({
        tool_name: toolName,
        tool_use_id_hash: crypto.createHash('sha256').update(toolUseId).digest('hex'),
      });
    }
  }
  return {
    retained,
    count,
    observed: value.length,
    invalid,
    truncated: count > retained.length,
    byTool: Object.fromEntries(Object.entries(byTool).sort(([left], [right]) => left.localeCompare(right))),
  };
}

function claudeStopReasonFailureClass(stopReason) {
  if (stopReason === 'max_tokens') return 'max_tokens';
  if (stopReason === 'refusal') return 'refusal';
  if (stopReason === 'tool_deferred') return 'tool_deferred';
  return null;
}

const PROVIDER_INTERNAL_TIMEOUT_PATTERNS = [
  /\btimeout waiting for (?:a )?response\b/i,
  /\btimed out waiting for (?:a )?response\b/i,
  /\brequest timed out\b/i,
  /\bdeadline exceeded\b/i,
  /\betimedout\b/i,
];

function hasProviderInternalTimeoutDiagnostic(value) {
  const diagnostic = String(value || '');
  return PROVIDER_INTERNAL_TIMEOUT_PATTERNS.some((pattern) => pattern.test(diagnostic));
}

function parseConfiguredOneShotOutput(entry, rawOutput, { ignoreTerminalResult = false, stderr = '', exitCode = null } = {}) {
  const parser = String(entry?.oneshot_output_parser || 'text');
  if (parser === 'grok_json' || parser === 'gemini_cli_json') {
    const parsed = parseNativeProviderOutput(parser, rawOutput, { ignoreTerminalResult, stderr, exitCode });
    return { ...parsed, output:cleanOutput(parsed.output), retries:normalizeClaudeRetryEvents([]),
      permissionDenials:normalizeClaudePermissionDenials([]) };
  }
  if (parser === 'codex_json') {
    return { ...parseCodexOutput(rawOutput, { ignoreTerminalResult, exitCode }),
      retries: normalizeClaudeRetryEvents([]), permissionDenials: normalizeClaudePermissionDenials([]) };
  }
  if (parser === 'text') {
    return {
      output: cleanOutput(rawOutput), usage: null, isError: false,
      resultSubtype: null, failureClass: null, retries: normalizeClaudeRetryEvents([]),
      diagnostic: '', errorCount: 0, providerStopReason: null,
      errorObserved: 0, errorInvalid: 0, errorDiagnosticTruncated: false,
      terminalReason: null, apiErrorStatus: null,
      permissionDenials: normalizeClaudePermissionDenials([]),
      numTurns: null, providerDurationMs: null, providerApiDurationMs: null,
      resultSchemaDisagreement: false,
      parseError: null,
    };
  }
  if (parser !== 'claude_json') {
    return {
      output: '', usage: null, isError: true,
      resultSubtype: null, failureClass: 'provider_error', retries: normalizeClaudeRetryEvents([]),
      diagnostic: '', errorCount: 0, providerStopReason: null,
      errorObserved: 0, errorInvalid: 0, errorDiagnosticTruncated: false,
      terminalReason: null, apiErrorStatus: null,
      permissionDenials: normalizeClaudePermissionDenials([]),
      numTurns: null, providerDurationMs: null, providerApiDurationMs: null,
      resultSchemaDisagreement: false,
      partialDiagnostic: '', partialDiagnosticTruncated: false,
      parseError: `unsupported oneshot output parser: ${parser}`,
    };
  }
  let events = [];
  let document = null;
  try {
    const text = String(rawOutput || '').trim();
    try {
      document = JSON.parse(text);
      events = document && typeof document === 'object' && !Array.isArray(document) ? [document] : [];
    } catch {
      events = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        .map((line) => {
          try { return JSON.parse(line); } catch { return null; }
        }).filter((value) => value && typeof value === 'object' && !Array.isArray(value));
      document = [...events].reverse().find((value) => value.type === 'result') || null;
    }
    // rawOutput is already the supervisor's accepted semantic prefix. A valid
    // terminal document may itself trigger the budget stop; retain its usage
    // and API status while suppressing its answer. Post-cutoff documents never
    // enter this parser, even when they share a transport chunk with the stop.
    if (!document || typeof document !== 'object' || Array.isArray(document)) throw new Error('result is not an object');
    if (document.type !== 'result') throw new Error('document type is not result');
    // A finalization message can queue another turn after an earlier result.
    // That result no longer describes the accepted semantic prefix. Treat it
    // as incomplete, preserving the newer observer usage/checkpoint instead
    // of overwriting them (or quota/duration provenance) at close/disconnect.
    if (events.slice(events.lastIndexOf(document) + 1).some((event) => event.type === 'assistant')) {
      throw new Error('result precedes newer assistant output');
    }
    const subtype = (normalizeClaudeResultString(document.subtype) || '').toLowerCase();
    if (subtype !== 'success' && !/^error_/.test(subtype)) throw new Error('result subtype is unsupported');
    if (typeof document.is_error !== 'boolean') throw new Error('result is_error is not boolean');
    const subtypeIndicatesError = /^error_/.test(subtype);
    const resultSchemaDisagreement = document.is_error !== subtypeIndicatesError;
    const providerStopReason = (normalizeClaudeResultString(document.stop_reason) || '').toLowerCase() || null;
    const terminalReasonRaw = (normalizeClaudeResultString(document.terminal_reason) || '').toLowerCase() || null;
    if (terminalReasonRaw && !CLAUDE_TERMINAL_REASONS.has(terminalReasonRaw)) {
      throw new Error('result terminal_reason is unsupported');
    }
    const apiStatusAbsent = document.api_error_status === null || document.api_error_status === undefined;
    const apiErrorStatus = apiStatusAbsent ? null : nonnegativeUsageNumber(document.api_error_status);
    if (!apiStatusAbsent && (apiErrorStatus === null || apiErrorStatus < 100 || apiErrorStatus > 599)) {
      throw new Error('result api_error_status is invalid');
    }
    // Claude CLI versions have emitted terminal result documents where
    // `subtype` and `is_error` disagree. Treat either error signal as
    // authoritative and never expose result content unless both fields form
    // the canonical success pair. The disagreement remains observable rather
    // than turning the entire document into a parse failure that discards
    // provider-reported usage, errors, and retry events.
    const isError = subtypeIndicatesError || document.is_error === true;
    const errors = normalizeClaudeResultErrors(document.errors);
    const permissionDenials = normalizeClaudePermissionDenials(document.permission_denials);
    const partial = ignoreTerminalResult ? extractClaudeAssistantDiagnostic(events) : null;
    return {
      output: cleanOutput(!ignoreTerminalResult && !isError && typeof document.result === 'string' ? document.result : ''),
      usage: normalizeClaudeJsonUsage(document),
      isError,
      resultSubtype: subtype || null,
      failureClass: subtype === 'error_max_budget_usd' ? 'budget'
        : claudeApiStatusFailureClass(apiErrorStatus, errors.retained.join('\n'))
        || claudeStopReasonFailureClass(providerStopReason)
        || claudeTerminalReasonFailureClass(terminalReasonRaw)
        || claudeResultFailureClass(subtype)
        || (isError ? 'provider_error' : null),
      retries: normalizeClaudeRetryEvents(events),
      diagnostic: cleanOutput(errors.retained.join('\n')),
      errorCount: errors.count,
      errorObserved: errors.observed,
      errorInvalid: errors.invalid,
      errorDiagnosticTruncated: errors.truncated,
      providerStopReason,
      terminalReason: terminalReasonRaw,
      apiErrorStatus,
      permissionDenials,
      numTurns: nonnegativeUsageNumber(document.num_turns),
      providerDurationMs: nonnegativeUsageNumber(document.duration_ms),
      providerApiDurationMs: nonnegativeUsageNumber(document.duration_api_ms),
      resultSchemaDisagreement,
      partialDiagnostic: partial?.text || '', partialDiagnosticTruncated: partial?.truncated === true,
      partialCheckpoint: ignoreTerminalResult ? extractClaudeAssistantCheckpoint(events) : null,
      parseError: null,
      // Only a clean success (no typed or subtype-signalled error) blocks the
      // prose heuristic below. A valid document that is itself a real error
      // (error_during_execution, etc.) with no numeric api_error_status still
      // needs errors[]/diagnostic text as its only rate-limit evidence, same
      // as before the check-in change.
      terminalDocumentFound: !isError,
      terminalEnvelopePresent: true,
    };
  } catch (error) {
    const partial = extractClaudeAssistantDiagnostic(events);
    const checkpoint = extractClaudeAssistantCheckpoint(events);
    return {
      output: '', usage: null, isError: true,
      resultSubtype: null, failureClass: 'provider_error',
      diagnostic: '', errorCount: 0, providerStopReason: null,
      // A result document was present but had a malformed/unsupported field
      // (bad subtype, non-numeric api_error_status, etc). That still counts
      // as a typed terminal artifact: stderr/text prose must not be used to
      // recolor it as a rate limit. Only a genuine crash with no result
      // document at all (document === null) falls back to prose evidence.
      terminalDocumentFound: document !== null,
      terminalEnvelopePresent: document !== null,
      errorObserved: 0, errorInvalid: 0, errorDiagnosticTruncated: false,
      terminalReason: null, apiErrorStatus: null,
      permissionDenials: normalizeClaudePermissionDenials([]),
      numTurns: null, providerDurationMs: null, providerApiDurationMs: null,
      resultSchemaDisagreement: false,
      retries: normalizeClaudeRetryEvents(events),
      partialDiagnostic: partial.text,
      partialDiagnosticTruncated: partial.truncated,
      partialCheckpoint: checkpoint,
      parseError: `claude_json parse failed: ${error.message}`,
    };
  }
}

function acceptedProviderUsage(parsed, supervisedUsage) {
  return parsed.usage || (supervisedUsage ? {
    input_tokens: supervisedUsage.input_tokens ?? 0,
    output_tokens: supervisedUsage.output_tokens ?? 0,
    cache_read_input_tokens: supervisedUsage.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: supervisedUsage.cache_creation_input_tokens ?? 0,
    total_tokens: supervisedUsage.total_tokens ?? null,
    token_source: 'provider_reported',
    model_usage: [],
  } : null);
}

function acceptedTerminalQuotaEvidence(parsed, provider) {
  if (parsed.apiErrorStatus !== 429 || parsed.parseError) return null;
  return { provider, scope: 'account', kind: 'rate_limit', source: 'claude_terminal_api_status',
    status: 429, errorCount: parsed.errorCount,
    errorDiagnosticHash: crypto.createHash('sha256').update(parsed.diagnostic || '').digest('hex') };
}

// Bridge-owned evidence that the explicitly selected Fable model was refused
// before producing anything. This is a deliberately narrow controlled
// contract over the complete accepted stream, not a vendor field: retry
// events carry no model ID, so the record never claims a vendor model echo.
// Any stronger, ambiguous, partial or malformed signal returns null and the
// run keeps its ordinary classification.
const CLAUDE_MODEL_UNAVAILABLE_EVIDENCE_KIND = 'bridge_claude_model_unavailable';
const CLAUDE_MODEL_UNAVAILABLE_MAX_RETRY_EVENTS = 256;

function claudeModelUnavailableEvidence({ kind, entry, rawStdout, parsed, route, model, code, exclusions }) {
  const plainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
  const emptyArrayOrAbsent = (value) => value === undefined || (Array.isArray(value) && value.length === 0);
  const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
  const onlyCount = (counts, key, count) => plainObject(counts)
    && Object.keys(counts).length === 1 && counts[key] === count;
  if (entry?.oneshot_output_parser !== 'claude_json' || kind !== 'claude_fable' || model !== 'fable') return null;
  if (!plainObject(route) || route.provider !== 'claude_fable' || route.requested_model !== 'fable'
    || route.resolved_outgoing_model !== 'fable' || !route.model_flag_sent || route.observed_model != null) return null;
  const ids = [route.request_id, route.invocation_id, route.attempt_id];
  if (ids.some((id) => typeof id !== 'string' || !id)) return null;
  if (!Number.isInteger(code) || !plainObject(exclusions) || Object.values(exclusions).some(Boolean)) return null;
  if (!plainObject(parsed) || parsed.parseError || parsed.resultSchemaDisagreement !== false
    || parsed.terminalEnvelopePresent !== true || parsed.isError !== true) return null;
  if (parsed.resultSubtype !== 'error_during_execution' || parsed.apiErrorStatus !== 404
    || parsed.terminalReason !== 'model_error') return null;
  if (parsed.errorCount !== 0 || parsed.errorObserved !== 0 || parsed.errorInvalid !== 0
    || parsed.errorDiagnosticTruncated !== false || parsed.diagnostic) return null;
  const denials = parsed.permissionDenials;
  if (!plainObject(denials) || denials.count !== 0 || denials.observed !== 0 || denials.invalid !== 0
    || denials.truncated !== false || (Array.isArray(denials.retained) && denials.retained.length)) return null;
  // A refusal or any other provider stop reason is a stronger signal.
  if (parsed.providerStopReason != null) return null;
  if (parsed.usage != null && (!plainObject(parsed.usage) || parsed.usage.output_tokens !== 0
    || !Array.isArray(parsed.usage.model_usage) || parsed.usage.model_usage.length)) return null;

  const text = typeof rawStdout === 'string' ? rawStdout : '';
  if (!text.endsWith('\n')) return null;
  // The parser accepts a single whole document; this contract requires the
  // ordered retry stream, so a document that parses whole is not eligible.
  try { JSON.parse(text.trim()); return null; } catch {}
  const rawLines = text.slice(0, -1).split('\n');
  const lines = [];
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index].endsWith('\r') ? rawLines[index].slice(0, -1) : rawLines[index];
    if (!raw.trim()) continue;
    let value;
    try { value = JSON.parse(raw); } catch { return null; }
    if (!plainObject(value)) return null;
    if (value.parent_tool_use_id !== undefined && value.parent_tool_use_id !== null) return null;
    lines.push({ line: index + 1, raw, value });
  }
  if (lines.length < 2) return null;
  let cursor = 0;
  if (lines[0].value.type === 'system' && lines[0].value.subtype === 'init') cursor = 1;
  const retryEvents = [];
  const seen = new Set();
  for (; cursor < lines.length - 1; cursor += 1) {
    const { line, value } = lines[cursor];
    if (value.type !== 'system' || value.subtype !== 'api_retry') return null;
    if (value.error !== 'model_not_found' || typeof value.error_status !== 'number' || value.error_status !== 404) return null;
    if (typeof value.uuid !== 'string' || !value.uuid || value.uuid !== value.uuid.trim()
      || value.uuid.length > 200 || seen.has(value.uuid)) return null;
    seen.add(value.uuid);
    const previous = retryEvents.at(-1)?.attempt ?? 0;
    if (!Number.isSafeInteger(value.attempt) || value.attempt <= previous || (!previous && value.attempt !== 1)) return null;
    retryEvents.push({ line, eventIdHash: sha(value.uuid), attempt: value.attempt, errorStatus: 404, error: 'model_not_found' });
  }
  if (!retryEvents.length || retryEvents.length > CLAUDE_MODEL_UNAVAILABLE_MAX_RETRY_EVENTS) return null;
  const terminalLine = lines.at(-1);
  const terminal = terminalLine.value;
  if (terminal.type !== 'result' || terminal.subtype !== 'error_during_execution' || terminal.is_error !== true
    || typeof terminal.api_error_status !== 'number' || terminal.api_error_status !== 404
    || terminal.terminal_reason !== 'model_error') return null;
  if (!emptyArrayOrAbsent(terminal.errors) || !emptyArrayOrAbsent(terminal.permission_denials)) return null;
  if (terminal.modelUsage !== undefined && (!plainObject(terminal.modelUsage) || Object.keys(terminal.modelUsage).length)) return null;
  if (terminal.stop_reason !== undefined && terminal.stop_reason !== null) return null;
  // Reported usage must be complete and valid with zero output. The
  // normalizer turns an invalid count into null usage, so check the raw
  // counts and require the normalized totals to agree with them.
  if (terminal.usage !== undefined) {
    const usage = terminal.usage;
    const counts = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
    if (!plainObject(usage) || !plainObject(parsed.usage) || nonnegativeUsageNumber(usage.input_tokens) === null
      || usage.output_tokens !== 0
      || counts.slice(2).some((key) => usage[key] !== undefined && nonnegativeUsageNumber(usage[key]) === null)
      || counts.some((key) => parsed.usage[key] !== (usage[key] ?? 0))) return null;
  }

  const retries = parsed.retries;
  if (!plainObject(retries) || retries.count !== retryEvents.length || retries.observed_events !== retryEvents.length
    || retries.invalid_events !== 0 || retries.duplicate_events !== 0 || retries.truncated !== false
    || !Array.isArray(retries.events) || retries.events.length !== retryEvents.length
    || !onlyCount(retries.by_error, 'model_not_found', retryEvents.length)
    || !onlyCount(retries.by_status, '404', retryEvents.length)
    || retries.events.some((event, index) => event.event_id_hash !== retryEvents[index].eventIdHash
      || event.attempt !== retryEvents[index].attempt || event.error_status !== 404 || event.error !== 'model_not_found')) return null;

  return {
    kind: CLAUDE_MODEL_UNAVAILABLE_EVIDENCE_KIND, version: 1, source: 'claude_json_stream',
    provider: 'claude_fable', selectedModel: 'fable', selectedModelSource: 'bridge_dispatch', vendorModelEcho: null,
    requestId: route.request_id, invocationId: route.invocation_id, attemptId: route.attempt_id,
    retryEvents,
    terminal: { line: terminalLine.line, hash: sha(terminalLine.raw), subtype: 'error_during_execution',
      apiErrorStatus: 404, terminalReason: 'model_error' },
    streamHash: sha(text),
    streamLines: rawLines.length,
  };
}

function claudeStreamUserMessage(text) {
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text: String(text || '') }],
    },
    parent_tool_use_id: null,
  })}\n`;
}

function ollamaManifestIdentity(entry) {
  if (entry?.transport !== 'local:ollama' || !entry.model) return null;
  const match = /^([A-Za-z0-9._-]+)(?::([A-Za-z0-9._-]+))?$/.exec(String(entry.model));
  if (!match) return null;
  // The manifest store is not always under the bridge's own HOME. On WSL the
  // ollama daemon reachable on loopback is typically the Windows one, whose
  // weights live in the Windows profile — USER_HOME/.ollama does not exist, so
  // every local-seat receipt silently degraded to a bare tag with no @sha256,
  // losing the one fact that proves which weights answered. OLLAMA_MODELS is
  // ollama's own documented override for the store location, which lets the
  // operator state it instead of the bridge guessing at /mnt paths.
  const roots = [
    String(process.env.OLLAMA_MODELS || '').trim(),
    USER_HOME ? path.join(USER_HOME, '.ollama', 'models') : '',
  ].filter(Boolean);
  for (const root of roots) {
    const manifestPath = path.join(
      root, 'manifests', 'registry.ollama.ai', 'library',
      match[1], match[2] || 'latest',
    );
    try {
      const bytes = fs.readFileSync(manifestPath);
      return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
    } catch { /* try the next configured store */ }
  }
  return null;
}

function localOllamaUrl() {
  const raw = String(envFirst('RELAYBRIDGE_OLLAMA_URL', 'PS_BRIDGE_OLLAMA_URL') || 'http://127.0.0.1:11434').trim();
  const url = new URL('/api/generate', raw.endsWith('/') ? raw : raw + '/');
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error('RELAYBRIDGE_OLLAMA_URL must be a loopback HTTP endpoint');
  }
  return url;
}

const BLOCKED_HOSTED_AI_HOSTS = new Set([
  'api.deepseek.com',
  'api-docs.deepseek.com',
  'dashscope.aliyuncs.com',
]);

function isBlockedHostedAiHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (BLOCKED_HOSTED_AI_HOSTS.has(host)) return true;
  return host.endsWith('.aliyuncs.com');
}

function hostedChatUrl(entry) {
  const raw = String(entry.api_base_url || '').trim();
  if (!raw) throw new Error('hosted provider missing api_base_url');
  const url = new URL(raw);
  if (url.protocol !== 'https:') throw new Error('hosted provider api_base_url must use HTTPS');
  if (isBlockedHostedAiHost(url.hostname)) {
    throw Object.assign(new Error('Hosted provider is blocked by geo/supply-chain policy.'), { code: 'hosted_endpoint_blocked' });
  }
  return url;
}

function hostedApiKey(entry) {
  assertNoAllocatedCreditDispatch(null, entry);
  const names = [
    entry.api_key_env,
    ...(Array.isArray(entry.api_key_env_aliases) ? entry.api_key_env_aliases : []),
  ].filter(Boolean);
  for (const name of names) {
    const value = process.env[name];
    if (value && String(value).trim()) return { name, value: String(value) };
  }
  const error = new Error(`hosted provider key is not set; define ${names[0] || 'the configured API key environment variable'}`);
  error.code = HOSTED_API_KEY_MISSING_CODE;
  throw error;
}

function rejectedHttpModelInvocation(status) {
  return new Set([400, 401, 403, 404, 409, 422, 429]).has(Number(status))
    ? false : null;
}

function isUpstreamTimeoutStatus(status) {
  return Number(status) === 408 || Number(status) === 504;
}

async function runHttpProviderOneShot({ entry, prompt, effectivePrompt, res, route, startedAt,
  supervisorOptions, accountId, releaseAdmission, cleanupResources, cwd }) {
  const hosted = entry.oneshot_adapter === 'openai_chat_api';
  const supervisor = new RunSupervisor(supervisorOptions);
  const runId = `run_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
  const controller = new AbortController();
  route.run_id = runId;
  route.prompt_transport = hosted ? 'hosted_openai_compatible' : 'local_http';
  route.prompt_truncated = false;
  route.effective_timeout_ms = supervisor.opts.hardDeadline === false ? null : supervisor.opts.hardCapMs;
  route.transport_wire_bytes = 0;
  if (hosted) {
    route.allow_paid_fallback = entry.allow_paid_fallback === true;
    route.hosting_region = entry.hosting_region || null;
    route.requires_explicit_preference = entry.autoRoute === false || null;
  }
  const lifecycle = createAttemptLifecycle({ runId, kind: route.provider, route, supervisor,
    registry: activeRuns, releaseAdmission, tickMs: 1000 });
  supervisor.progress.runId = runId; supervisor.progress.attemptId = route.attempt_id;
  const runControl = { runId, kind: route.provider, route, startedAt, supervisor, cwd, objective: prompt, quotaFingerprint: subscriptionUsage.fingerprint(route.quota_seat),
    settled: false, finalizeSupported: false, dangerous: false, stop: (reason) => lifecycle.requestStop({ reason, source: 'continuity' }) };
  continuityControls.set(runId, runControl);
  lifecycle.physicalDone.then(() => { runControl.settled = true; continuity.saveRun(runControl); continuityControls.delete(runId); }).catch(() => {});
  res._relayLifecycle = lifecycle;
  lifecycle.bindTransport({ type: 'http', requestStop: () => controller.abort() });
  // A client disconnect detaches rather than cancels (Refs #133): the
  // upstream fetch keeps running to natural completion and the real
  // terminal receipt persists via meta.persistAfterDisconnect below. Only an
  // explicit cancel (POST /api/runs/:runId/cancel -> cancelActiveRun ->
  // runControl.stop -> lifecycle.requestStop) aborts the controller. This
  // mirrors the CLI provider path (executeOneShot), which never calls
  // lifecycle on res 'close' either.
  const detach = () => {};
  res.once('close', detach);
  let requestStarted = false, responseStatus = null, semanticOutput = '', terminal = null, payload;
  let acceptedUsage = null, sealedPayload = null, transportDiagnostic = null;
  const wireProgress = (bytes) => { route.transport_wire_bytes += bytes; };
  // Ollama stream output past supervisor.opts.spillAfterBytes no longer
  // throws output_cap (Refs #133): it spills to the same
  // <runId>.output-spill.log convention as the CLI path, and only a bounded
  // tail is kept in memory so semanticOutput cannot grow unbounded.
  let outputSpillFd = null, outputSpillPath = null;
  const OUTPUT_SPILL_TAIL_BYTES = 8 * 1024 * 1024;
  const spillOverflow = (chunk) => {
    if (!chunk) return;
    if (!outputSpillPath) {
      outputSpillPath = path.join(DATA_DIR, 'runs', `${runId}.output-spill.log`);
      try { fs.mkdirSync(path.dirname(outputSpillPath), { recursive: true }); } catch {}
      try { outputSpillFd = fs.openSync(outputSpillPath, 'a'); } catch { outputSpillFd = null; }
      supervisor.recordOutputSpillPath(outputSpillPath);
    }
    if (outputSpillFd !== null) { try { fs.writeSync(outputSpillFd, chunk); } catch {} }
  };
  const meta = { kind: route.provider, prompt, route, startedAt, accountId, cwd, persistAfterDisconnect: true };
  const usageFromTerminal = (value) => {
    const input = nonnegativeUsageNumber(value.prompt_eval_count);
    const output = nonnegativeUsageNumber(value.eval_count);
    return { input_tokens: input, output_tokens: output,
      total_tokens: input !== null && output !== null ? safeTokenSum([input, output]) : null,
      cache_input_included: true,
      ...(value.prompt_eval_cached_count !== null && value.prompt_eval_cached_count !== undefined
        ? { cache_read_input_tokens: value.prompt_eval_cached_count } : {}) };
  };
  const acceptTerminal = (value, usage) => {
    terminal = value;
    if (value.model) {
      route.observed_model = value.model; route.resolved_model = value.model;
      route.resolved_model_identity = value.model; route.resolved_model_source = 'provider_response';
    }
    if (usage) lifecycle.observeUsage(usage, 'terminal', (accepted) => { acceptedUsage = { ...accepted }; });
    return !lifecycle.snapshot().stop;
  };
  const sealTerminal = () => {
    if (lifecycle.snapshot().stop) return false;
    const outcome = classifyHttpTerminal({ ...terminal, reason: hosted ? terminal.reason : terminal.done_reason });
    let answer = semanticOutput;
    if (entry.strip_thinking) {
      const closeTag = answer.lastIndexOf('</think>');
      if (closeTag >= 0) answer = answer.slice(closeTag + '</think>'.length);
    }
    answer = cleanOutput(answer);
    const failureClass = outcome.failureClass || (!answer ? 'incomplete_response' : null);
    sealedPayload = { exitCode: failureClass ? -1 : 0, stdout: failureClass ? '' : answer, stderr: '',
      usage: acceptedUsage, failureClass, dropped_out: !!failureClass, model_invocation: true,
      supervisor_stop_reason: null, stop_reason: outcome.stopReason,
      provider_stop_reason: hosted ? terminal.reason : terminal.done_reason,
      provider_terminal_compatibility: terminal.compatibility || null,
      ...(failureClass && answer ? { partial_result: true, partial_diagnostic: answer.slice(0, 4000),
        partial_diagnostic_truncated: answer.length > 4000 } : {}) };
    lifecycle.sealOutcome(sealedPayload);
    return !lifecycle.snapshot().stop;
  };
  try {
    const url = hosted ? hostedChatUrl(entry) : localOllamaUrl();
    const key = hosted ? hostedApiKey(entry) : null;
    if (hosted) { route.endpoint_host = url.hostname; route.api_key_env = key.name; }
    if (!lifecycle.markDispatched()) throw Object.assign(new Error('Request cancelled before dispatch.'), { name: 'AbortError' });
    requestStarted = true;
    const response = await fetch(url, {
      method: 'POST', redirect: 'manual', signal: controller.signal,
      headers: { 'Content-Type': 'application/json',
        ...(hosted ? { Authorization: `Bearer ${key.value}`,
          ...(entry.http_referer ? { 'HTTP-Referer': String(entry.http_referer) } : {}),
          ...(entry.x_title ? { 'X-Title': String(entry.x_title) } : {}) } : {}) },
      body: JSON.stringify(hosted ? {
        model: entry.model,
        messages: [...(entry.system_prompt ? [{ role: 'system', content: String(entry.system_prompt) }] : []),
          { role: 'user', content: effectivePrompt }],
        temperature: Number.isFinite(Number(entry.temperature)) ? Number(entry.temperature) : 0.2,
        max_tokens: Math.max(64, Math.min(Number(entry.max_output_tokens || 1024), 4096)), stream: false,
      } : { model: entry.model, prompt: effectivePrompt, stream: true, think: false,
        options: { num_predict: Math.max(64, Math.min(Number(entry.max_output_tokens || 1024), 4096)) } }),
    });
    responseStatus = response.status;
    if (!response.ok) {
      let text = '', diagnosticCode = null;
      try { text = await readProviderBody(response, { signal: controller.signal, maxBytes: 65536, onWireBytes: wireProgress }); }
      catch (error) { diagnosticCode = typeof error.code === 'string' ? error.code : (error.name === 'AbortError' ? 'http_body_aborted' : 'http_body_read_failed'); }
      let errorBody; try { errorBody = JSON.parse(text); } catch {}
      const detail = cleanOutput(typeof errorBody?.error?.message === 'string' ? errorBody.error.message
        : typeof errorBody?.error === 'string' ? errorBody.error : text || `Provider HTTP ${response.status}`);
      const failureClass = classifyProviderHttpFailure(response.status, detail);
      payload = { exitCode: response.status, stdout: '', stderr: detail, failureClass,
        rate_limited: failureClass === 'rate_limit', budget_exceeded: failureClass === 'budget',
        auth_failed: failureClass === 'auth', permission_denied: failureClass === 'permission',
        timed_out: isUpstreamTimeoutStatus(response.status), dropped_out: true,
        provider_timeout_source: isUpstreamTimeoutStatus(response.status) ? 'provider_api_status' : null,
        model_invocation: rejectedHttpModelInvocation(response.status), provider_api_error_status: response.status,
        ...(diagnosticCode ? { transport_diagnostic_code: diagnosticCode } : {}) };
    } else {
      if (hosted) {
        const text = await readProviderBody(response, { signal: controller.signal,
          maxBytes: Math.min(supervisor.opts.spillAfterBytes, HTTP_PROVIDER_LIMITS.maxWireBytes), onWireBytes: wireProgress });
        let document;
        try { document = JSON.parse(text); } catch { throw Object.assign(new Error('Provider body contains malformed JSON.'), { failureClass: 'provider_protocol_error' }); }
        const parsed = parseHostedTerminal(document);
        if (acceptTerminal(parsed, parsed.usage)) lifecycle.observeOutput(parsed.output, (accepted) => { semanticOutput = accepted; });
        sealTerminal();
      } else {
        await readOllamaStream(response, { signal: controller.signal,
          maxOutputBytes: Math.min(supervisor.opts.spillAfterBytes, HTTP_PROVIDER_LIMITS.maxOutputBytes),
          outputTailBytes: OUTPUT_SPILL_TAIL_BYTES,
          onWireBytes: wireProgress,
          onOutputSpill: spillOverflow,
          onTerminal: (value) => acceptTerminal(value, usageFromTerminal(value)),
          onDelta: (delta) => {
            lifecycle.observeOutput(delta, (accepted) => {
              semanticOutput += accepted;
              if (Buffer.byteLength(semanticOutput, 'utf8') > OUTPUT_SPILL_TAIL_BYTES) {
                semanticOutput = semanticOutput.slice(-OUTPUT_SPILL_TAIL_BYTES);
              }
            });
            return !lifecycle.snapshot().stop;
          }, onTerminalAccepted: sealTerminal });
      }
      payload = sealedPayload || { exitCode: -1, stdout: '', stderr: '', dropped_out: true };
    }
  } catch (error) {
    if (sealedPayload) {
      payload = sealedPayload;
      transportDiagnostic = typeof error.code === 'string' ? error.code : (error.name === 'AbortError' ? 'http_drain_aborted' : 'http_drain_failed');
    } else payload = { exitCode: -1, stdout: '', stderr: cleanOutput(error?.message || String(error)),
      failureClass: error.failureClass || (isHostedApiKeyMissingError(error) ? 'auth' : 'provider_error'),
      errorCode: error.code || null, auth_failed: isHostedApiKeyMissingError(error),
      dropped_out: true, model_invocation: requestStarted ? (responseStatus && responseStatus >= 200 && responseStatus < 300 ? true : null) : false };
  } finally {
    if (outputSpillFd !== null) { try { fs.closeSync(outputSpillFd); } catch {} outputSpillFd = null; }
    res.removeListener('close', detach);
    lifecycle.sealOutcome(payload);
    const state = lifecycle.snapshot();
    const progress = supervisor.snapshot();
    const stop = state.stop;
    if (stop) {
      const clientStop = stop.source === 'client' || ['operator_cancelled', 'client_cancelled'].includes(stop.reason);
      const timeStop = ['hard_cap', 'idle_stall', 'provider_internal_timeout'].includes(stop.reason);
      payload = { ...payload, stdout: '', failureClass: stop.reason === 'token_budget' ? 'token_budget'
        : clientStop ? stop.reason : timeStop ? 'timeout' : stop.reason,
        stop_reason: stop.reason, supervisor_stop_reason: stop.source === 'supervisor' ? stop.reason : null,
        stop_detail: stop.detail, cancelled: clientStop, timed_out: !clientStop && timeStop,
        provider_timeout_source: stop.source === 'supervisor' && timeStop ? 'relay_supervisor' : null,
        budget_exceeded: stop.reason === 'token_budget', dropped_out: true,
        usage: acceptedUsage || payload?.usage || null };
    }
    payload = { ...payload, kind: route.provider, route, runId, progress,
      usage: acceptedUsage || payload?.usage || null,
      provider_stop_reason: payload?.provider_stop_reason || (hosted ? terminal?.reason : terminal?.done_reason) || null,
      provider_terminal_compatibility: terminal?.compatibility || null,
      ...(transportDiagnostic ? { transport_diagnostic_code: transportDiagnostic } : {}),
      physical_attempt_count: state.dispatched ? 1 : 0,
      provider_budget: progress.providerBudget, provider_budget_enforcement: progress.providerUsagePhase,
      transport_lifecycle: { ...state, physicalEvidence: state.dispatched ? 'http_transport_settled' : 'not_dispatched' } };
    await lifecycle.settlePhysical({ evidence: state.dispatched ? 'http_transport_settled' : 'not_dispatched',
      cleanup: cleanupResources,
      persist: ({ snapshot, cleanup }) => sendOneShotResult(res, {
        ...payload, transport_lifecycle: snapshot,
        ...(cleanup?.ok === false ? { failureClass: 'isolation_cleanup', dropped_out: true } : {}),
      }, meta) });
  }
}

const activeChildren = new Set();
const ownedChildStops = new WeakMap();
const liveOwnedAdmissions = new Set();
const ownedDispatchIdentities = new Map();
const ownedNativeAdmissions = new Map();
let ownedExecutionBackend = null;
const activeOneShots = new Map();
const CONCURRENCY_POLICY = resolveConcurrencyPolicy();
const MAX_ACTIVE_ONESHOTS = CONCURRENCY_POLICY.maxActiveOneShots;
const MAX_ACTIVE_PER_PROVIDER = CONCURRENCY_POLICY.maxActivePerProvider;
let activeOneShotCount = 0;

function acquireOneShot(kind) {
  const providerCount = activeOneShots.get(kind) || 0;
  const restored = (ownedExecutionBackend?.reservationSnapshot() || []).filter(row => row.held && !liveOwnedAdmissions.has(row.ownerId));
  if (activeOneShotCount + restored.length >= MAX_ACTIVE_ONESHOTS
    || providerCount + restored.filter(row => row.provider === kind).length >= MAX_ACTIVE_PER_PROVIDER) return null;
  activeOneShotCount++;
  activeOneShots.set(kind, providerCount + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeOneShotCount = Math.max(0, activeOneShotCount - 1);
    const next = Math.max(0, (activeOneShots.get(kind) || 1) - 1);
    if (next) activeOneShots.set(kind, next); else activeOneShots.delete(kind);
  };
  return release;
}
function trackChild(proc) {
  if (!proc) return proc;
  activeChildren.add(proc);
  const forget = () => activeChildren.delete(proc);
  proc.once('close', forget);
  proc.once('error', forget);
  return proc;
}

// child_process.kill() only terminates the cmd.exe wrapper on Windows; npm
// shims can leave the actual AI CLI running and consuming quota.  Kill the
// verified wrapper tree on timeout or client disconnect.
function killProcessTree(proc) {
  const ownedStop = proc && ownedChildStops.get(proc);
  if (ownedStop) { ownedStop(); return; }
  // Delegated to lib/platform.js. The old POSIX branch was proc.kill('SIGTERM')
  // — the CLI died but the subprocesses it spawned (node shims, MCP servers)
  // survived, holding ports and file locks. killTree signals the whole tree,
  // group-kill first, ps-walk fallback, SIGKILL escalation after 3s.
  try { platform.killTree(proc); }
  catch { try { proc?.kill(); } catch { /* already gone */ } }
}

// ---- session management ----
const sessions = new Map(); // id -> Session
// How long an exited session stays listed and readable before it is reaped.
// Long enough for a dashboard that reconnects after a reload to see how the
// process ended; short enough that a long-lived bridge does not accumulate
// dead sessions and their output buffers.
const EXITED_SESSION_TTL_MS = 600000;
// Per-client WebSocket send queue ceiling, in bytes, before session output is
// dropped for that client instead of queued on the bridge's heap.
const WS_CLIENT_BUFFER_MAX = 4194304;

// Live provider runs, keyed by runId, so a human (or the dashboard) can vet
// whether a quiet run is working or wedged instead of guessing.
const activeRuns = new Map();
const continuityControls = new Map();
// Dangerous one-shots between their final holder check and live-control
// registration. Fed to continuity as live controls so holders see them.
const writerReservations = new Map();


// What each provider can actually run, discovered at boot. Configured pins rot,
// and a retired pin fails every call to that provider, so the bridge asks each
// CLI for its own list and reports pins that no longer appear in it.
let modelRegistry = null;
let discoveryInFlight = null;
const MODEL_REGISTRY_FILE = path.join(DATA_DIR, 'model-registry.json');

const sampleTreeCpuMs = platform.sampleTreeCpuMs;

async function discoverModels() {
  if (discoveryInFlight) return discoveryInFlight;
  const cfg = loadConfig();
  const generation = diagnosticGeneration(cfg);
  const globals = cfg._models || {};
  const timeoutMs = Number(globals.discoveryTimeoutMs) > 0 ? Number(globals.discoveryTimeoutMs) : 20000;
  discoveryInFlight = (async () => {
    const probeResults = {};
    for (const kind of Object.keys(cfg).filter((k) => !k.startsWith('_') && k !== 'powershell')) {
      const entry = cfg[kind];
      if (!entry || typeof entry !== "object") continue;
      if (entry.oneshot_adapter === 'openai_chat_api') {
        const readiness = await probeHostedReadiness(kind, entry);
        probeResults[kind] = readiness.modelCatalog?.models
          ? { models: readiness.modelCatalog.models }
          : { error: readiness.modelCatalog?.diagnosticCode || 'model catalog unavailable' };
        continue;
      }
      if (Array.isArray(entry.models_static) && entry.models_static.length) {
        probeResults[kind] = { models: entry.models_static.slice() };
        continue;
      }
      if (!Array.isArray(entry.models_probe) || !entry.models_probe.length) continue;
      try {
        const result = await Promise.race([runProbe(entry.models_probe, timeoutMs, entry.strip_env || []), new Promise((r) => setTimeout(() => r({ exitCode: -1, stdout: "", stderr: "probe timeout" }), timeoutMs + 5000))]);
        if (result.exitCode === 0) {
          const models = parseModelList(result.stdout, entry);
          probeResults[kind] = models.length ? { models } : { error: 'probe returned no recognizable model ids' };
        } else {
          probeResults[kind] = { error: [result.code, (result.stderr || 'probe failed').split('\n')[0]].filter(Boolean).join(': ').slice(0, 200) };
        }
      } catch (err) {
        probeResults[kind] = { error: err.message };
      }
    }
    if (generation !== diagnosticGeneration(loadConfig())) throw Object.assign(new Error('model discovery authority changed; refresh again'), { code: 'diagnostic_stale' });
    const registry = buildRegistry({ probeResults, config: cfg });
    modelRegistry = registry;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(MODEL_REGISTRY_FILE, JSON.stringify(registry, null, 2), 'utf8');
    } catch { /* cache write is best effort */ }
    for (const warning of registry.warnings) console.warn('[RelayBridge] ' + warning);
    if (registry.totalModels) {
      console.log(`[RelayBridge] model discovery: ${registry.totalModels} models across ${registry.probedCount} provider(s)`);
    }
    return registry;
  })().finally(() => { discoveryInFlight = null; });
  return discoveryInFlight;
}

function loadCachedRegistry() {
  try {
    const parsed = JSON.parse(fs.readFileSync(MODEL_REGISTRY_FILE, 'utf8'));
    if (parsed && parsed.providers) modelRegistry = parsed;
  } catch { /* no cache yet */ }
}
let nextId = 1;

class Session {
  constructor(id, kind, label, command, args, cwd) {
    this.id = id;
    this.kind = kind;
    this.label = label;
    this.command = command;
    this.args = args;
    this.cwd = cwd || USER_HOME || ROOT;
    ownedExecutionBackend?.assertWorkspaceLaunchAllowed({ cwd: this.cwd });
    this.buffer = []; // ring buffer of recent output
    this.bufferMax = 2000; // lines
    this.clients = new Set(); // WebSocket clients
    this._starved = new Set(); // clients currently being skipped for backpressure
    this.proc = null;
    this.exited = false;
    this.exitCode = null;
    this.startedAt = Date.now();
    this.quotaObserver = createTerminalQuotaObserver(kind);
    this._spawn();
  }

  _spawn() {
    const env = buildEnv({ TERM: 'xterm-256color' });
    const resolvedCommand = resolveExecutable(this.command, env);
    // Qualification is outside the PTY fallback: unsupported shims cannot
    // escape rejection by retrying through another transport.
    const launch = qualifiedProviderLaunch(resolvedCommand, this.args, env);
    if (pty) {
      try {
        this.proc = pty.spawn(launch.file, launch.args, {
          name: 'xterm-256color',
          cols: 120,
          rows: 30,
          cwd: this.cwd,
          env: launch.env,
        });
        this._mode = 'pty';
        this.proc.onData((data) => this._onData(data));
        this.proc.onExit(({ exitCode }) => this._onExit(exitCode));
        return;
      } catch (err) {
        console.warn(`[session ${this.id}] PTY spawn failed: ${err.message}, falling back to pipe`);
      }
    }
    // Pipe fallback uses the exact same qualified native executable and argv.
    this.proc = spawn(launch.file, launch.args, {
      cwd: this.cwd,
      env: launch.env,
      windowsHide: true,
      // Same reason as the one-shot spawn: killProcessTree can only take out
      // the whole tree with a single signal when the child leads its own
      // group. Pipe mode has no controlling terminal to lose.
      detached: process.platform !== 'win32',
    });
    this._mode = 'pipe';
    this.proc.stdout.on('data', (d) => this._onData(d.toString('utf8')));
    this.proc.stderr.on('data', (d) => this._onData(d.toString('utf8')));
    this.proc.on('close', (code) => this._onExit(code));
    this.proc.on('error', (err) => {
      this._onData(`\r\n[RelayBridge] spawn error: ${err.message}\r\n`);
      this._onExit(-1);
    });
    // The child has an 'error' handler; its stdin stream does not. Writing to a
    // CLI that has already exited raises EPIPE as an 'error' event ON THE
    // STREAM, and an unhandled one exits the whole bridge. Keystrokes into a
    // dead pipe-mode tab are the normal way to hit this.
    this.proc.stdin.on('error', (err) => {
      this._onData(`\r\n[RelayBridge] input not delivered: ${err.code || err.message}\r\n`);
    });
  }

  // ws queues every unsent frame on the bridge's heap with no ceiling, so a
  // child flooding stdout while one client is slow — a backgrounded Chrome tab
  // throttles its socket reads, which is the common case — made the bridge's
  // memory track the slowest browser tab. Past the threshold, drop frames for
  // that client and say so once, rather than buffering on its behalf: the
  // scrollback it missed is still available from GET /api/sessions/:id/buffer.
  _sendTo(ws, frame) {
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > WS_CLIENT_BUFFER_MAX) {
      if (!this._starved.has(ws)) {
        this._starved.add(ws);
        try { ws.send(JSON.stringify({ type: 'data', data: '\r\n[RelayBridge] output skipped — this client is not reading fast enough; reload the tab to resync\r\n' })); } catch {}
      }
      return;
    }
    this._starved.delete(ws);
    try { ws.send(frame); } catch {}
  }

  _onData(text) {
    this.quotaObserver.output(text);
    this.buffer.push(text);
    if (this.buffer.length > this.bufferMax) {
      this.buffer.splice(0, this.buffer.length - this.bufferMax);
    }
    const frame = JSON.stringify({ type: 'data', data: text });
    for (const ws of this.clients) this._sendTo(ws, frame);
  }

  _onExit(code) {
    if (this.exited) return;   // pipe mode can deliver both 'error' and 'close'
    this.exited = true;
    this.exitCode = code;
    const observation = this.quotaObserver.finish(code, this.stopReason);
    if (observation) {
      try {
        const seat = observation.scope === 'model' ? this.kind : quotaSeatForProvider(this.kind);
        usageLedger.observeVendorQuota({ ...observation, quotaSeat: seat });
        const cooldown = cooldowns.noteFailure(seat, 'quota_exhausted', {
          scope: observation.scope,
          retryAfterSec: observation.reset.kind === 'provider_reset' ? observation.reset.durationMs / 1000 : null });
        const receiptId = `rcpt_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
        appendBridgeReceiptRecord({ receiptId, timestamp: new Date().toISOString(), event: 'terminal_quota_observed',
          bridgeBuildId: BRIDGE_BUILD_ID, receiptStoreId: RECEIPT_STORE_IDENTITY.id,
          sessionId: this.id, provider: this.kind, quotaSeat: seat, modelInvocation: null,
          evidenceHash: observation.evidenceHash, reset: observation.reset, source: observation.source,
          vendorQuota: observation });
        cooldowns.attachReceipt(cooldown, receiptId);
      } catch { /* retained in-memory authority remains available; never invent a receipt */ }
    }
    const msg = `\r\n[RelayBridge] process exited with code ${code}\r\n`;
    this.buffer.push(msg);
    // The banner pushed past bufferMax without the trim _onData does.
    if (this.buffer.length > this.bufferMax) {
      this.buffer.splice(0, this.buffer.length - this.bufferMax);
    }
    for (const ws of this.clients) {
      this._sendTo(ws, JSON.stringify({ type: 'data', data: msg }));
      // The exit frame is terminal state, not output: send it even to a client
      // whose queue is over the cap, or a backed-up tab would never learn the
      // process ended and would sit on a live-looking terminal forever.
      if (ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'exit', code })); } catch {}
      }
    }
    // Nothing removed an exited session from the `sessions` map: only DELETE
    // /api/sessions/:id does, and only public/index.html issues it, so every
    // CLI that finished on its own — plus every tab closed with the browser
    // rather than the X — left a Session holding its buffer for the life of
    // the bridge, and GET /api/sessions kept listing the corpses. Keep it
    // addressable long enough for a reconnecting dashboard to read the exit,
    // then drop it. unref'd so it never holds the process open.
    const reaper = setTimeout(() => {
      if (sessions.get(this.id) === this) sessions.delete(this.id);
    }, EXITED_SESSION_TTL_MS);
    if (typeof reaper.unref === 'function') reaper.unref();
  }

  write(input, mode = 'keystrokes') {
    this.quotaObserver.input(input);
    const result = queueTerminalInput(this.proc, this._mode, input, {
      mode, exited: this.exited, onUpdate: (update) => {
        if (this.lastInput?.inputId === update.inputId) this.lastInput = update;
        for (const ws of this.clients) this._sendTo(ws, JSON.stringify({ type: 'input_status', ...update }));
      },
    });
    this.lastInput = result;
    return result;
  }

  resize(cols, rows) {
    if (this._mode === 'pty' && !this.exited) {
      try { this.proc.resize(cols, rows); } catch {}
    }
  }

  kill() {
    if (this.exited) return;
    this.stopReason = 'operator_cancelled';
    killProcessTree(this.proc);
  }

  attach(ws) {
    this.clients.add(ws);
    const replay = this.buffer.join('');
    if (replay) ws.send(JSON.stringify({ type: 'data', data: replay }));
    if (this.exited) ws.send(JSON.stringify({ type: 'exit', code: this.exitCode }));
  }

  detach(ws) {
    this.clients.delete(ws);
    this._starved.delete(ws);
  }

  meta() {
    return {
      id: this.id,
      kind: this.kind,
      label: this.label,
      command: this.command,
      args: this.args,
      cwd: this.cwd,
      exited: this.exited,
      exitCode: this.exitCode,
      mode: this._mode,
      lastInput: this.lastInput || null,
      startedAt: this.startedAt,
    };
  }
}

function createSessionFromKind(kind, opts = {}) {
  const cfg = loadConfig();
  let entry = cfg[kind];
  assertNoAllocatedCreditDispatch(kind, entry, opts);
  // The terminal kind is platform-resolved: on Windows it is PowerShell as
  // configured; on WSL/Linux/macOS the same request opens the platform shell.
  // Aliasing here (not in config) keeps one cli-config.json valid everywhere
  // and keeps every existing client that sends kind:"powershell" working.
  if ((kind === 'powershell' || kind === 'shell') && process.platform !== 'win32') {
    entry = platform.platformShellEntry();
  } else if (kind === 'shell' && !entry) {
    entry = cfg.powershell;
  }
  if (!entry) throw new Error(`unknown CLI kind: ${kind}`);
  const useDanger = typeof opts.dangerous === 'boolean' ? opts.dangerous : state.fullPermissions;
  // Sign-in mode runs the provider's own interactive login flow in a real PTY.
  // These CLIs authenticate through a browser or device code and have no
  // headless path, so the only honest option is to hand the user a terminal.
  // Never dangerous: signing in must not also grant filesystem authority.
  if (opts.mode === 'login') {
    const loginRaw = entry.login_command;
    if (!loginRaw || !loginRaw.length) throw new Error(`no login_command configured for kind=${kind}; sign in manually in a terminal`);
    const loginSlot = resolveSlot(loginRaw);
    const [loginCommand, ...loginArgs] = loginSlot;
    const loginId = String(nextId++);
    const loginSession = new Session(loginId, kind, `${entry.label} — sign in`, loginCommand, loginArgs, resolveAllowedCwd(opts.cwd));
    sessions.set(loginId, loginSession);
    return loginSession;
  }
  const slotRaw = useDanger ? entry.dangerous : entry.safe;
  if (!slotRaw || !slotRaw.length) throw new Error(`no command configured for kind=${kind}`);
  const slot = resolveSlot(slotRaw);
  const [command, ...args] = slot;
  const id = String(nextId++);
  const labelSuffix = useDanger ? ' (FULL)' : '';
  const session = new Session(
    id,
    kind,
    (opts.label || entry.label) + labelSuffix,
    command,
    args,
    resolveAllowedCwd(opts.cwd)
  );
  sessions.set(id, session);
  return session;
}

// ---- HTTP / WS server ----
const app = express();
const answerProbeRequestLimit = createRequestLimiter({ family: 'answer_probe', limit: 12 });
const diagnosticRequestLimit = createRequestLimiter({ family: 'diagnostics', limit: 120 });
const planningRequestLimit = createRequestLimiter({ family: 'planning', limit: 120 });
const execRequestLimit = createRequestLimiter({ family: 'host_exec', limit: 60 });
const accountMutationLimit = createRequestLimiter({ family: 'account_mutation', limit: 60 });
const usageAdviceLimit = createRequestLimiter({ family: 'usage_advice', limit: 120 });
const installRequestLimit = createRequestLimiter({ family: 'provider_install', limit: 12 });
const hostExecSlots = createOperationSlots({ limit: 4 });
const installSlots = createOperationSlots({ limit: 1 });
const probePool = createReadOperationPool({ maxActive: 4, maxQueued: 64, maxSubscribers: 64 });
const hostedCatalog = require('./lib/hosted-model-catalog').createHostedModelCatalog({ pool: probePool });
let authGeneration = 0;
let answerHealthEpoch = 0;
let admissionClosed = false;
let activeRequestBodies = 0, activeRequestHandlers = 0, activeBackgroundTasks = 0;

function rejectShutdownAdmission(res) {
  return res.status(503).json({ ok:false, code:'BRIDGE_SHUTTING_DOWN', failureClass:'bridge_shutting_down',
    retryable:false, model_invocation:false, physical_attempt_count:0, token_usage_source:'not_invoked' });
}

// A disconnected HTTP caller does not end asynchronous work. Keep the
// handler reservation until its own promise settles, separately from sockets.
function trackedHandler(handler) {
  return async function (req, res, next) {
    if (admissionClosed) return rejectShutdownAdmission(res);
    activeRequestHandlers++;
    try { return await handler(req, res, next); }
    finally { activeRequestHandlers--; }
  };
}

function trackedMcpCallback(callback) {
  return async function (...args) {
    if (admissionClosed) throw new Error('BRIDGE_SHUTTING_DOWN: no new MCP work accepted');
    activeRequestHandlers++;
    try { return await callback.apply(this,args); }
    finally { activeRequestHandlers--; }
  };
}

function lifecycleExempt(req) {
  const route = req.path.toLowerCase().replace(/\/+$/, '');
  return (['GET','HEAD'].includes(req.method) && route === '/api/health')
    || (req.method === 'POST' && ['/api/admin/shutdown','/api/admin/restart'].includes(route));
}
function isWorkRequest(req) {
  return /^\/(?:api|mcp)(?:\/|$)/i.test(req.path);
}

function rejectOperationAdmission(res, error) {
  res.set('Retry-After', '1');
  return res.status(429).json({ ok: false, success: false, failureClass: 'admission_limit',
    error: error.message, errorCode: error.code, retryable: true,
    validation: { code: error.code, field: 'request', reason: error.message },
    model_invocation: false, physical_attempt_count: 0, token_usage_source: 'not_invoked' });
}

function diagnosticGeneration(cfg) {
  return `${authGeneration}:${crypto.createHash('sha256').update(JSON.stringify(cfg)).digest('hex')}`;
}
app.disable('x-powered-by');
app.use((req, res, next) => {
  if (!isWorkRequest(req) || lifecycleExempt(req)) return next();
  if (admissionClosed) return rejectShutdownAdmission(res);
  activeRequestBodies++;
  let released = false;
  const release = () => { if (!released) { released = true; activeRequestBodies--; } };
  res.once('finish', release); res.once('close', release);
  next();
});
app.use(express.json({ limit: '1mb' }));
// A slow body upload may have passed the first gate before stop acceptance.
app.use((req, res, next) => {
  if (admissionClosed && !lifecycleExempt(req) && isWorkRequest(req)) {
    return rejectShutdownAdmission(res);
  }
  next();
});

const ALLOWED_ORIGINS = new Set([
  `http://${HOST}:${PORT}`,
  `http://localhost:${PORT}`,
]);

// DNS rebinding turns "loopback-only" into "any web page can reach the bridge":
// the attacker's page resolves its own hostname to 127.0.0.1, so the socket
// really is loopback, and per Fetch a same-origin GET carries no Origin header
// — isDirectLoopbackRequest and the Origin gate below both pass, and
// /api/capability hands that page the master token. Host is the one header the
// browser will not let it forge, so pin it to the names this process is
// actually reachable under (it binds HOST only). lib/remote-mcp.js already
// documents this check as part of its posture; /mcp itself is exempt because it
// is bearer-gated and deliberately reached through a tunnel under a public
// hostname, which is the only supported non-loopback surface.
// Derived from ALLOWED_ORIGINS so the two gates can never disagree about which
// names this bridge answers to. Both forms: a browser omits the port only when
// it is the scheme default.
const ALLOWED_HOSTS = new Set([...ALLOWED_ORIGINS].flatMap((origin) => {
  const parsed = new URL(origin);
  return [parsed.host, parsed.hostname];
}));

function isDirectLoopbackRequest(req) {
  const remote = String(req.socket?.remoteAddress || '').toLowerCase();
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const forwarded = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']
    .some((header) => req.headers[header] != null);
  return loopback && !forwarded;
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  // An absent Host cannot come from a browser (HTTP/1.1 requires it), so it is
  // not a rebinding vector; a handwritten loopback client that omits it keeps
  // working. Compared lowercase because only browsers normalize it.
  const host = String(req.headers.host || '').toLowerCase();
  const remoteMcpPath = req.path === '/mcp' || req.path.startsWith('/mcp/');
  if (host && !ALLOWED_HOSTS.has(host) && !remoteMcpPath) {
    return res.status(403).json({ error: 'host not allowed' });
  }
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return res.status(403).json({ error: 'origin not allowed' });
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-RelayBridge-Token, X-PS-Bridge-Token, X-RelayBridge-Expected-Build-Id, X-RelayBridge-Expected-Receipt-Store-Id');
  res.setHeader('Access-Control-Expose-Headers', 'X-RelayBridge-Receipt-Id, X-RelayBridge-Request-Id, X-RelayBridge-Build-Id, X-RelayBridge-Receipt-Store-Id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  if (origin) res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const INDEX_TEMPLATE = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const WORKSPACE_TEMPLATE = fs.readFileSync(path.join(ROOT, 'public', 'control-center.html'), 'utf8');
app.use('/vendor/xterm', express.static(path.join(ROOT, 'node_modules', '@xterm', 'xterm'), { index: false, dotfiles: 'deny', maxAge: '1y', immutable: true }));
app.use('/vendor/xterm-addon-fit', express.static(path.join(ROOT, 'node_modules', '@xterm', 'addon-fit'), { index: false, dotfiles: 'deny', maxAge: '1y', immutable: true }));
app.get(['/', '/control-center.html', '/terminal', '/index.html'], (req, res) => {
  const nonce = crypto.randomBytes(18).toString('base64');
  const html = (['/terminal', '/index.html'].includes(req.path) ? INDEX_TEMPLATE : WORKSPACE_TEMPLATE)
    .replace('<style>', `<style nonce="${nonce}">`)
    .replace('<script>', `<script nonce="${nonce}">`)
    .replace('__ONE_SHOT_DEFAULT_TIMEOUT_MS__', String(TIMEOUT_POLICY.oneShotDefaultMs));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}'`,
    "script-src-attr 'none'",
    `style-src 'self' 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src 'self' ws://${HOST}:${PORT} ws://localhost:${PORT}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join('; '));
  res.type('html').send(html);
});
// The static mount below serves public/index.html for any path the route
// matcher above misses — '//index.html' and '/%2findex.html' both reach it —
// and that copy carries no CSP header, no per-response nonce and no
// __ONE_SHOT_DEFAULT_TIMEOUT_MS__ substitution, so one extra slash yields an
// unprotected page whose inline script dies on an unbound identifier. The
// template is only ever served by the handler above; anything else asking for
// it by path is not a real client.
app.use((req, res, next) => {
  let requested = req.path;
  try { requested = decodeURIComponent(req.path); } catch { /* malformed escape: judge the raw path */ }
  if (/(?:^|[\\/])(?:index|control-center)\.html$/i.test(requested)) return res.status(404).json({ error: 'not found' });
  next();
});
app.use(express.static(path.join(ROOT, 'public'), { index: false, dotfiles: 'deny' }));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    ptyMode: pty ? 'pty' : 'pipe',
    fullPermissions: state.fullPermissions,
    sessionCount: sessions.size,
    activeTaskCount: activeChildren.size,
    activeOneShotCount,
    maxActiveOneShots: MAX_ACTIVE_ONESHOTS,
    maxActivePerProvider: MAX_ACTIVE_PER_PROVIDER,
    activeOneShotsByProvider: Object.fromEntries(activeOneShots),
    maxConcurrentTasks: CONCURRENCY_POLICY.maxConcurrentTasks,
    activeTaskQueueCount: taskQueue.stats().active,
    queuedTaskCount: taskQueue.stats().queued,
    oneShotTimeoutPolicy: {
      minimumMs: TIMEOUT_POLICY.minimumMs,
      defaultMs: TIMEOUT_POLICY.oneShotDefaultMs,
      maxMs: TIMEOUT_POLICY.oneShotMaxMs,
    },
    version: BRIDGE_VERSION,
    buildId: BRIDGE_BUILD_ID,
    buildIdentityReady: BRIDGE_BUILD_IDENTITY.ready,
    buildIdentitySource: BRIDGE_BUILD_IDENTITY.source,
    buildIdentityReason: BRIDGE_BUILD_IDENTITY.reason,
    receiptStoreId: RECEIPT_STORE_IDENTITY.id,
    receiptStoreIdentityReady: RECEIPT_STORE_IDENTITY.ready,
    capabilityAuth: true,
    tokenAcl: TOKEN_ACL,
    stickyDangerousEnabled: envFirst('RELAYBRIDGE_ALLOW_STICKY_DANGEROUS', 'PS_BRIDGE_ALLOW_STICKY_DANGEROUS') === '1',
    startFullPermissionsEnabled: envFirst('RELAYBRIDGE_START_FULL_PERMISSIONS', 'PS_BRIDGE_START_FULL_PERMISSIONS') === '1',
    runtime: {
      platform: platform.detectPlatform().label,
      wslNative: WSL_NATIVE_RUNTIME,
      nativeProviderBinariesOnly: !ALLOW_WIN_INTEROP,
    },
    pid: process.pid,
    instanceId: INSTANCE_ID,
    startedAt: STARTED_AT,
  });
});

// Same-origin browser clients use this bootstrap endpoint once, then attach
// the token as a non-simple request header. Never disclose the master token
// through a reverse proxy: remote MCP exposes only /mcp, and a path-scoped
// tunnel must not turn the local dashboard bootstrap into a public endpoint.
app.get('/api/capability', (req, res) => {
  if (!isDirectLoopbackRequest(req)) {
    return res.status(403).json({ error: 'capability bootstrap is loopback-only' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ token: CAPABILITY_TOKEN, header: 'X-RelayBridge-Token', legacyHeader: 'X-PS-Bridge-Token' });
});

// ---- request telemetry ----
// Every /api call is recorded with its origin so the dashboard can show what
// the MCP server is doing and MCP agents can see what the dashboard did.
// The MCP client tags itself with X-RelayBridge-Client: mcp; everything else
// counts as the UI. Ring-buffered in memory; /api/telemetry reads it.
const TELEMETRY_MAX = 500;
const telemetryLog = [];
const telemetryTotals = { ui: 0, mcp: 0, other: 0 };
let telemetrySeq = 0;
function recordTelemetry(entry) {
  telemetryLog.push(entry);
  if (telemetryLog.length > TELEMETRY_MAX) telemetryLog.shift();
  const bucket = entry.client === 'mcp' ? 'mcp' : entry.client === 'ui' ? 'ui' : 'other';
  telemetryTotals[bucket] += 1;
}

app.use('/api', (req, res, next) => {
  // Reading the log must not pollute the log.
  if (req.path !== '/telemetry') {
    const startedAt = Date.now();
    const rawClient = String(req.get('x-relaybridge-client') || 'ui').toLowerCase().slice(0, 16);
    res.on('finish', () => {
      let kind = null;
      try { if (req.body && typeof req.body.kind === 'string') kind = req.body.kind.slice(0, 32); } catch { /* body may be absent */ }
      recordTelemetry({
        id: ++telemetrySeq,
        ts: new Date(startedAt).toISOString(),
        client: rawClient,
        method: req.method,
        path: (req.originalUrl || req.url).split('?')[0],
        status: res.statusCode,
        ms: Date.now() - startedAt,
        kind,
      });
    });
  }
  const providedToken = req.headers['x-relaybridge-token'] || req.headers['x-ps-bridge-token'];
  if (!tokenMatches(providedToken)) {
    return res.status(401).json({ error: 'valid X-RelayBridge-Token required' });
  }
  next();
});

const ZERO_PROVIDER_RETRIES = Object.freeze({
  count: 0,
  total_delay_ms: 0,
  max_attempt: 0,
  declared_max_retries: 0,
  by_error: {},
  by_status: {},
  events: [],
  truncated: false,
  observed_events: 0,
  invalid_events: 0,
  duplicate_events: 0,
});

function requiresMcpActionIdentity(req) {
  if (String(req.get('x-relaybridge-client') || '').toLowerCase() !== 'mcp') return false;
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return false;
  // Lifecycle endpoints are the recovery path for replacing a stale build.
  return req.path !== '/admin/shutdown' && req.path !== '/admin/restart';
}

// A stale MCP process can otherwise submit work to a newer REST process that
// writes transport receipts into a different store. Require the MCP's expected
// build and receipt-store hashes on every mutating call. Current MCP clients
// also perform a health preflight; this server-side check closes the restart
// race and rejects older clients that do not send identity headers.
app.use('/api', (req, res, next) => {
  if (!requiresMcpActionIdentity(req)) return next();
  const expectedBuildId = String(req.get('x-relaybridge-expected-build-id') || '');
  const expectedReceiptStoreId = String(req.get('x-relaybridge-expected-receipt-store-id') || '');
  const buildMatches = BRIDGE_BUILD_IDENTITY.ready
    && expectedBuildId !== ''
    && expectedBuildId === BRIDGE_BUILD_ID;
  const receiptStoreMatches = expectedReceiptStoreId !== ''
    && RECEIPT_STORE_IDENTITY.ready
    && expectedReceiptStoreId === RECEIPT_STORE_IDENTITY.id;
  if (buildMatches && receiptStoreMatches) return next();
  return res.status(409).json({
    error: 'MCP action identity preflight failed; restart/reinstall RelayBridge so MCP and REST use the same build and receipt store',
    failureClass: 'bridge_identity_mismatch',
    model_invocation: false,
    token_usage_source: 'not_invoked',
    transport_retry_count: 0,
    provider_retries: ZERO_PROVIDER_RETRIES,
    actionPreflight: {
      ok: false,
      expectedBuildId: expectedBuildId || null,
      currentBuildId: BRIDGE_BUILD_ID,
      currentBuildIdentityReady: BRIDGE_BUILD_IDENTITY.ready,
      expectedReceiptStoreId: expectedReceiptStoreId || null,
      currentReceiptStoreId: RECEIPT_STORE_IDENTITY.id,
      buildMatches,
      receiptStoreMatches,
    },
  });
});

// Every mutating /api request is screened at the top level: only the paths listed
// below accept a canonical `funding` envelope, and the legacy aliases are refused
// everywhere. A future endpoint that legitimately needs one of these top-level
// names must be added here explicitly, or it will be rejected.
app.use('/api', (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return next();
  try {
    if (!Object.hasOwn(req.body || {}, 'funding') && ['/oneshot', '/tasks', '/workspace/validate', '/sessions'].includes(req.path)
      && (req.body?.funding_route === 'allocated_api_credit' || req.body?.billing_mode === 'allocated_credit_only')) return next();
    assertCanonicalFunding(req.body, ['/oneshot', '/tasks', '/workspace/validate', '/funding-route/preview'].includes(req.path));
    next();
  } catch (error) {
    if (req.path === '/funding-route/preview') return rejectFundingPreview(res, error);
    rejectInvalidIntent(res, req.body || {}, error);
  }
});

app.get('/api/config', (req, res) => {
  res.json(loadConfig());
});

app.get('/api/output-profiles', (req, res) => {
  try { res.json(listOutputProfiles()); }
  catch (error) { res.status(500).json({ error:error.message }); }
});
app.get('/api/workflow-library', (req, res) => {
  try { res.json(listWorkflowLibrary()); }
  catch (error) { res.status(500).json({ error:error.message }); }
});

// Authenticated workspace-policy discovery keeps browser defaults aligned with
// an operator-supplied allowlist. The public health endpoint intentionally does
// not expose local filesystem paths.
app.get('/api/workspace', (req, res) => {
  res.json(workspacePolicy());
});

// MCP cache admission must consult the live REST process before trusting a
// cached provider result.  This endpoint performs the same startup-pinned cwd
// validation as /api/oneshot without invoking a provider or exposing a host
// path.  Rejections receive the normal durable zero-invocation receipt.
function prepareProfiledGrounding(body, snapshot, entry, dangerous) {
  const compiled = compileOutputProfile(body.prompt, body.outputProfile);
  const base = { ...body, cwdExplicit: typeof body.cwd === 'string' && !!body.cwd.trim(), cwd:snapshot.resolved, cwdIdentityHash:snapshot.cwdIdentityHash,
    seat:body.kind, seatConfig:entry, dangerous };
  // Check the original request before guidance can affect lexical grounding.
  // The final text is checked too; guidance can never weaken the requirement.
  if (compiled.profile) prepareGroundedPrompt(base);
  return { compiled, grounded:prepareGroundedPrompt({ ...base, prompt:compiled.prompt }) };
}

function fundingForRequest(body, cfg = loadConfig()) {
  assertCanonicalFunding(body);
  if (!Object.hasOwn(body, 'funding')) return null;
  const decision = resolveFundingRoute({ envelope: body.funding, snapshot: fundingProfiles.snapshot(),
    kind: body.kind, entry: cfg[body.kind], expectedAccountId: body.expectedAccountId, preference: creditPreferences.get(),
    qualificationAuthority: apiQualificationAuthority, credentialSourceFor: apiCredentialSourceFor, prepaidAuthority, promotionalAuthority, now: Date.now() });
  if (decision.actual === 'none') throw Object.assign(new Error(decision.blockedReason), { code: decision.blockedReason, fundingDecision: decision });
  body.funding = decision.requested;
  body.expectedAccountId = decision.expectedAccountId;
  return decision;
}
function validateProviderIntent(body, cfg = loadConfig(), snapshot = captureAllowedCwdIdentity(body.cwd), phase = 'execute') {
  validateWorkspaceWriteContract(body);
  const fundingDecision = fundingForRequest(body, cfg);
  assertNoAllocatedCreditDispatch(body.kind, cfg[body.kind], body);
  if (!providerAccounts.validProviderKey(body.kind) || !Object.prototype.hasOwnProperty.call(cfg, body.kind)) {
    throw validationError('unknown_provider', 'kind', 'Provider is not configured.');
  }
  const entry = cfg[body.kind];
  validateProviderBudget(body.providerBudget);
  const useDanger = body.dangerous === true;
  const filesystem = providerFilesystemEligibility(runtimeFilesystemPolicyEntry(entry), { dangerous: useDanger });
  if (!filesystem.eligible) throw validationError('workspace_grounding', 'dangerous', filesystem.blockedReason || 'Provider filesystem policy does not admit this execution.');
  const controls = resolveProviderControls({ kind: body.kind, entry, registry: modelRegistry,
    slot: useDanger ? entry.oneshot_dangerous : entry.oneshot_safe,
    taskTier: body.taskTier, modelTier: body.modelTier, model: body.model,
    effort: body.effort, maxEffortOverride: body.maxEffortOverride,
    execution: body.execution, dangerous: useDanger, phase });
  const timing = resolveAttemptTiming({ entry, globals: { ...(cfg._supervisor || {}), adaptive: subscriptionUsage.getSettings().dynamicSupervision }, timeoutMs: body.timeoutMs,
    providerBudget: body.providerBudget, taskTier: body.budgetTaskTier || controls.execution.resolvedTaskTier });
  const deadline = renderCliDeadline({ entry, slot: controls.slot, supervisorOptions: timing });
  const { grounded, compiled } = prepareProfiledGrounding(body, snapshot, entry, useDanger);
  const prepared = body.prompt !== undefined ? preparePrompt(grounded.prompt, {
    ...promptTransportLimits(entry, deadline.slot),
    policyPrefix: !useDanger && typeof entry.oneshot_safe_prompt_prefix === 'string' ? entry.oneshot_safe_prompt_prefix.trim() : '',
  }) : null;
  revalidateAllowedCwdIdentity(snapshot);
  return { ...controls, funding: fundingDecision?.requested, fundingDecision, grounding: grounded.grounding, promptEvidence: prepared?.evidence,
    ...(compiled.profile ? { outputProfile:compiled.profile, preparedPrompt:compiled.prompt, promptEvidence:prepared.evidence } : {}) };
}
// Preview is a dry run: a refused preview answers 400 without writing a receipt.
function rejectFundingPreview(res, error) {
  return res.status(400).json({ error: error.code || 'invalid_funding_envelope', errorCode: error.code || null,
    model_invocation: false, physical_attempt_count: 0, receiptPersisted: false });
}
function rejectInvalidIntent(res, body, error) {
  return sendOneShotPreAdmissionRejection(res, { statusCode: 400,
    payload: { error: error.validation?.reason || error.message, errorCode: error.code || null, validation: error.validation || null },
    kind: typeof body.kind === 'string' ? body.kind : null,
    prompt: typeof body.prompt === 'string' ? body.prompt : '',
    route: error.fundingDecision ? { funding: error.fundingDecision } : null,
    requestId: normalizeOneShotRequestId(body), failureClass: error.code === 'workspace_grounding' ? 'workspace_grounding' : 'validation', startedAt: Date.now() });
}
app.post('/api/workspace/validate', (req, res) => {
  const startedAt = Date.now();
  const body = req.body || {};
  const requestId = normalizeOneShotRequestId(body);
  try {
    const snapshot = captureAllowedCwdIdentity(body.cwd);
    revalidateAllowedCwdIdentity(snapshot);
    let execution = null, grounding = null, outputProfile = null, preparedPrompt = null, promptEvidence = null, funding, fundingDecision;
    if (body.kind !== undefined) {
      ({ execution, grounding, outputProfile, preparedPrompt, promptEvidence, funding, fundingDecision } = validateProviderIntent(body, loadConfig(), snapshot));
    }
    return res.json({
      ok: true,
      execution,
      grounding,
      ...(outputProfile ? { outputProfile, preparedPrompt, promptEvidence } : {}),
      ...(funding ? { funding, fundingDecision } : {}),
      cwdIdentityHash: snapshot.cwdIdentityHash,
      cwdPolicyId: CWD_POLICY_IDENTITY,
      model_invocation: false,
      token_usage_source: 'not_invoked',
      transport_retry_count: 0,
      provider_retries: ZERO_PROVIDER_RETRIES,
      requestId,
      bridgeBuildId: BRIDGE_BUILD_ID,
      receiptStoreId: RECEIPT_STORE_IDENTITY.id,
    });
  } catch (err) {
    return sendOneShotPreAdmissionRejection(res, {
      statusCode: 400,
      payload: {
        error: err.validation?.reason || err.message,
        errorCode: err.code || null,
        validation: err.validation || null,
      },
      kind: typeof body.kind === 'string' ? body.kind : null,
      prompt: typeof body.prompt === 'string' ? body.prompt : '',
      requestId,
      failureClass: err.code === 'workspace_grounding' ? 'workspace_grounding' : 'validation',
      startedAt,
      route: { provider: typeof body.kind === 'string' ? body.kind : null, request_id: requestId,
        ...(err.fundingDecision ? { funding: err.fundingDecision } : {}) },
    });
  }
});

async function runProbe(slotRaw, timeoutMs = 15000, stripEnv = [], signal) {
  const notRun = (error, extra = {}) => ({ exitCode: -1, stdout: '', stderr: error.message,
    code: error.code || null, validation: error.validation || null, timedOut: false,
    model_invocation: false, ...extra });
  if (signal?.aborted) return notRun(new Error('diagnostic cancelled'), { aborted: true });
  if (admissionClosed) return notRun(new Error('bridge shutting down'));
  const env = buildEnv({}, stripEnv);
  const [configuredBinary, ...args] = resolveSlot(slotRaw);
  let launch;
  try { launch = qualifiedProviderLaunch(resolveExecutable(configuredBinary, env), args, env); }
  catch (error) { return notRun(error); }
  const key = crypto.createHash('sha256').update(JSON.stringify({ file: launch.file, args: launch.args,
    env: launch.env, adapter: launch.adapter, template: launch.templateHash, cwd: ROOT, timeoutMs, authGeneration })).digest('hex');
  const deadline = new AbortController();
  const callerSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const deadlineTimer = setTimeout(() => deadline.abort(), timeoutMs + 2000);
  deadlineTimer.unref?.();
  try {
    return await probePool.run(key, (workerSignal) => runPhysicalProbe(launch, timeoutMs, workerSignal), { signal: callerSignal });
  } catch (error) {
    return notRun(error, { timedOut: deadline.signal.aborted && !signal?.aborted,
      aborted: !!signal?.aborted, admissionRejected: error.code === 'operation_admission_limit' });
  } finally { clearTimeout(deadlineTimer); }
}

// This promise represents PHYSICAL lifetime, not the HTTP caller's patience.
// Only actual close or a confirmed no-child startup failure frees admission.
function runPhysicalProbe(launch, timeoutMs, signal, probeCwd = ROOT) {
  return new Promise((resolve) => {
    if (admissionClosed) return resolve({ exitCode:-1, stdout:'', stderr:'bridge shutting down', model_invocation:false });
    if (signal.aborted) return resolve({ exitCode: -1, stdout: '', stderr: 'diagnostic cancelled', timedOut: false, aborted: true, model_invocation: false });
    let proc;
    try {
      // detached on POSIX so the timeout kill signals the probe's whole group
      // instead of orphaning whatever it spawned — see the one-shot spawnOpts
      // for why killTree's ps-walk fallback is not equivalent.
      proc = trackChild(spawn(launch.file, launch.args, { cwd: probeCwd, env: launch.env, windowsHide: true, detached: process.platform !== 'win32' }));
    } catch (err) {
      return resolve({ exitCode: -1, stdout: '', stderr: err.message, timedOut: false, model_invocation: false });
    }
    let stdout = '';
    let stderr = '';
    let outputTruncated = false;
    let settled = false;
    let timedOut = false;
    let abortHandler = null;
    const finish = (exitCode, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortHandler) signal?.removeEventListener('abort', abortHandler);
      // Join instead of prefixing: when the child never starts, stderr is '' and
      // the old concatenation produced '\nspawn agy ENOENT', whose FIRST line is
      // empty — and every consumer takes the first line (discoverModels,
      // /api/auth/status). The most common failure on a fresh box, "that CLI is
      // not installed under this name", was therefore recorded as no error at
      // all: model-registry rows landed with error:null and no warning.
      resolve({ exitCode, stdout, stderr: [stderr, error && error.message].filter(Boolean).join('\n'), timedOut, outputTruncated, aborted: !!signal?.aborted, model_invocation: !!proc.pid });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc);
      // The subscriber deadline can stop waiting; physical capacity remains
      // occupied while process termination/pipe cleanup is still in progress.
    }, timeoutMs);
    abortHandler = () => {
      killProcessTree(proc);
    };
    signal?.addEventListener('abort', abortHandler, { once: true });
    if (signal.aborted) abortHandler();
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (d) => { outputTruncated ||= stdout.length + d.length > 32768; stdout = (stdout + d).slice(0, 32768); });
    proc.stderr.on('data', (d) => { outputTruncated ||= stderr.length + d.length > 32768; stderr = (stderr + d).slice(0, 32768); });
    proc.on('error', (err) => { if (!proc.pid) finish(-1, err); else killProcessTree(proc); });
    proc.on('close', (code) => finish(code));
    try { proc.stdin.end(); } catch {}
  });
}

// Latest completed /api/diag snapshot. /api/agents reuses it instead of
// spawning fresh readiness probes on every listing.
let lastDiagnostics = null;

function updateDefaultAccountRuntimeAuth(kind, authenticated) {
  authGeneration += 1;
  if (!kind) return;
  const priorResults = lastDiagnostics?.results && typeof lastDiagnostics.results === 'object'
    ? lastDiagnostics.results : {};
  const prior = priorResults[kind] && typeof priorResults[kind] === 'object'
    ? priorResults[kind] : {};
  lastDiagnostics = {
    at: Date.now(),
    results: {
      ...priorResults,
      [kind]: {
        ...prior,
        transientProbeFailure: false,
        qualificationFailure: null,
        found: true,
        ready: authenticated,
        authFailed: !authenticated,
        authAuthoritative: true,
        detail: authenticated
          ? 'authenticated by successful default-account dispatch'
          : 'default account authentication failed during live dispatch',
      },
    },
  };
}

function armDefaultAccountRuntimeAuthRetry(kind) {
  authGeneration += 1;
  answerHealthEpoch += 1;
  const priorResults = lastDiagnostics?.results && typeof lastDiagnostics.results === 'object'
    ? lastDiagnostics.results : {};
  const prior = priorResults[kind] && typeof priorResults[kind] === 'object'
    ? priorResults[kind] : {};
  // Pending is intentionally neither ready nor signed out. The operator action
  // authorizes one live validation; only that dispatch may prove success.
  lastDiagnostics = {
    at: Date.now(),
    results: {
      ...priorResults,
      [kind]: {
        ...prior,
        transientProbeFailure: false,
        qualificationFailure: null,
        ready: null,
        authFailed: false,
        authAuthoritative: false,
        detail: 'operator requested an authentication retry; live validation is pending',
      },
    },
  };
}

// A refreshed provider probe is the generic positive signal that the implicit
// credential home was repaired. Keep the persisted managed-default quarantine
// aligned with that live evidence; linked account markers remain independent.
function reconcileManagedDefaultAuth(cfg, results) {
  let changed = false;
  for (const [kind, result] of Object.entries(results || {})) {
    const entry = cfg?.[kind];
    if (!entry || !providerAccounts.credentialEnvFor(entry) || !result?.found
      || entry.probe_auth_authoritative !== true || result.authAuthoritative !== true || result.transientProbeFailure) continue;
    try {
      const mutation = result.ready === true
        ? providerAccounts.clearAccountAuthFailure(
            DATA_DIR, kind, providerAccounts.DEFAULT_ACCOUNT_ID,
          )
        : result.authFailed === true
          ? providerAccounts.noteAccountAuthFailure(
              DATA_DIR, kind, providerAccounts.DEFAULT_ACCOUNT_ID, entry,
            )
          : null;
      changed = !!mutation || changed;
    } catch { /* diagnostics must still return when account authority needs repair */ }
  }
  if (changed) invalidateAccountRegistry();
}

const PROVIDER_TAG_RE = /^[a-z][a-z0-9-]{0,23}$/;
const MAX_PROVIDER_TAGS = 16;

// An "AI provider" is any configured entry with a one-shot path. Plain
// PowerShell (interactive-only, no oneshot slots) is deliberately excluded.
function isAiProviderEntry(kind, entry) {
  if (!entry || typeof entry !== 'object' || kind.startsWith('_')) return false;
  return !!(entry.oneshot_adapter ||
    (Array.isArray(entry.oneshot_safe) && entry.oneshot_safe.length) ||
    (Array.isArray(entry.oneshot_dangerous) && entry.oneshot_dangerous.length));
}

function planningFilesystemAuthority(body = {}) {
  const dangerous = body?.dangerous === true;
  const acknowledged = body?.acknowledgeFilesystemWrites === true;
  if (dangerous && !acknowledged) {
    throw new Error('dangerous=true planning requires acknowledgeFilesystemWrites=true');
  }
  if (!dangerous && acknowledged) {
    throw new Error('acknowledgeFilesystemWrites is valid only with dangerous=true');
  }
  return { dangerous, acknowledged };
}

function runtimeFilesystemPolicyEntry(entry = {}) {
  return process.env.NODE_ENV === 'test' && entry.oneshot_safe_filesystem_policy == null
    ? { ...entry, oneshot_safe_filesystem_policy: 'read_only_enforced' }
    : entry;
}

function applyFilesystemEligibilityToDiagnostics(diagnostics = {}, cfg = {}, { dangerous = false } = {}) {
  const out = {};
  const skipped = [];
  const kinds = new Set([...Object.keys(diagnostics || {}), ...Object.keys(cfg || {}).filter((kind) => !kind.startsWith('_'))]);
  for (const kind of kinds) {
    const prior = diagnostics?.[kind] && typeof diagnostics[kind] === 'object' ? diagnostics[kind] : {};
    if (!isAiProviderEntry(kind, cfg[kind])) {
      out[kind] = { ...prior };
      continue;
    }
    const eligibility = providerFilesystemEligibility(runtimeFilesystemPolicyEntry(cfg[kind] || {}), { dangerous });
    const transportReady = prior.ready ?? null;
    const executionReady = transportReady === false ? false : eligibility.eligible;
    out[kind] = {
      ...prior,
      safeFilesystem: eligibility,
      executionReady,
      safeReady: dangerous ? null : executionReady,
      executionDetail: executionReady ? (prior.detail || '')
        : (eligibility.blockedReason || prior.detail || 'provider is not executable'),
    };
    if (!executionReady && eligibility.blockedReason) {
      skipped.push({ kind, reason: eligibility.blockedReason, policy: eligibility.policy });
    }
  }
  return { diagnostics: out, skipped, dangerous };
}

function applyGroundingEligibilityToDiagnostics(diagnostics, cfg, body, snapshot) {
  const out = {}, skipped = [];
  for (const [kind, prior] of Object.entries(diagnostics)) {
    const grounding = checkGrounding({ ...body, cwdExplicit: typeof body.cwd === 'string' && !!body.cwd.trim(), prompt: body.task, cwd: snapshot.resolved,
      cwdIdentityHash: snapshot.cwdIdentityHash, seat: kind, seatConfig: cfg[kind] || {}, dangerous: body.dangerous === true });
    out[kind] = grounding.allowed ? { ...prior, grounding }
      : { ...prior, grounding, executionReady: false, executionDetail: grounding.reason, ready: false };
    if (!grounding.allowed) skipped.push({ kind, reason: grounding.reason, remedy: grounding.remedy });
    else if (prior.executionReady !== false && isAiProviderEntry(kind, cfg[kind])) {
      try {
        validateProviderIntent({ ...body, kind, prompt: body.task, dangerous: body.dangerous === true }, cfg, snapshot, 'plan');
      } catch (error) {
        const validation = error.validation || { code: 'invalid_provider_controls', field: 'provider', reason: error.message, retryable: false };
        out[kind] = { ...out[kind], executionReady: false, ready: false, executionDetail: validation.reason, intentValidation: validation };
        skipped.push({ kind, reason: validation.reason, validation });
      }
    }
  }
  return { diagnostics: out, skipped };
}

function invocationCapabilitiesFor(cfg, dangerous) {
  return Object.fromEntries(Object.entries(cfg).filter(([kind]) => !kind.startsWith('_'))
    .map(([kind, entry]) => [kind, entry?.oneshot_capabilities?.[dangerous ? 'dangerous' : 'safe'] || []]));
}

const answerHealthObservations = new Map();
const activeAnswerProbes = new Set();
function answerObservationGeneration() {
  return `${answerHealthEpoch}:${crypto.createHash('sha256').update(JSON.stringify(loadConfig())).digest('hex')}`;
}
function readAnswerHealth(kind) {
  const stored = answerHealthObservations.get(kind);
  if (!stored) return { status: 'unknown', checkedAt: null };
  const current = stored.generation === answerObservationGeneration() && stored.health.expiresAt > Date.now();
  return { ...stored.health, freshness: current ? 'current' : 'stale' };
}

function agentSummary(kind, entry) {
  const diag = lastDiagnostics?.results?.[kind] || null;
  const safeFilesystem = diag?.safeFilesystem || providerFilesystemEligibility(runtimeFilesystemPolicyEntry(entry));
  return {
    id: kind,
    label: entry.label || kind,
    model: entry.model || null,
    tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => PROVIDER_TAG_RE.test(String(tag))) : [],
    autoRoute: entry.autoRoute !== false,
    usageCapability: diag?.usageCapability || providerUsageCapability(entry),
    answerHealth: readAnswerHealth(kind),
    safeOneShot: {
      ...safeFilesystem,
      ready: diag?.safeReady ?? ((diag?.ready ?? null) === false ? false : safeFilesystem.eligible),
    },
    readiness: diag ? {
      found: diag.found ?? null,
      ready: diag.ready ?? null,
      safeReady: diag.safeReady ?? null,
      detail: diag.detail || '',
      checkedAt: new Date(lastDiagnostics.at).toISOString(),
    } : null,
  };
}

async function readOllamaTags(tagsUrl, signal) {
  if (admissionClosed) return { completed:false, error:'bridge shutting down', admissionRejected:true };
  const key = crypto.createHash('sha256').update(JSON.stringify({
    type: 'ollama_tags', url: tagsUrl.href, timeoutMs: 4000, maxBytes: 1048576, redirect: 'manual',
  })).digest('hex');
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 6000);
  timer.unref?.();
  try {
    return await probePool.run(key, (workerSignal) => admissionClosed
      ? { completed:false, error:'bridge shutting down', admissionRejected:true }
      : readBoundedJson(tagsUrl, { signal: workerSignal }),
      { signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal });
  } catch (error) {
    return { completed: false, error: error.message, aborted: !!signal?.aborted,
      timedOut: deadline.signal.aborted && !signal?.aborted,
      admissionRejected: error.code === 'operation_admission_limit' };
  } finally { clearTimeout(timer); }
}

async function probeOllamaReadiness(entry, signal) {
  let found = false;
  let ready = false;
  let detail = '';
  let runtimeVersion = '';
  let transientProbeFailure = false;
  const model = entry.model || entry.oneshot_model
    || (Array.isArray(entry.safe) ? entry.safe[2] : '') || '';
  try {
    const base = localOllamaUrl();
    const tagsUrl = new URL('/api/tags', base.origin);
    const resp = await readOllamaTags(tagsUrl, signal);
    found = !!resp.status;
    transientProbeFailure = !resp.completed;
    if (!resp.completed) {
      detail = resp.timedOut ? 'ollama metadata read timed out' : resp.error || 'ollama metadata read cancelled';
    } else if (resp.status !== 200) {
      detail = `ollama daemon at ${base.origin} returned HTTP ${resp.status}`;
    } else {
      const body = resp.body;
      const names = Array.isArray(body?.models) ? body.models.map((item) => String(item?.name || '')) : [];
      runtimeVersion = `${names.length} model(s) loaded`;
      ready = !model || names.some((name) => name === model
        || name.split(':')[0] === String(model).split(':')[0]);
      detail = ready
        ? `daemon up at ${base.origin} with ${model || 'any model'}`
        : `daemon up at ${base.origin} but ${model} is not pulled (have: ${names.slice(0, 4).join(', ') || 'none'})`;
    }
  } catch (err) {
    transientProbeFailure = true;
    detail = err.name === 'TimeoutError'
      ? `no ollama daemon answering at ${String(envFirst('RELAYBRIDGE_OLLAMA_URL', 'PS_BRIDGE_OLLAMA_URL') || 'http://127.0.0.1:11434')} (timed out)`
      : `no ollama daemon reachable: ${err.message}`;
  }
  return {
    binary: null,
    found,
    ready,
    paths: [],
    label: entry.label,
    detail,
    probeExitCode: null,
    runtimeVersion,
    transientProbeFailure,
    authFailed: false,
    authAuthoritative: false,
    usageCapability: providerUsageCapability(entry, { runtimeVersion }),
  };
}

async function probeHostedReadiness(kind, entry, signal, model = entry.model) {
  let key, chat;
  const capturedConfig = loadConfig();
  if (JSON.stringify(capturedConfig[kind]) !== JSON.stringify(entry)) return { found: false, ready: false,
    modelCatalog: { status: 'unknown', diagnosticCode: 'catalog_identity_changed', model }, detail: 'Catalog configuration changed; refresh again' };
  const generation = diagnosticGeneration(capturedConfig);
  try { chat = hostedChatUrl(entry); key = hostedApiKey(entry); }
  catch (error) { return { found: false, ready: false, label: entry.label,
    detail: error.code === 'hosted_endpoint_blocked' ? error.message : 'Hosted endpoint or credential unavailable',
    modelCatalog: { status: 'unknown', diagnosticCode: error.code === 'hosted_endpoint_blocked' ? error.code : 'catalog_configuration_unavailable', model } }; }
  const catalog = await hostedCatalog.check({ chatUrl: chat.href, modelsUrl: entry.models_url, key, model, generation, signal,
    currentIdentity: () => {
      try { const cfg = loadConfig(), fresh = cfg[kind]; const currentKey = hostedApiKey(fresh);
        return !admissionClosed && generation === diagnosticGeneration(cfg) && currentKey.name === key.name && currentKey.value === key.value;
      } catch { return false; }
    },
  });
  return { binary: null, paths: [], found: true, ready: catalog.status === 'available', label: entry.label,
    detail: catalog.status === 'available' ? 'Configured model appears in the authenticated catalog; quota and answers remain untested'
      : catalog.diagnosticCode || 'model catalog unavailable', modelCatalog: catalog,
    authFailed: catalog.status === 'auth_failed', authAuthoritative: catalog.status === 'auth_failed',
    transientProbeFailure: false, usageCapability: providerUsageCapability(entry) };
}

async function coldPlanningDiagnostics(cfg, pathDetail, signal, intent = {}) {
  const env = buildEnv();
  const pairs = await Promise.all(Object.keys(cfg).filter((kind) => !kind.startsWith('_')).map(async (kind) => {
    const entry = cfg[kind];
    if (entry.oneshot_adapter === 'openai_chat_api') {
      try {
        const controls = resolveProviderControls({ kind, entry, registry: null,
          slot: intent.dangerous === true ? entry.oneshot_dangerous : entry.oneshot_safe,
          taskTier: intent.taskTier, modelTier: intent.modelTier, model: intent.model, effort: intent.effort,
          execution: intent.execution, dangerous: intent.dangerous === true, maxEffortOverride: intent.maxEffortOverride });
        return [kind, await probeHostedReadiness(kind, entry, signal, controls.execution.model)];
      } catch (error) { return [kind, { found: true, ready: false, detail: error.message, intentValidation: error.validation }]; }
    }
    if (entry.oneshot_adapter === 'ollama_api') {
      return [kind, await probeOllamaReadiness(entry, signal)];
    }
    let found = false;
    try {
      const probeBin = (entry.version_probe || entry.probe || entry.safe || [])[0];
      // resolveExecutable returns an unresolved command unchanged. Only a
      // changed or already-absolute path proves that a CLI transport exists.
      const resolvedProbe = probeBin ? resolveExecutable(probeBin, env) : '';
      found = !!probeBin && (resolvedProbe !== probeBin || path.isAbsolute(resolvedProbe));
    } catch { found = false; }
    return [kind, { found, ready: found, detail: pathDetail }];
  }));
  return Object.fromEntries(pairs);
}

// Live dispatch can update one provider's authentication state before a full
// readiness sweep has ever run. Such a partial snapshot must not make every
// absent provider look eligible. Fill only missing configured keys with cheap
// path/transport evidence and preserve every live result already observed.
async function completePlanningDiagnostics(cfg, existing, pathDetail, signal, intent = {}) {
  const preserved = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...existing } : {};
  for (const kind of Object.keys(preserved)) if (cfg[kind]?.oneshot_adapter === 'openai_chat_api') delete preserved[kind];
  const missingKinds = Object.keys(cfg).filter((kind) => !kind.startsWith('_')
    && !Object.prototype.hasOwnProperty.call(preserved, kind));
  if (!missingKinds.length) return preserved;
  const missingConfig = Object.fromEntries(missingKinds.map((kind) => [kind, cfg[kind]]));
  const missing = await coldPlanningDiagnostics(missingConfig, pathDetail, signal, intent);
  return { ...missing, ...preserved };
}

function normalizeProviderTags(raw) {
  if (!Array.isArray(raw)) throw new Error('tags must be an array of strings');
  if (raw.length > MAX_PROVIDER_TAGS) throw new Error(`tags cannot exceed ${MAX_PROVIDER_TAGS} entries`);
  const tags = [];
  for (const value of raw) {
    if (typeof value !== 'string' || !PROVIDER_TAG_RE.test(value)) {
      throw new Error(`invalid tag ${JSON.stringify(String(value ?? '')).slice(0, 40)}; tags must match ${PROVIDER_TAG_RE}`);
    }
    if (!tags.includes(value)) tags.push(value);
  }
  return tags;
}

// Persist the whole registry atomically with the same 2-space formatting the
// repo file uses. server.js re-reads CONFIG_FILE on every request, so the
// rewrite is also the in-memory routing update.
function saveConfig(cfg) {
  const tempPath = path.join(path.dirname(CONFIG_FILE), `.cli-config.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tempPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    fs.renameSync(tempPath, CONFIG_FILE);
  } finally {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
  }
}

// Resolve the target providers for one broadcast. Explicitly named providers
// are honored even when opt-in (autoRoute:false); tag and all selection always
// skip opt-in hosted quota seats so a broad fan-out cannot silently spend them.
function resolveBroadcastTargets(cfg, { providers, tag, all, dangerous = false } = {}) {
  const aiKinds = Object.entries(cfg).filter(([kind, entry]) => isAiProviderEntry(kind, entry));
  const explicit = Array.isArray(providers) ? [...new Set(providers.map((value) => String(value)))] : [];
  if (explicit.length) {
    const unknown = explicit.filter((kind) => !aiKinds.some(([known]) => known === kind));
    if (unknown.length) throw new Error('unknown or non-AI provider(s): ' + unknown.join(', '));
    return explicit;
  }
  let matched;
  if (typeof tag === 'string' && tag.trim()) {
    matched = aiKinds.filter(([, entry]) => Array.isArray(entry.tags) && entry.tags.includes(tag.trim()));
  } else if (all === true) {
    matched = aiKinds;
  } else {
    matched = [];
  }
  return matched.filter(([, entry]) => entry.autoRoute !== false
    && providerFilesystemEligibility(runtimeFilesystemPolicyEntry(entry), { dangerous }).eligible)
    .map(([kind]) => kind);
}

// Minimal Express-response stand-in that executeOneShot can drive. It captures
// the JSON payload and emits 'finish' so the one-shot admission slot releases
// exactly like it does for a real HTTP response.
class CapturedOneShotResponse extends require('events').EventEmitter {
  constructor() {
    super();
    this.statusCode = 200;
    this.writableEnded = false;
    this.destroyed = false;
    this.done = new Promise((resolve) => { this._resolve = resolve; });
  }
  status(code) { this.statusCode = code; return this; }
  json(payload) {
    if (this.writableEnded) return this;
    this.writableEnded = true;
    this.emit('finish');
    this._resolve({ statusCode: this.statusCode, body: payload });
    return this;
  }
  cancel(reason = 'broadcast client disconnected') {
    if (this.writableEnded) return;
    this.destroyed = true;
    // Emit before marking writableEnded so executeOneShot observes a genuine
    // caller disconnect and terminates the provider process tree.
    this.emit('close');
    this.writableEnded = true;
    this._resolve({ statusCode: 499, body: { error: reason, dropped_out: true, cancelled: true } });
  }
}

// Explicit, fixed, minimal answer test. Passive diagnostics never call this.
app.post('/api/providers/:kind/probe-answer', answerProbeRequestLimit, trackedHandler(async (req, res) => {
  const kind = req.params.kind, body = req.body;
  const allowed = new Set(['confirmQuotaUse', 'expectedAccountId', 'requestId', 'cwd']);
  if (kind !== 'perplexity' || !body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => !allowed.has(key)) || body.confirmQuotaUse !== true
    || typeof body.expectedAccountId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(body.expectedAccountId)) {
    return res.status(400).json({ error: 'Explicit Perplexity answer probe requires confirmQuotaUse=true and an exact expectedAccountId.', model_invocation: false, physical_attempt_count: 0 });
  }
  if (activeAnswerProbes.has(kind)) return res.status(409).json({ error: 'An answer probe is still running or draining.', failureClass: 'answer_probe_busy', model_invocation: false, physical_attempt_count: 0 });
  const cfg = loadConfig(), entry = cfg[kind];
  if (!entry) return res.status(404).json({ error: 'Provider is not configured', model_invocation: false, physical_attempt_count: 0 });
  const generation = answerObservationGeneration();
  const captured = new CapturedOneShotResponse();
  const disconnect = () => { if (!res.writableEnded) captured.cancel('answer probe caller disconnected'); };
  activeAnswerProbes.add(kind); res.once('close', disconnect);
  try {
    await executeOneShot({ kind, prompt: ANSWER_PROMPT, cwd: body.cwd, requestId: body.requestId,
      expectedAccountId: body.expectedAccountId, timeoutMs: 30000, dangerous: false }, captured);
    const outcome = await captured.done, payload = outcome.body;
    const health = answerHealth(payload, { provider: kind, model: payload.route?.resolved_model_identity || entry.model || null,
      accountId: payload.route?.account || body.expectedAccountId, quotaSeat: payload.route?.quota_seat || null });
    if (!captured.destroyed && payload.receiptPersisted === true && generation === answerObservationGeneration()) {
      answerHealthObservations.set(kind, { generation, health });
    } else if (generation !== answerObservationGeneration()) health.freshness = 'stale';
    if (!res.destroyed && !res.writableEnded) res.status(outcome.statusCode).json({
      ok: health.status === 'ready', answerHealth: health, exitCode: payload.exitCode ?? null,
      failureClass: payload.failureClass || null, model_invocation: payload.model_invocation ?? null,
      physical_attempt_count: payload.physical_attempt_count ?? null, usage: payload.usage || null,
      receiptId: payload.receiptId || null, receiptPersisted: payload.receiptPersisted === true,
      requestId: payload.requestId || null, invocationId: payload.invocationId || null, attemptId: payload.attemptId || null,
    });
  } finally {
    res.removeListener('close', disconnect);
    // Logical cancellation is not proof of physical process-tree settlement.
    if (captured._relayLifecycle?.physicalDone) await captured._relayLifecycle.physicalDone;
    activeAnswerProbes.delete(kind);
  }
}));

function writeBroadcastRun(run) {
  const runId = run.runId || `run_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
  const record = {
    runId,
    createdAt: run.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...run,
    runId,
  };
  const tempPath = path.join(RUNS_DIR, `.${runId}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tempPath, JSON.stringify(record, null, 2), 'utf8');
    fs.renameSync(tempPath, path.join(RUNS_DIR, `${runId}.json`));
  } finally {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
  }
  return record;
}

// Resolve the real provider dependency and optionally run its non-mutating
// readiness probe. In particular, Perplexity must prove pwm authentication;
// merely finding node.exe is not an operational signal.
// Activity log: what the UI and the MCP server have each been asking the
// bridge to do. sinceId supports incremental polling.
app.get('/api/telemetry', (req, res) => {
  const limit = Math.max(1, Math.min(Number(req.query.limit) || 120, TELEMETRY_MAX));
  const sinceId = Number(req.query.sinceId) || 0;
  const calls = (sinceId > 0 ? telemetryLog.filter((c) => c.id > sinceId) : telemetryLog).slice(-limit);
  res.json({ ok: true, totals: { ...telemetryTotals }, lastId: telemetrySeq, calls: calls.slice().reverse() });
});

// Vetting endpoint: is that quiet run working, or is it stuck? Returns the
// evidence rather than a guess.
app.post('/api/runs/:runId/cancel', (req, res) => {
  try {
    const result = cancelActiveRun({ runId: req.params.runId, input: req.body, activeRuns, controls: continuityControls,
      append: createDeliveryReceiptSink({ directory: RECEIPTS_DIR, append: appendBridgeReceiptRecord }) });
    res.status(202).json(result);
  } catch (error) { res.status(error.status || 503).json({ error: error.code || 'cancellation_receipt_unavailable', terminationVerified: false }); }
});

app.get('/api/runs/active', (req, res) => {
  const now = Date.now();
  const runs = [];
  for (const run of activeRuns.values()) {
    const snap = run.supervisor.snapshot(now);
    runs.push({
      runId: run.runId, kind: run.kind, route: run.route, pid: run.pid,
      startedAt: new Date(run.startedAt).toISOString(),
      ...snap,
      processCensus: run.processCensus || null,
      processWarnings: run.processWarnings || [],
      nativeTransport: run.nativeTransport || null,
      ...(run.lifecycle ? { transportLifecycle: run.lifecycle.snapshot() } : {}),
      nativeUsage: subscriptionUsage.headroom(run.route.quota_seat || quotaSeatForProvider(run.kind), { model: run.route.requested_model }),
      continuity: { id: run.continuityId || null, handoffPath: run.handoffPath || null },
      assessment: (snap.phase === 'streaming' ? 'producing output right now — leave it alone'
        : snap.phase === 'working' ? 'recently active — still working'
          : snap.phase === 'suspect_loop' ? 'repeating itself — watch this one'
            : snap.phase === 'quiet' || snap.phase === 'quiet_start'
              ? 'Quiet; useful progress is unverified'
              : 'starting up')
        + (snap.adaptive && snap.assessor?.state === 'assessor_disabled' && snap.hardCapRemainingMs == null
          ? ' — automatic stuck detection is unavailable (assessor disabled); token/output budgets, quota reserve and any explicit deadline still apply'
          : ''),
    });
  }
  res.json({ ok: true, count: runs.length, runs });
});

// What models each provider can actually run, plus what each is best at.
app.get('/api/models', trackedHandler(async (req, res) => {
  if (req.query.refresh === '1' || !modelRegistry) {
    try { await discoverModels(); } catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  }
  const cfg = loadConfig();
  res.json({ ok: true, ...(modelRegistry || { providers: {}, warnings: [] }), staleness: modelConfigStaleness(cfg._models || {}) });
}));

app.post('/api/models/refresh', trackedHandler(async (req, res) => {
  try { res.json({ ok: true, ...(await discoverModels()) }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
}));

// Full execution plan for a task: company, model, AND effort together.
// Routing alone answers "which CLI"; that is not enough to avoid waste. Sending
// a CSS tweak to a frontier seat, or arithmetic to a max-effort reasoning model,
// costs real money for no gain. This returns the cheapest capable combination
// and says why, so callers do not have to guess.
async function planTask({ task, requestedEffort = null, kind = null, requestedProviderBudget,
  filesystemAuthority, intent = {}, signal, taskTierOverride = null }) {
  const profiled = compileOutputProfile(task, intent.outputProfile);
  kind = kind || intent.kind || intent.execution?.provider || null;
  requestedEffort = intent.effort ?? requestedEffort;
  validateControlRequest({ ...intent, ...(requestedEffort == null ? {} : { effort: requestedEffort }) });
  const groundingSnapshot = captureAllowedCwdIdentity(intent.cwd);
  checkGrounding({ ...intent, prompt: task, cwdIdentityHash: groundingSnapshot.cwdIdentityHash });
  requestedEffort = requestedEffort == null ? null : normalizeEffort(requestedEffort);
  requestedProviderBudget = validateProviderBudget(requestedProviderBudget === undefined
    ? intent.providerBudget : requestedProviderBudget);
  if (!filesystemAuthority) {
    try { filesystemAuthority = planningFilesystemAuthority(intent); }
    catch (error) { error.statusCode = 400; throw error; }
  }
  const router = await ROUTER_MODULE_PROMISE;
  const cfg = loadConfig();
  const generation = diagnosticGeneration(cfg);
  const effectiveTaskTier = taskTierOverride || router.classifyTask(task).tier;
  let diagnostics = await completePlanningDiagnostics(cfg, lastDiagnostics?.results, 'path-only check', signal, { ...intent, taskTier: effectiveTaskTier });
  if (signal?.aborted) throw Object.assign(new Error('planning request cancelled'), { statusCode: 499 });
  if (generation !== diagnosticGeneration(loadConfig())) {
    throw Object.assign(new Error('diagnostic authority changed; refresh again'), {
      statusCode: 409, code: 'diagnostic_stale',
    });
  }

  const gauges = usageLedger.gaugeAll(seatCostClasses());
  const routingInputs = accountAwareRoutingInputs(cfg, diagnostics, gauges, coolingQuotaStates());
  const fleetInput = applyCooldownsToDiagnostics(routingInputs.diagnostics, routingInputs.cooling, kind ? [kind] : []);
  const vendorQuotaInput = applyVendorQuotaExhaustionToDiagnostics(fleetInput.diagnostics, routingInputs.gauges);
  const filesystemInput = applyFilesystemEligibilityToDiagnostics(vendorQuotaInput.diagnostics, cfg, filesystemAuthority);
  const groundingInput = applyGroundingEligibilityToDiagnostics(filesystemInput.diagnostics, cfg,
    { ...intent, task, prompt: task, taskTier: effectiveTaskTier }, groundingSnapshot);
  diagnostics = groundingInput.diagnostics;
  if (kind && diagnostics[kind]?.grounding?.allowed === false) {
    throw validationError('workspace_grounding', 'kind', diagnostics[kind].grounding.reason + ' ' + diagnostics[kind].grounding.remedy);
  }
  if (kind && diagnostics[kind]?.intentValidation) {
    const diagnostic = diagnostics[kind].intentValidation;
    throw validationError(diagnostic.code, diagnostic.field, diagnostic.reason, diagnostic);
  }
  let route = router.routeTask({ task, diagnostics, dangerous: filesystemAuthority.dangerous,
    invocationCapabilities: invocationCapabilitiesFor(cfg, filesystemAuthority.dangerous), modelTier: intent.modelTier,
    preferredProviders: kind ? [kind] : [] });
  if (taskTierOverride) route = { ...route, classification: { ...route.classification, tier: taskTierOverride } };
  route = levelRouteSelection(route, routingInputs.gauges, seatCostClassMap());
  route.fleetState = {
    cooldownSkipped: fleetInput.skipped,
    vendorQuotaSkipped: vendorQuotaInput.skipped,
    balance: fleetBalance(gauges),
    vendorQuota: vendorQuotaFleet(gauges),
    operatorQuota: operatorQuotaFleet(gauges),
    quotaSeats: currentQuotaSeatGroups(),
    accountSelection: routingInputs.accountSelection,
    filesystemSkipped: filesystemInput.skipped,
    groundingSkipped: groundingInput.skipped,
    filesystemAuthority,
  };
  const plan = buildTaskPlan({ route, config: { ...cfg, _supervisor: { ...cfg._supervisor, adaptive: subscriptionUsage.getSettings().dynamicSupervision } }, registry: modelRegistry,
    requestedEffort, requestedKind: kind, requestedProviderBudget,
    requestedModel: intent.model, requestedModelTier: intent.modelTier,
    requestedExecution: intent.execution, requestedMaxEffortOverride: intent.maxEffortOverride,
    requestedTimeoutMs: intent.timeoutMs, dangerous: filesystemAuthority.dangerous });
  if (kind && plan.primary?.validation) {
    const diagnostic = plan.primary.validation;
    throw validationError(diagnostic.code, diagnostic.field, diagnostic.reason, diagnostic);
  }
  return { plan:{ ...plan, ...(profiled.profile ? { outputProfile:profiled.profile, preparedPrompt:profiled.prompt } : {}) }, fleetState: route.fleetState };
}

app.post('/api/plan', planningRequestLimit, trackedHandler(async (req, res) => {
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  const { task } = req.body || {};
  if (typeof task !== 'string' || !task.trim()) return res.status(400).json({ error: 'task (non-empty string) required' });
  try {
    const { plan, fleetState } = await planTask({ task, intent: req.body || {}, signal: controller.signal });
    if (!res.destroyed && !res.writableEnded) res.json({ ok: true, task: task.slice(0, 400), ...plan, fleetState });
  } catch (error) {
    if (res.destroyed || res.writableEnded) return;
    if (error.validation) return rejectInvalidIntent(res, { ...req.body, prompt: task }, error);
    res.status(error.statusCode || 500).json({ ok: false, error: error.message, ...(error.code ? { errorCode: error.code } : {}) });
  }
}));

// Delegation: classify a task, rank providers by tier, and pick the model
// weight class inside each. Advisory — it returns a plan, it does not dispatch.
app.post('/api/route', planningRequestLimit, trackedHandler(async (req, res) => {
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  const {
    task, diagnostics: supplied, preferKinds, excludeKinds, providerBudget: rawBudget,
    localOnly = false, maxProviders, committeeMode = 'advisory',
  } = req.body || {};
  if (!task || typeof task !== 'string' || !task.trim()) {
    return res.status(400).json({ error: 'task (non-empty string) required' });
  }
  if (maxProviders !== undefined
    && (!Number.isInteger(maxProviders) || maxProviders < 1 || maxProviders > 4)) {
    return res.status(400).json({ error: 'maxProviders must be an integer from 1 to 4' });
  }
  if (!['advisory', 'consensus'].includes(committeeMode)) {
    return res.status(400).json({ error: 'committeeMode must be advisory or consensus' });
  }
  try { validateControlRequest(req.body || {}); compileOutputProfile(task, req.body?.outputProfile); }
  catch (err) { return rejectInvalidIntent(res, { ...req.body, prompt: task }, err); }
  let groundingSnapshot;
  try {
    groundingSnapshot = captureAllowedCwdIdentity(req.body?.cwd);
    checkGrounding({ ...req.body, prompt: task, cwdIdentityHash: groundingSnapshot.cwdIdentityHash });
  } catch (err) { return rejectInvalidIntent(res, { ...req.body, prompt: task }, err); }
  let requestedProviderBudget;
  try {
    requestedProviderBudget = validateProviderBudget(rawBudget);
  } catch (err) {
    return rejectInvalidIntent(res, { ...req.body, prompt: task }, err);
  }
  let filesystemAuthority;
  try { filesystemAuthority = planningFilesystemAuthority(req.body || {}); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  try {
    const router = await ROUTER_MODULE_PROMISE;
    const cfg = loadConfig();
    const generation = diagnosticGeneration(cfg);
    let diagnostics = await completePlanningDiagnostics(
      cfg,
      supplied && typeof supplied === 'object' ? supplied : lastDiagnostics?.results,
      'path-only check; run /api/diag for auth status',
      controller.signal, { ...req.body, taskTier: req.body.taskTier || router.classifyTask(task).tier },
    );
    if (controller.signal.aborted) return;
    if (generation !== diagnosticGeneration(loadConfig())) {
      return res.status(409).json({ error: 'diagnostic authority changed; refresh again', errorCode: 'diagnostic_stale' });
    }
    const explicitKinds = Array.isArray(preferKinds) ? preferKinds : [];
    const gauges = usageLedger.gaugeAll(seatCostClasses());
    const routingInputs = accountAwareRoutingInputs(cfg, diagnostics, gauges, coolingQuotaStates());
    const fleetInput = applyCooldownsToDiagnostics(
      routingInputs.diagnostics, routingInputs.cooling, explicitKinds,
    );
    const vendorQuotaInput = applyVendorQuotaExhaustionToDiagnostics(
      fleetInput.diagnostics, routingInputs.gauges,
    );
    const filesystemInput = applyFilesystemEligibilityToDiagnostics(vendorQuotaInput.diagnostics, cfg, filesystemAuthority);
    const groundingInput = applyGroundingEligibilityToDiagnostics(filesystemInput.diagnostics, cfg, { ...req.body, taskTier: router.classifyTask(task).tier }, groundingSnapshot);
    diagnostics = groundingInput.diagnostics;
    let route = router.routeTask({
      task, diagnostics,
      invocationCapabilities: invocationCapabilitiesFor(cfg, filesystemAuthority.dangerous), modelTier: req.body?.modelTier,
      dangerous: filesystemAuthority.dangerous,
      preferredProviders: explicitKinds.length ? explicitKinds : undefined,
      excludedProviders: Array.isArray(excludeKinds) ? excludeKinds : undefined,
      localOnly: localOnly === true,
      maxProviders,
      committeeMode,
    });
    route = levelRouteSelection(route, routingInputs.gauges, seatCostClassMap());
    route.fleetState = {
      cooldownSkipped: fleetInput.skipped,
      vendorQuotaSkipped: vendorQuotaInput.skipped,
      balance: fleetBalance(gauges),
      vendorQuota: vendorQuotaFleet(gauges),
      operatorQuota: operatorQuotaFleet(gauges),
      quotaSeats: currentQuotaSeatGroups(),
      accountSelection: routingInputs.accountSelection,
      filesystemSkipped: filesystemInput.skipped,
      groundingSkipped: groundingInput.skipped,
      filesystemAuthority,
    };
    const taskTier = route.classification?.tier;
    const planCandidate = (pick) => {
      const planned = buildTaskPlan({ route: { ...route, selected: [pick] }, config: { ...cfg, _supervisor: { ...cfg._supervisor, adaptive: subscriptionUsage.getSettings().dynamicSupervision } },
        registry: modelRegistry, requestedProviderBudget, requestedEffort: req.body?.effort,
        requestedModel: req.body?.model, requestedModelTier: req.body?.modelTier,
        requestedTimeoutMs: req.body?.timeoutMs,
        dangerous: filesystemAuthority.dangerous }).primary;
      return {
        ...pick,
        modelTier: planned.modelTier, model: planned.model, modelArgs: planned.args,
        modelSource: planned.execution ? 'execution_contract' : null,
        modelNote: planned.validation?.reason || null, execution: planned.execution,
        effort: planned.effort, appliedEffort: planned.appliedEffort,
        effortMethod: planned.effortMethod, effortFallbackReason: planned.effortFallbackReason,
        validation: planned.validation, blocked: planned.blocked, ready: planned.ready,
        eligible: pick.eligible && planned.eligible, ineligibilityReasons: [...new Set([...(pick.ineligibilityReasons || []), ...planned.ineligibilityReasons])],
        providerBudget: planned.providerBudget,
        effectiveTimeoutMs: planned.effectiveTimeoutMs, cliDeadline: planned.cliDeadline,
      };
    };
    const selected = (route.selected || []).map(planCandidate);
    const candidates = (route.candidates || []).map(planCandidate);
    res.json({ ok: true, ...route, selected, candidates, modelTier: modelTierForTaskTier(taskTier), modelConfig: modelConfigStaleness(cfg._models || {}) });
  } catch (err) {
    if (!res.destroyed && !res.writableEnded) res.status(500).json({ ok: false, error: err.message });
  }
}));

// Which providers are installed but not signed in. "found && !ready" is exactly
// that state: the CLI resolves on PATH but its own probe reports no session.
// Returns the interactive login command so the UI can offer a sign-in terminal
// instead of letting the next call fail.
function signedOutProviders(diagnostics, cfg) {
  const results = diagnostics?.results || diagnostics || {};
  const out = [];
  for (const [kind, info] of Object.entries(results)) {
    if (!info || !info.found || info.ready || info.authFailed !== true || info.transientProbeFailure) continue;
    const entry = cfg[kind];
    if (!entry) continue;
    out.push({
      kind,
      label: entry.label || kind,
      detail: info.detail || '',
      loginCommand: Array.isArray(entry.login_command) ? entry.login_command : null,
      canSignIn: Array.isArray(entry.login_command) && entry.login_command.length > 0,
    });
  }
  return out;
}

const AUTH_FAILURE_RE = /(?:not (?:logged|signed) in|not authenticated|unauthenticated|authentication required|please (?:log|sign) in|login required|no active (?:session|account)|invalid (?:api key|credentials)|"loggedIn"\s*:\s*false)/i;
function probeIndicatesAuthFailure(text) {
  return AUTH_FAILURE_RE.test(String(text || ''));
}

function probeReadiness(entry, probe, text) {
  const completed = probe.model_invocation !== false && !probe.timedOut && !probe.aborted && !probe.admissionRejected;
  const normalized = text.toLowerCase();
  const expected = !entry.probe_expect || normalized.includes(String(entry.probe_expect).toLowerCase());
  const rejected = (Array.isArray(entry.probe_reject) ? entry.probe_reject : [])
    .some(value => normalized.includes(String(value).toLowerCase()));
  return { completed, ready:completed && probe.exitCode === 0 && expected && !rejected };
}

app.get('/api/auth/status', diagnosticRequestLimit, trackedHandler(async (req, res) => {
  const cfg = loadConfig();
  const generation = diagnosticGeneration(cfg);
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  let diagnostics = lastDiagnostics;
  // Only probe when asked or when nothing has been checked yet: a readiness
  // sweep spawns one process per provider and should not run on every poll.
  if (req.query.refresh === '1' || !diagnostics) {
    try {
      const env = buildEnv();
      const kinds = Object.keys(cfg).filter((k) => !k.startsWith('_') && k !== 'powershell');
      const pairs = await Promise.all(kinds.map(async (kind) => {
        const entry = cfg[kind];
        if (entry?.oneshot_adapter === 'openai_chat_api') return [kind, await probeHostedReadiness(kind, entry, controller.signal)];
        if (entry?.oneshot_adapter === 'ollama_api') {
          return [kind, await probeOllamaReadiness(entry, controller.signal)];
        }
        if (!entry || !Array.isArray(entry.probe) || !entry.probe.length) return [kind, null];
        let found = false;
        try {
          const probeBin = (entry.version_probe || entry.probe || entry.safe || [])[0];
          // resolveExecutable returns the command UNCHANGED when it cannot
          // resolve it, and a non-empty string is truthy — so the old
          // `!!resolveExecutable(...)` was true for every provider, including
          // ones that are not installed. Compare against the input the way the
          // main /api/diag sweep does.
          const resolvedProbe = probeBin ? resolveExecutable(probeBin, env) : '';
          found = !!probeBin && (resolvedProbe !== probeBin || path.isAbsolute(resolvedProbe));
        } catch { found = false; }
        if (!found) return [kind, { found: false, ready: false, detail: 'not installed' }];
        const result = await runProbe(entry.probe, Number(entry.probe_timeout_ms || 30000), entry.strip_env || [], controller.signal);
        const probeText = cleanOutput([result.stdout, result.stderr].filter(Boolean).join('\n'));
        const { completed, ready } = probeReadiness(entry, result, probeText);
        return [kind, {
          found: true,
          ready,
          authFailed: completed && !ready && probeIndicatesAuthFailure(probeText),
          authAuthoritative: completed && entry.probe_auth_authoritative === true,
          qualificationFailure: result.validation || null,
          transientProbeFailure: result.admissionRejected || result.aborted || result.timedOut || result.model_invocation === false,
          detail: ready
            ? String(entry.probe_success_detail || (entry.probe_auth_authoritative === true
              ? 'authenticated' : 'probe passed; authentication unverified')).slice(0, 160)
            : (entry.probe_redact ? 'readiness check failed' : probeText.split('\n')[0].slice(0, 160)),
        }];
      }));
      const refreshedResults = Object.fromEntries(pairs.filter(([, v]) => v));
      if (controller.signal.aborted) return;
      if (generation !== diagnosticGeneration(loadConfig())) {
        return res.status(409).json({ error: 'diagnostic authority changed; refresh again', errorCode: 'diagnostic_stale' });
      }
      const authoritativeRefresh = Object.fromEntries(Object.entries(refreshedResults).filter(([, value]) => !value.transientProbeFailure));
      for (const [kind, value] of Object.entries(refreshedResults)) {
        if (value.transientProbeFailure && lastDiagnostics?.results?.[kind]) {
          refreshedResults[kind] = lastDiagnostics.results[kind];
        }
      }
      reconcileManagedDefaultAuth(cfg, authoritativeRefresh);
      diagnostics = { at: Date.now(), results: refreshedResults };
      lastDiagnostics = diagnostics;
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  const signedOut = signedOutProviders(diagnostics, cfg);
  // Credential-location diagnostics. Repeated "please sign in" almost always
  // means the CLI is reading a different profile than the one you logged into —
  // typically because the bridge was started elevated once and unelevated
  // another time, which changes USERPROFILE and therefore the credential path.
  // Reporting what the bridge's children actually see turns that into a
  // checkable fact instead of a guess.
  const childEnv = buildEnv();
  const homeDir = childEnv.USERPROFILE || childEnv.HOME || '';
  const credentialPaths = {
    claude: path.join(homeDir, '.claude', '.credentials.json'),
    codex: path.join(homeDir, '.codex', 'auth.json'),
    cursor: path.join(homeDir, '.cursor', 'cli-config.json'),
  };
  const credentials = {};
  for (const [kind, file] of Object.entries(credentialPaths)) {
    let exists = false;
    try { exists = fs.existsSync(file); } catch { exists = false; }
    credentials[kind] = { path: file, exists };
  }
  res.json({
    ok: true,
    checkedAt: diagnostics?.at ? new Date(diagnostics.at).toISOString() : null,
    signedOutCount: signedOut.length,
    signedOut,
    credentialHome: homeDir,
    bridgeHome: process.env.USERPROFILE || process.env.HOME || '',
    // When these differ, children look for credentials somewhere the sign-in
    // never wrote, and every call will report signed-out however often you log in.
    homeMismatch: (process.env.USERPROFILE || process.env.HOME || '') !== homeDir,
    credentials,
  });
}));

app.get('/api/diag', diagnosticRequestLimit, trackedHandler(async (req, res) => {
  const controller = new AbortController();
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      controller.abort(new Error('diagnostic client disconnected'));
    }
  });
  const cfg = loadConfig();
  const generation = diagnosticGeneration(cfg);
  const env = buildEnv();
  const kinds = Object.keys(cfg).filter((k) => !k.startsWith('_'));
  const pairs = await Promise.all(kinds.map(async (kind) => {
    let entry = cfg[kind];
    // Off Windows the PowerShell seat opens the platform shell (see
    // createSessionFromKind), so diagnose that shell rather than reporting a
    // missing powershell.exe for a terminal that works.
    if (kind === 'powershell' && process.platform !== 'win32') {
      try { entry = { ...entry, ...platform.platformShellEntry() }; } catch { /* no usable shell: keep the configured entry */ }
    }
    if (entry.oneshot_adapter === 'openai_chat_api') return [kind, await probeHostedReadiness(kind, entry, controller.signal)];
    // Probe the transport that actually executes. These seats run over
    // localOllamaUrl() HTTP, but their configured probe shells out to the
    // ollama binary — so a machine with the CLI installed and the daemon down
    // reported ready and then failed every dispatch with "fetch failed". Worse,
    // routing-policy scores local seats +30 and a "live diagnostic ready" seat
    // +20, so those dead seats won the default utility route.
    if (entry.oneshot_adapter === 'ollama_api') {
      return [kind, await probeOllamaReadiness(entry, controller.signal)];
    }
    const binary = entry.diagnostic_binary ||
      (entry.safe && entry.safe[0]) || (entry.dangerous && entry.dangerous[0]);
    if (!binary) return [kind, { binary: null, found: false, ready: false, paths: [], label: entry.label }];
    const resolvedInfo = resolveExecutableInfo(binary, env);
    const resolved = resolvedInfo.resolved;
    const found = resolved !== binary || path.isAbsolute(resolved) && fs.existsSync(resolved);
    let ready = found;
    let detail = '';
    let probeExitCode = null;
    let authFailed = false;
    // Say WHY a CLI that is plainly on PATH is not being offered, instead of
    // reporting a bare "not installed" the operator cannot act on.
    if (!found && resolvedInfo.interopSkipped.length) {
      detail = `found only as a Windows binary (${resolvedInfo.interopSkipped[0]}) — `
        + 'install the native Linux CLI, or set RELAYBRIDGE_ALLOW_WIN_INTEROP=1 to use it over WSL interop';
    }
    // Authentication and version probes are independent read-only calls. Run
    // them under one wall-clock envelope instead of spending up to 30s and
    // then another 15s sequentially; the MCP diagnostic deadline can now cover
    // every server-legal probe plus process-close grace.
    const [probe, versionProbe] = await Promise.all([
      found && Array.isArray(entry.probe) && entry.probe.length
        ? runProbe(entry.probe, Number(entry.probe_timeout_ms || 30000), entry.strip_env || [], controller.signal)
        : Promise.resolve(null),
      found && Array.isArray(entry.version_probe) && entry.version_probe.length
        ? runProbe(entry.version_probe, 15000, entry.strip_env || [], controller.signal)
        : Promise.resolve(null),
    ]);
    if (probe) {
      probeExitCode = probe.exitCode;
      const probeText = cleanOutput([probe.stdout, probe.stderr].filter(Boolean).join('\n'));
      const readiness = probeReadiness(entry, probe, probeText);
      ready = readiness.ready;
      authFailed = readiness.completed && !ready && probeIndicatesAuthFailure(probeText);
      detail = ready && entry.probe_success_detail
        ? String(entry.probe_success_detail).slice(0, 300)
        : (entry.probe_redact ? (ready ? 'readiness check passed' : 'readiness check failed') : probeText.split('\n')[0].slice(0, 300));
      if (probe.timedOut) detail = 'readiness check timed out';
      if (probe.aborted) detail = 'readiness check cancelled';
      if (probe.validation) detail = `${probe.code}: ${probe.validation.reason}`;
    }
    let runtimeVersion = '';
    if (versionProbe) {
      if (!versionProbe.timedOut && versionProbe.exitCode === 0) {
        runtimeVersion = cleanOutput(versionProbe.stdout || versionProbe.stderr).split('\n')[0].slice(0, 200);
      }
    }
    return [kind, {
      binary,
      found,
      ready,
      paths: found ? [resolved] : [],
      label: entry.label,
      detail,
      probeExitCode,
      authFailed,
      authAuthoritative: !!probe && probe.model_invocation !== false && !probe.timedOut && !probe.aborted && !probe.admissionRejected
        && entry.probe_auth_authoritative === true,
      qualificationFailure: probe?.validation || versionProbe?.validation || null,
      transientProbeFailure: probe?.admissionRejected || probe?.aborted || probe?.timedOut || probe?.model_invocation === false,
      runtimeVersion,
      usageCapability: providerUsageCapability(entry, { runtimeVersion }),
    }];
  }));
  const rawResults = Object.fromEntries(pairs.map(([kind, value]) => [kind, { ...value, answerHealth: readAnswerHealth(kind) }]));
  const results = applyFilesystemEligibilityToDiagnostics(rawResults, cfg).diagnostics;
  if (!clientGone && generation !== diagnosticGeneration(loadConfig())) {
    return res.status(409).json({ error: 'diagnostic authority changed; refresh again', errorCode: 'diagnostic_stale' });
  }
  if (!controller.signal.aborted && generation === diagnosticGeneration(loadConfig())) {
    reconcileManagedDefaultAuth(cfg, results);
    lastDiagnostics = { at: Date.now(), results: Object.fromEntries(Object.entries(results).map(([kind, value]) => [kind,
      value.transientProbeFailure && lastDiagnostics?.results?.[kind] ? lastDiagnostics.results[kind] : value])) };
  }
  if (!clientGone && !res.writableEnded) {
    let routing = null;
    try {
      const gauges = usageLedger.gaugeAll(seatCostClasses());
      const accountInputs = accountAwareRoutingInputs(cfg, results, gauges, coolingQuotaStates());
      const cooldownInput = applyCooldownsToDiagnostics(accountInputs.diagnostics, accountInputs.cooling, []);
      const vendorInput = applyVendorQuotaExhaustionToDiagnostics(
        cooldownInput.diagnostics, accountInputs.gauges,
      );
      const filesystemInput = applyFilesystemEligibilityToDiagnostics(vendorInput.diagnostics, cfg);
      const projectedResults = Object.fromEntries(Object.entries(filesystemInput.diagnostics)
        .map(([kind, info]) => [kind, info && typeof info === 'object' ? {
          ...info,
          answerHealth: readAnswerHealth(kind),
          accountSelection: accountInputs.accountSelection[kind] || null,
        } : info]));
      routing = {
        results: projectedResults,
        accountSelection: accountInputs.accountSelection,
        cooldownSkipped: cooldownInput.skipped,
        vendorQuotaSkipped: vendorInput.skipped,
        filesystemSkipped: filesystemInput.skipped,
      };
    } catch (err) {
      routing = { results, unavailable: true, detail: err.message };
    }
    res.json({ results, routing });
  }
}));

app.get('/api/permissions', (req, res) => {
  res.json({ fullPermissions: state.fullPermissions });
});

app.post('/api/permissions', (req, res) => {
  const v = !!req.body.fullPermissions;
  state.fullPermissions = v;
  saveState(state);
  res.json({ fullPermissions: state.fullPermissions });
});

app.get('/api/sessions', (req, res) => {
  res.json(Array.from(sessions.values()).map((s) => s.meta()));
});

app.post('/api/sessions', (req, res) => {
  try {
    assertNoAllocatedCreditDispatch(req.body?.kind, undefined, req.body);
    const { kind, label, cwd, dangerous, mode } = req.body || {};
    if (!kind) return res.status(400).json({ error: 'kind required' });
    const s = createSessionFromKind(kind, { label, cwd, dangerous, mode });
    res.json(s.meta());
  } catch (err) {
    res.status(400).json({ error: err.message, errorCode: err.code || null, validation: err.validation || null,
      model_invocation: false, physical_attempt_count: 0, token_usage_source: 'not_invoked' });
  }
});

app.delete('/api/sessions/:id', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'not found' });
  s.kill();
  sessions.delete(req.params.id);
  res.json({ ok: true });
});

app.post('/api/sessions/:id/input', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'not found' });
  const result = s.write(req.body.data ?? '', req.body.mode || 'keystrokes');
  res.status(result.ok ? 200 : 409).json(result);
});

app.get('/api/sessions/:id/buffer', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'not found' });
  res.json({
    text: s.buffer.join(''),
    exited: s.exited,
    exitCode: s.exitCode,
  });
});

// One-shot exec â€” for Cowork to run a PowerShell command and get output back.
const EXEC_OUTPUT_MAX = 1048576;
app.post('/api/exec', execRequestLimit, (req, res) => {
  if (!isDirectLoopbackRequest(req)) {
    return res.status(403).json({ error: 'command execution is loopback-only' });
  }
  const { command, shell = 'powershell', timeoutMs = 60000, cwd } = req.body || {};
  if (!command || typeof command !== 'string') {
    return res.status(400).json({ error: 'command (string) required' });
  }
  let execCwd;
  try {
    execCwd = resolveAllowedCwd(cwd);
    ownedExecutionBackend?.assertWorkspaceLaunchAllowed({ cwd: execCwd });
  }
  catch (err) { return res.status(400).json({ error: err.message }); }
  // Route through the platform abstraction rather than hardcoding
  // powershell.exe: off Windows that name only resolves through WSL interop,
  // which runs the caller's command as Win32 PowerShell against a POSIX cwd.
  // buildExecSpawn also sets detached on POSIX, which killProcessTree needs to
  // signal the whole group instead of orphaning grandchildren.
  const built = platform.buildExecSpawn(command, {
    shell,
    cwd: execCwd,
    env: buildEnv(),
  });
  let release;
  try { release = hostExecSlots.acquire(); }
  catch (error) { return rejectOperationAdmission(res, error); }
  let proc;
  try { proc = trackChild(spawn(built.exe, built.args, built.options)); }
  catch (error) {
    release();
    return res.status(500).json({ error: 'command spawn failed', model_invocation: false,
      physical_attempt_count: 0, token_usage_source: 'not_invoked' });
  }
  proc.once('close', release);
  proc.once('error', () => { if (!proc.pid) release(); });
  let stdout = '';
  let stderr = '';
  // 'error' and 'close' can both fire for one spawn (ENOENT emits error, then
  // close), so a single reply guard keeps the second one from throwing
  // ERR_HTTP_HEADERS_SENT out of an EventEmitter callback.
  let settled = false;
  const t = setTimeout(() => {
    killProcessTree(proc);
  }, TIMEOUT_POLICY.normalizeOneShotTimeoutMs(timeoutMs));
  res.on('close', () => { if (!res.writableEnded) killProcessTree(proc); });
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  // Cap the accumulation. A command that streams faster than the timeout grew
  // two JS strings without limit, which is the OOM the one-shot path is
  // hardened against by supervisor.recordOutput and runProbe by its 32 KB
  // ceiling; this route had neither. `truncated` tells the caller the output
  // is short rather than the command being quiet.
  let truncated = false;
  proc.stdout.on('data', (d) => { if (stdout.length + d.length > EXEC_OUTPUT_MAX) truncated = true; stdout = (stdout + d).slice(0, EXEC_OUTPUT_MAX); });
  proc.stderr.on('data', (d) => { if (stderr.length + d.length > EXEC_OUTPUT_MAX) truncated = true; stderr = (stderr + d).slice(0, EXEC_OUTPUT_MAX); });
  proc.on('close', (code) => {
    clearTimeout(t);
    if (settled || res.destroyed) return;
    settled = true;
    res.json({ stdout, stderr, exitCode: code, truncated: truncated || undefined, shell: built.shellKind, shellNote: built.fallbackNote || undefined });
  });
  proc.on('error', (err) => {
    clearTimeout(t);
    if (settled || res.destroyed) return;
    settled = true;
    res.status(500).json({ error: err.message, stdout, stderr });
  });
});


// One-shot AI invocation â€” used by Collab Mode. Spawns the configured CLI in
// non-interactive mode, transports the prompt by stdin/argument/temp file as
// declared in config, and captures full output. Returns
// stdout/stderr/exitCode + heuristic flags (rate_limited, budget_exceeded) so
// the frontend can mark a participant as dropped-out and continue without it.
// The full one-shot execution path, factored out of the route handler so
// /api/broadcast can fan the same prompt out through identical provider
// resolution, admission control, receipts, and cleanup. `res` only needs the
// Express response surface this function touches (status/json/on/once/
// writableEnded/destroyed), so broadcast passes a captured stand-in.
// How long to wait after the child's own 'exit' for the stdio pipes to reach
// EOF before settling anyway. Matches runProbe's 2s post-kill grace.
const ONESHOT_CLOSE_GRACE_MS = 2000;
async function executeOneShot(body, res, privateContext = null) {
  const startedAt = Date.now();
  let releaseAdmission = null;
  const { kind, prompt, timeoutMs, cwd, dangerous } = body || {};
  let fundingDecision = null;

  // Run association for the GitHub tracker: who did this, and any
  // explicit intent. Falls back to the OS account so checkpoint commits
  // are always attributed (maximyz3d / sover / 3DCPAI machines differ).
  const runUser = typeof body?.user === 'string' && body.user.trim()
    ? body.user.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80)
    : os.userInfo().username;
  const runIntent = typeof body?.intent === 'string'
    ? body.intent.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 2000)
    : null;
  const requestId = normalizeOneShotRequestId(body);
  const { invocationId, attemptId } = canonicalAttemptIdentity(requestId);
  const outerReceiptId = normalizeOuterReceiptId(body);
  const rejectBeforeAdmission = (statusCode, failureClass, payload, route = null) => {
    releaseAdmission?.();
    return sendOneShotPreAdmissionRejection(res, {
      statusCode,
      payload,
      kind,
      prompt,
      requestId,
      failureClass,
      startedAt,
      // decisionHash binds the original proposal; these fields describe its rejected admission.
      route: fundingDecision ? { ...(route || {}), funding: { ...fundingDecision, actual: 'none',
        fallbackAuthorized: fundingDecision.fallbackApplied === true, fallbackApplied: false,
        admissionBlockedReason: failureClass, transport: { surface: 'none', kind } } } : route,
    });
  };
  if (admissionClosed) return rejectBeforeAdmission(503, 'bridge_shutting_down', {
    error:'bridge shutting down', retryable:false, model_invocation:false, physical_attempt_count:0,
  });
  // Two timeout regimes compose here. The timeout policy bounds any EXPLICIT
  // caller timeout, so a caller can neither starve a run nor exceed the
  // transport ceiling the MCP client allows. When the caller sends nothing, no
  // separate caller timer is armed; the supervisor still enforces its finite
  // hard cap and liveness limits (lib/run-supervisor.js). HTTP adapters now
  // share that supervisor and own their physical reader lifetime independently
  // of the requesting socket; they never claim process CPU evidence.
  const explicitTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? TIMEOUT_POLICY.normalizeOneShotTimeoutMs(timeoutMs)
    : null;
  if (!kind || typeof prompt !== 'string' || !prompt.trim()) {
    return rejectBeforeAdmission(400, 'validation', { error: 'kind + non-empty prompt required' });
  }
  try { validateWorkspaceWriteContract(body); }
  catch (error) { return rejectBeforeAdmission(error.code === 'filesystem_contract_unsupported' ? 409 : 400,
    error.code, { error: error.message, validation: error.validation, model_invocation: false, physical_attempt_count: 0 }); }
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    return rejectBeforeAdmission(500, 'configuration', { error: `could not load provider configuration: ${err.message}` });
  }
  const entry = cfg[kind];
  try {
    fundingDecision = fundingForRequest(body, cfg);
    if (fundingDecision && privateContext?.requiresOwner) throw Object.assign(new Error('funding_owned_binding_unsupported'), { code: 'funding_owned_binding_unsupported' });
  } catch (error) {
    fundingDecision = error.fundingDecision || fundingDecision;
    return rejectBeforeAdmission(409, error.code, { error: error.message, errorCode: error.code, model_invocation: false, physical_attempt_count: 0 });
  }
  if (!entry) return rejectBeforeAdmission(400, 'validation', { error: 'unknown kind: ' + kind });
  try { assertNoAllocatedCreditDispatch(kind, entry, body); }
  catch (error) { return rejectBeforeAdmission(409, error.code, { error: error.message,
    model_invocation: false, physical_attempt_count: 0 }); }
  // Keep native admission tied to the entry that supplies the launch argv.
  // A later config read must never downgrade an already-selected native launch.
  const nativeDispatchConfig = Object.freeze({ required: isNativeClaudeEntry(entry),
    entryGeneration: claudeEntryGeneration(entry) });
  let requestedProviderBudget;
  try {
    requestedProviderBudget = validateProviderBudget(body?.providerBudget);
  } catch (err) {
    return rejectBeforeAdmission(400, 'validation', { error: err.message, errorCode: err.code, validation: err.validation });
  }
  // A provider-wide readiness probe describes the operator's implicit/default
  // login. Linked credential directories are separate authority domains, so a
  // positive signed-out result excludes only that implicit account; account
  // selection below may still choose a provisioned linked login.
  const readiness = lastDiagnostics?.results?.[kind];
  const defaultAccountSignedOut = !!(readiness && readiness.found
    && !readiness.transientProbeFailure
    && readiness.ready === false && readiness.authFailed === true
    && readiness.authAuthoritative === true
    && Array.isArray(entry.login_command));
  let oneShotEnv;
  try {
    oneShotEnv = normalizeEnvOverrides(entry.oneshot_env);
  } catch (err) {
    return rejectBeforeAdmission(500, 'configuration', { error: `invalid oneshot environment for ${kind}: ${err.message}` });
  }
  // Collab Mode is a discussion, not an agentic task â€” it passes dangerous:false
  // so CLIs run non-agentically (no auto tool/command execution). When the
  // caller doesn't specify, fall back to the global Full Permissions toggle.
  const useDanger = (typeof dangerous === 'boolean') ? dangerous : state.fullPermissions;
  let childProcessPolicy;
  try { childProcessPolicy = validateChildProcessPolicy(body.childProcessPolicy ?? entry.child_process_policy); }
  catch (error) { return rejectBeforeAdmission(400, 'validation', { error: error.message, validation: error.validation }); }
  let filesystemPolicy;
  try {
    // Existing test fixtures predate this mandatory production contract. They
    // execute a local deterministic helper, so treat only missing test policy
    // fields as enforced; explicit fixture policies still exercise fail-close.
    const policyEntry = runtimeFilesystemPolicyEntry(entry);
    filesystemPolicy = resolveFilesystemPolicy(policyEntry, useDanger);
  } catch (err) {
    return rejectBeforeAdmission(500, 'configuration', { error: `invalid safe filesystem policy for ${kind}: ${err.message}` });
  }
  if (!useDanger && filesystemPolicy === 'unverified_provider_policy') {
    return rejectBeforeAdmission(409, 'safe_filesystem_unverified', {
      ok: false,
      error: `${entry.label || kind} has no verified no-write boundary for safe one-shots`,
      remedy: `Configure and test oneshot_safe_filesystem_policy as read_only_enforced or isolated_home. Use dangerous=true only when a human explicitly authorizes persistent writes.`,
      kind,
      dropped_out: true,
      usage: { input_tokens: 0, output_tokens: 0 },
    }, {
      provider: kind,
      dangerous: false,
      filesystem_policy: filesystemPolicy,
      read_only_enforced: false,
      isolated_home: false,
      request_id: requestId,
    });
  }
  const slotRaw = useDanger ? entry.oneshot_dangerous : entry.oneshot_safe;
  if (!slotRaw || !slotRaw.length) {
    return rejectBeforeAdmission(400, 'configuration', { error: 'no oneshot config for ' + kind });
  }
  let controls;
  try {
    controls = resolveProviderControls({ kind, entry, registry: modelRegistry, slot: slotRaw,
      taskTier: body?.taskTier, modelTier: body?.modelTier, model: body?.model,
      effort: body?.effort, maxEffortOverride: body?.maxEffortOverride,
      execution: body?.execution, dangerous: useDanger });
  } catch (error) {
    return rejectBeforeAdmission(400, 'validation', { error: error.message,
      errorCode: error.code || null, validation: error.validation || null });
  }
  const { modelChoice, effortResolution, execution } = controls;
  const supervisorOptions = resolveAttemptTiming({ entry, globals: { ...(cfg._supervisor || {}), adaptive: subscriptionUsage.getSettings().dynamicSupervision },
    providerBudget: requestedProviderBudget, timeoutMs, startedAt,
    taskTier: typeof body?.budgetTaskTier === 'string' ? body.budgetTaskTier : execution.resolvedTaskTier });
  let cliDeadline;
  try { cliDeadline = renderCliDeadline({ entry, slot: controls.slot, supervisorOptions }); }
  catch (error) { return rejectBeforeAdmission(400, 'validation', { error: error.message, errorCode: error.code, validation: error.validation }); }
  const requestedEffort = execution.requestedEffort;
  const tierEffort = execution.effortSource === 'task_tier' ? execution.targetEffort : null;
  const effectiveEffort = execution.targetEffort;
  const effortFallbackReason = execution.effortFallbackReason;
  let slot = resolveSlot(cliDeadline.slot);
  const safePromptPrefix = !useDanger && typeof entry.oneshot_safe_prompt_prefix === 'string'
    ? entry.oneshot_safe_prompt_prefix.trim() : '';
  let preparedPrompt, grounding, outputProfile;
  let resolvedCwd;
  let resolvedCwdIdentity;
  const expectedCwdIdentityHash = body?.expectedCwdIdentityHash;
  const expectedCwdPolicyId = body?.expectedCwdPolicyId;
  if ((expectedCwdIdentityHash !== undefined
      && !/^[0-9a-f]{64}$/.test(String(expectedCwdIdentityHash)))
    || (expectedCwdPolicyId !== undefined
      && !/^[0-9a-f]{64}$/.test(String(expectedCwdPolicyId)))) {
    return rejectBeforeAdmission(400, 'validation', {
      error: 'Expected cwd identity fields must be lowercase SHA-256 identifiers.',
    });
  }
  try {
    resolvedCwdIdentity = captureAllowedCwdIdentity(cwd);
    resolvedCwd = resolvedCwdIdentity.resolved;
    ownedExecutionBackend?.assertWorkspaceLaunchAllowed({ cwd: resolvedCwd, privateContext, dangerous: useDanger });
    if ((expectedCwdPolicyId && expectedCwdPolicyId !== CWD_POLICY_IDENTITY)
      || (expectedCwdIdentityHash
        && expectedCwdIdentityHash !== resolvedCwdIdentity.cwdIdentityHash)) {
      throw cwdIdentityChangedError(
        expectedCwdIdentityHash || resolvedCwdIdentity.cwdIdentityHash,
        resolvedCwdIdentity.cwdIdentityHash,
      );
    }
  } catch (err) {
    return rejectBeforeAdmission(400, 'validation', {
      error: err.validation?.reason || err.message,
      errorCode: err.code || null,
      validation: err.validation || null,
    });
  }
  try {
    const profiled = prepareProfiledGrounding(body, resolvedCwdIdentity, entry, useDanger);
    const grounded = profiled.grounded;
    outputProfile = profiled.compiled.profile;
    grounding = grounded.grounding;
    preparedPrompt = preparePrompt(grounded.prompt, { ...promptTransportLimits(entry, slot), policyPrefix: safePromptPrefix });
    if (body.expectedPromptHash !== undefined && (typeof body.expectedPromptHash !== 'string'
      || !/^[a-f0-9]{64}$/.test(body.expectedPromptHash) || body.expectedPromptHash !== preparedPrompt.evidence.effectiveHash)) {
      throw validationError('prompt_identity_changed', 'expectedPromptHash', 'The final prompt changed after admission. Preview and validate the request again.');
    }
  } catch (err) {
    return rejectBeforeAdmission(400, err.code === 'workspace_grounding' ? 'workspace_grounding' : 'validation', {
      error: err.message, errorCode: err.code, validation: err.validation,
    });
  }
  if (entry.oneshot_adapter === 'openai_chat_api') {
    const controller = new AbortController();
    const disconnect = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', disconnect);
    let readiness;
    try { readiness = await probeHostedReadiness(kind, entry, controller.signal, execution.model); }
    finally { res.removeListener('close', disconnect); }
    if (res.destroyed || controller.signal.aborted) return;
    if (!readiness.ready) return rejectBeforeAdmission(409,
      readiness.modelCatalog?.status === 'unavailable' ? 'model_unavailable' : 'model_catalog_unavailable', {
        error: readiness.detail, modelCatalog: readiness.modelCatalog, model_invocation: false, physical_attempt_count: 0, dropped_out: true,
      });
  }
  const hasPromptFile = preparedPrompt.evidence.transport === 'file';
  // Account selection is part of admission, not spawn setup. If every linked
  // account is disabled, unsigned, or cooling, an empty env would silently run
  // against the operator's default credentials and misattribute the receipt.
  if (body.continuityId) {
    try { continuity.assertOwner(body.continuityId, body.continuityEpoch, { ...body, cwd: resolvedCwd }); }
    catch (error) { return rejectBeforeAdmission(409, 'coordinator_yielded', { error: error.message }); }
  }
  // Readiness can await before a child has a stop hook. Recheck the durable
  // reservation after that wait so cancellation cannot launch late work.
  try { progressAssessor.assertDispatch(body); }
  catch (error) { return rejectBeforeAdmission(409, 'assessment_revoked', { error: error.message }); }
  // Shared writer exclusion: registered coordinators, unified runs and workflow
  // leases hold their workspace. Other plain dangerous one-shots do not, so
  // today's broadcast behavior is unchanged.
  if (useDanger) {
    const holder = plainWriterHolder(resolvedCwd, { privateContext, continuityId: body.continuityId || null });
    if (holder) return rejectBeforeAdmission(409, 'workspace_writer_busy', { error: 'Another writer holds an overlapping workspace.',
      errorCode: 'workspace_writer_busy', holder, model_invocation: false, physical_attempt_count: 0 });
  }
  // An admitted API decision runs the API agent, never a subscription CLI or
  // account. Included API credit is read-only unless this task is a
  // unified-run API contract segment, whose private writer authority lets it
  // edit exactly the run's allowed existing files; production never admits
  // it, because its qualification authority has no adapters. Owner-authorized
  // prepaid is admitted only with a valid private permit for one OpenAI
  // profile, and is always read-only. A unified run selects it only for an
  // explicitly opted-in entry after every listed native seat is positively
  // exhausted, and its private prepaid authority re-proves that exhaustion
  // here, before any provider request. Owner-authorized promotional credit is
  // admitted only with a valid private permit for one Claude profile, only as
  // an explicit read-only one-shot: never a writer, never a unified run.
  if (isApiDecision(fundingDecision)) {
    const refused = { model_invocation: false, physical_attempt_count: 0 };
    const prepaidDecision = fundingDecision.actual === 'authorized_prepaid';
    const promotionalDecision = fundingDecision.actual === 'authorized_promotional';
    let apiWriter = null;
    try { apiWriter = unifiedRuns.apiWriterAuthority(body, privateContext); }
    catch (error) { return rejectBeforeAdmission(409, error.code || 'api_write_unauthorized', { ...refused, error: error.message, errorCode: error.code || null }); }
    if (promotionalDecision) {
      const message = 'Owner-authorized promotional credit runs only the read-only API agent.';
      if (apiWriter) return rejectBeforeAdmission(409, 'api_write_unauthorized', { ...refused, error: message });
      // A unified run may use promotional credit only under a v2 (ledger) permit.
      if (body.unifiedRun !== undefined && !fundingDecision.promotional?.ledger) return rejectBeforeAdmission(409, 'promotional_unified_unsupported', { ...refused,
        error: 'Owner-authorized promotional credit is not available to unified runs without a v2 spend-ledger permit.', errorCode: 'promotional_unified_unsupported' });
      if (useDanger) return rejectBeforeAdmission(409, 'api_agent_read_only', { ...refused, error: message });
    }
    if (prepaidDecision && apiWriter) return rejectBeforeAdmission(409, 'api_write_unauthorized', { ...refused, error: 'Owner-authorized prepaid runs only the read-only API agent.' });
    if (useDanger && !apiWriter) return rejectBeforeAdmission(409, 'api_agent_read_only', { ...refused, error: prepaidDecision
      ? 'Owner-authorized prepaid runs only the read-only API agent.' : 'Included API credit runs only the read-only API agent.' });
    if (apiWriter && !useDanger) return rejectBeforeAdmission(409, 'api_write_unauthorized', { ...refused, error: 'API writer segments run only with dangerous=true.' });
    if ((prepaidDecision || promotionalDecision) && body.unifiedRun !== undefined) {
      // A recovered or unproven subscription seat refuses with failureClass
      // quota_unknown, which hands the run to its next segment boundary.
      try { unifiedRuns.prepaidAuthority(body, privateContext, { decision: fundingDecision }); }
      catch (error) {
        const code = error.code || 'prepaid_authorization_invalid';
        return rejectBeforeAdmission(409, error.failureClass || code, { ...refused, error: error.message, errorCode: code });
      }
    }
    if (admissionClosed) return rejectBeforeAdmission(503, 'bridge_shutting_down', { ...refused, error: 'bridge shutting down', retryable: false });
    const apiProvider = fundingDecision.identity.provider;
    releaseAdmission = acquireOneShot(`api:${apiProvider}`);
    if (!releaseAdmission) {
      return rejectBeforeAdmission(429, 'admission_limit', { ...refused, error: 'provider concurrency limit reached; retry with backoff',
        kind, retryable: true, failureClass: 'admission_limit' });
    }
    const resolveApiDecision = () => fundingForRequest(body, loadConfig());
    try {
      if (resolveApiDecision().decisionHash !== fundingDecision.decisionHash) throw Object.assign(new Error('funding_decision_changed'), { code: 'funding_decision_changed' });
    } catch (error) { return rejectBeforeAdmission(409, error.code, { ...refused, error: error.message, errorCode: error.code }); }
    // The dispatcher now owns the admission and releases it exactly once.
    const ownedRelease = releaseAdmission;
    releaseAdmission = null;
    const apiRoute = { provider: kind, transport: 'api_agent', request_id: requestId, invocation_id: invocationId, attempt_id: attemptId,
      dangerous: !!apiWriter, read_only_enforced: !apiWriter, write_boundary: apiWriter ? { ...API_WRITE_BOUNDARY } : { ...API_READ_ONLY_BOUNDARY },
      prompt_evidence: preparedPrompt.evidence, grounding: grounding || null,
      caller_requested_model: typeof body?.model === 'string' ? body.model : null, requested_model: execution.model, requested_effort: requestedEffort ?? null };
    // Before every patch: the run's private writer authority and every other
    // writer holder are re-proven. Any failure stops further tools.
    const writer = apiWriter ? { allowedWritePaths: [...apiWriter.allowedWritePaths], writePathsHash: apiWriter.writePathsHash,
      execution: { unifiedRunId: apiWriter.runId, segment: apiWriter.segment, taskId: apiWriter.taskId },
      assertHeld: () => {
        let fresh = null;
        try { fresh = unifiedRuns.apiWriterAuthority(body, privateContext); } catch {}
        if (!fresh || fresh.checkpointRunId !== apiWriter.checkpointRunId || fresh.writePathsHash !== apiWriter.writePathsHash
          || plainWriterHolder(resolvedCwd, { privateContext, continuityId: body.continuityId || null })) {
          throw Object.assign(new Error('The workspace writer hold is no longer this segment\'s.'), { code: 'writer_hold_lost' });
        }
      } } : null;
    const dispatcher = createApiAgentDispatcher({ fetchImpl: fetch, store: apiAgentStore, registry: activeRuns,
      readCredential: readApiCredential, supervisorOptions, creditLedger,
      createTools: ({ writer: toolWriter = null } = {}) => createWorkspaceTools({ cwd: resolvedCwd, deniedPaths: [DATA_DIR, CONFIG_FILE, TOKEN_FILE],
        writer: toolWriter,
        revalidateCwd: () => {
          try { revalidateAllowedCwdIdentity(resolvedCwdIdentity); }
          catch (error) { throw Object.assign(new Error('Workspace identity changed.'), { code: 'cwd_identity_changed', cause: error }); }
        } }) });
    try {
      // A CLI seat names models by alias (sonnet/opus/haiku); the API agent needs the concrete API model ID.
      await dispatcher.runApiAgentOneShot({ kind, route: apiRoute, prompt: preparedPrompt.text, model: apiModelForSeatAlias(apiProvider, execution.model),
        effort: requestedEffort ?? null, releaseAdmission: ownedRelease, ...(apiWriter ? { runId: apiWriter.checkpointRunId } : {}),
        // Before every turn: any profile, account, credential, period or
        // prepaid permit change (edit, deletion, revocation, expiry) stops the
        // run with that turn recorded as not_sent.
        reauthorize: () => { try { return resolveApiDecision().decisionHash === fundingDecision.decisionHash; } catch { return false; } },
        admission: { resolveDecision: resolveApiDecision, expectedDecisionHash: fundingDecision.decisionHash,
          cwd: resolvedCwd, cwdIdentityHash: resolvedCwdIdentity.cwdIdentityHash, ...(writer ? { writer } : {}) },
        deliver: receipt => sendOneShotResult(res, receipt, { kind, prompt, route: receipt.route, startedAt, cwd: resolvedCwd, persistAfterDisconnect: true }) });
    } catch (error) {
      if (res.headersSent) { console.warn(`[api-agent] post-delivery error: ${error.code || 'unknown'}`); return; }
      return rejectBeforeAdmission(409, error.code || 'api_dispatch_unavailable', { ...refused, error: error.message,
        errorCode: error.code || null, ...(error.changedFields ? { changedFields: error.changedFields } : {}) });
    }
    return;
  }
  // Private unified-run reserve authority, recomputed at every gate below and
  // during supervision from the queue's own running-task context. A request
  // body alone never grants it, and an invalid claim never falls back to the
  // ordinary or stale-admit rules.
  let unifiedReserve = null;
  try { unifiedReserve = unifiedRuns.reserveAuthority(body, privateContext); }
  catch (error) { return rejectBeforeAdmission(409, error.code || 'reserve_release_unavailable', { error: error.message, model_invocation: false, physical_attempt_count: 0 }); }
  const reserveRefusal = unifiedReserve ? (usage) => {
    try { unifiedRuns.reserveAuthority(body, privateContext, { usage }); return null; }
    catch (error) { return error.code || 'reserve_release_unavailable'; }
  } : null;
  const reserveCheck = reserveRefusal ? (usage) => reserveRefusal(usage) === null : null;
  const dispatchAccount = resolveDispatchAccount(kind, entry, {
    model: execution.model, requiredAccountId: body.expectedAccountId, ignoreNativeReserve: !!unifiedReserve,
    unavailableAccountIds: defaultAccountSignedOut
      ? new Set([providerAccounts.DEFAULT_ACCOUNT_ID]) : new Set(),
  });
  if (dispatchAccount.exhausted) {
    if (defaultAccountSignedOut && !dispatchAccount.resolutionError
      && !dispatchAccount.providerManaged) {
      return rejectBeforeAdmission(409, 'auth', {
        ok: false,
        auth_required: true,
        kind,
        label: entry.label || kind,
        login_command: entry.login_command,
        detail: readiness.detail || 'the provider CLI reports no active session',
        error: `${entry.label || kind} is installed but not signed in`,
        dropped_out: true,
      });
    }
    if (dispatchAccount.reason === 'quota_reserve') return rejectBeforeAdmission(409, 'quota_reserve', {
      error: 'All eligible accounts are protecting their subscription reserve.', model_invocation: false, physical_attempt_count: 0 });
    const registryInvalid = dispatchAccount.reason === 'registry_invalid';
    const vendorExhausted = dispatchAccount.reason === 'vendor_exhausted';
    const relocationMissing = dispatchAccount.reason === 'credential_relocation_unavailable';
    const isolationUnsupported = dispatchAccount.reason === 'linked_account_isolation_unsupported';
    const failureClass = registryInvalid ? 'account_registry_invalid'
      : relocationMissing || isolationUnsupported ? 'account_configuration_invalid'
        : vendorExhausted ? 'vendor_quota_exhausted' : 'account_unavailable';
    return rejectBeforeAdmission(registryInvalid || relocationMissing ? 500 : 409, failureClass, {
      ok: false,
      account_unavailable: !vendorExhausted,
      vendor_quota_exhausted: vendorExhausted,
      kind,
      error: registryInvalid
        ? 'The linked-account registry is invalid; dispatch is disabled to protect credential attribution'
        : relocationMissing
          ? `Managed linked accounts for ${entry.label || kind} cannot be isolated because credential_env is missing or invalid`
        : isolationUnsupported
          ? `Linked accounts are disabled for ${entry.label || kind} because its authentication cannot be isolated safely`
        : vendorExhausted
          ? `Every available account for ${entry.label || kind} has authoritative exhausted-quota evidence`
          : `No enabled and provisioned account is available for ${entry.label || kind}`,
      remedy: registryInvalid
        ? 'Repair the account registry shown by /api/accounts before retrying.'
        : relocationMissing
          ? 'Restore this provider\'s credential_env configuration before dispatching any managed linked account.'
        : isolationUnsupported
          ? (entry.linked_accounts_unavailable_reason || 'Use this provider\'s implicit default account only.')
        : vendorExhausted
          ? 'Use another provider or wait until the reported vendor reset.'
          : 'Check /api/accounts, then sign in or enable an account.',
      retryAt: dispatchAccount.retryAt || null,
      dropped_out: true,
      usage: { input_tokens: 0, output_tokens: 0 },
    }, {
      provider: kind,
      account: null,
      quota_seat: null,
      request_id: requestId,
    });
  }
  const selectedQuotaSeat = dispatchAccount.quotaSeat || quotaSeatForProvider(kind);
  const nativeDispatchSnapshot = Object.freeze({ ...nativeDispatchConfig, quotaSeat: selectedQuotaSeat });
  let nativeLaunchIdentity = captureClaudeLaunchIdentity(kind, dispatchAccount.account?.id || 'default', null,
    nativeDispatchSnapshot);
  // Set when admission falls back to a prior same-identity observation instead of a fresh
  // probe result (see the quota_unknown gate below). Not yet threaded into the eventual
  // success receipt/response: that assembly lives outside this lane's owned server.js regions.
  let staleAdmittedNativeUsage = false;
  // S5: which fallback condition justified the stale admit, threaded onto the receipt
  // alongside native_usage_freshness so a window-reset admit is distinguishable from a
  // headroom-above-reserve admit after the fact.
  let staleAdmitReason = null;
  if (nativeLaunchIdentity.required) {
    if (!nativeLaunchIdentity.identity) return rejectBeforeAdmission(409, 'account_identity_unavailable', {
      error: 'The selected native Claude profile identity is unavailable.', model_invocation: false, physical_attempt_count: 0 });
    observeClaudeNativeSnapshot(nativeLaunchIdentity);
    const nativeUsage = subscriptionUsage.verdict(nativeLaunchIdentity.identity.quotaSeat,
      { accountFingerprint: nativeLaunchIdentity.identity.accountFingerprint });
    let nativeProbeReason = null;
    if (nativeUsage.freshness !== 'fresh') {
      const probe = await probeClaudeNativeAdmission(nativeLaunchIdentity, nativeDispatchSnapshot);
      if (res.destroyed) return;
      nativeProbeReason = probe?.reason || null;
      if (probe?.ok && probe.identity) {
        nativeLaunchIdentity = probe.identity;
        observeClaudeNativeSnapshot(nativeLaunchIdentity);
      }
      try { progressAssessor.assertDispatch(body); }
      catch (error) { return rejectBeforeAdmission(409, 'assessment_revoked', { error: error.message }); }
    }
    if (!validateClaudeLaunchAdmission(nativeLaunchIdentity, null, reserveCheck)) {
      // The probe itself did not establish fresh admission (or was never attempted because
      // nativeUsage was already fresh at capture but drifted stale between here and now).
      // Fall back to the last same-identity observation rather than rejecting outright: admit
      // as stale when its binding window has already reset, or its last known headroom is
      // still above the protected-reserve trigger that validateClaudeLaunchAdmission enforces.
      // B1: never stale-admit on an identity mismatch. A probe that itself detected a mismatch
      // (identity_mismatch_pre/post) means the captured identity cannot be trusted for a
      // fallback decision, even if a cheap re-capture still looks identical; and
      // validateClaudeLaunchAdmission's own sameClaudeLaunchIdentity() check must independently
      // hold, since a validation failure can also mean the identity itself drifted, not just
      // freshness/headroom.
      const probeIdentityMismatch = typeof nativeProbeReason === 'string' && nativeProbeReason.startsWith('identity_mismatch');
      const identityStillMatches = !probeIdentityMismatch && sameClaudeLaunchIdentity(nativeLaunchIdentity);
      const priorSeat = subscriptionUsage.verdict(nativeLaunchIdentity.identity.quotaSeat,
        { accountFingerprint: nativeLaunchIdentity.identity.accountFingerprint });
      const hasPriorObservation = Array.isArray(priorSeat.windows) && priorSeat.windows.length > 0
        && priorSeat.reason !== 'no_native_observation' && priorSeat.reason !== 'native_account_capacity_unbound';
      const bindingWindow = hasPriorObservation
        ? priorSeat.windows.reduce((a, b) => (a.percentRemaining ?? 100) <= (b.percentRemaining ?? 100) ? a : b) : null;
      // S5: trust the store's own anchored rollover boundary, not a raw resetsAt --
      // a forged or moved resetsAt must not release protection early.
      // B1: a stale window-reset admit is not enough when the prior seat is itself
      // vendor-blocked (spend control / rate-limit / credits-depleted); the vendor
      // block must independently clear before we trust a fallback admission.
      const windowReset = !!bindingWindow && !priorSeat.vendorBlocked
        && subscriptionUsage.anchoredRolloverOccurred(bindingWindow);
      const headroomAboveReserve = hasPriorObservation && priorSeat.admit === true;
      if (!unifiedReserve && identityStillMatches && hasPriorObservation && (windowReset || headroomAboveReserve)) {
        staleAdmittedNativeUsage = true;
        staleAdmitReason = windowReset ? 'window_reset' : 'headroom_above_reserve';
      } else {
        claudeUsageProbeFailures.set(claudeUsageProbeKey(nativeLaunchIdentity.identity), Date.now());
        return rejectBeforeAdmission(409, 'quota_unknown', {
          error: 'Native Claude requires fresh capacity bound to the selected profile and protected reserve.',
          probe_reason: nativeProbeReason, model_invocation: false, physical_attempt_count: 0 });
      }
    }
  }
  const providerCooldown = cooldowns.status(kind);
  const quotaCooldown = [cooldowns.status(selectedQuotaSeat),
    ...(providerCooldown.scope === 'model' ? [providerCooldown] : [])].find((state) => state.cooling);
  if (quotaCooldown) return rejectBeforeAdmission(409,
    quotaCooldown.authority === 'unknown' ? 'cooldown_authority_unavailable' : 'provider_cooldown', {
      error: quotaCooldown.authority === 'unknown' ? 'Cooldown authority is unavailable; repair the quota state before dispatch.'
        : 'The selected subscription is cooling; use another eligible account or wait for its reset.',
      cooldown: quotaCooldown, retry_at: quotaCooldown.until,
      retry_after: Number.isSafeInteger(quotaCooldown.until) && quotaCooldown.until > Date.now()
        ? Math.max(1, Math.ceil((quotaCooldown.until - Date.now()) / 1000)) : null,
      model_invocation: false, physical_attempt_count: 0,
    });
  const reserveAdmission = subscriptionUsage.verdict(dispatchAccount.quotaSeat || quotaSeatForProvider(kind),
    { model: execution.model, bucket: entry.native_usage_bucket });
  try { assertFundingSubscriptionAdmission(fundingDecision, reserveAdmission); }
  catch (error) { return rejectBeforeAdmission(409, error.code, { error: error.message, errorCode: error.code, model_invocation: false, physical_attempt_count: 0 }); }
  if (body.expectedQuotaSeat !== undefined && body.expectedQuotaSeat !== dispatchAccount.quotaSeat) {
    return rejectBeforeAdmission(409, 'account_identity_changed', { error: 'Selected quota account changed after coordinator admission.', model_invocation: false, physical_attempt_count: 0 });
  }
  if (body.requireFreshUsage === true && reserveAdmission.freshness !== 'fresh') return rejectBeforeAdmission(409, 'quota_unknown', { error: 'Automatic work requires fresh native quota at dispatch.', model_invocation: false, physical_attempt_count: 0 });
  const reserveDenied = reserveRefusal ? reserveRefusal(reserveAdmission) : reserveAdmission.admit ? null : 'quota_reserve';
  if (reserveDenied) return rejectBeforeAdmission(409, reserveDenied, {
    error: 'Subscription reserve protected; checkpoint and select a permitted provider with more headroom.',
    native_usage: reserveAdmission, model_invocation: false, physical_attempt_count: 0 });
  if (dispatchAccount.account && !dispatchAccount.account.implicit) {
    try {
      slot = [...slot, ...providerAccounts.linkedAccountArgsFor(entry)];
    } catch (err) {
      return rejectBeforeAdmission(500, 'account_configuration_invalid', {
        error: `invalid linked-account arguments for ${kind}: ${err.message}`,
        model_invocation: false,
        dropped_out: true,
      });
    }
  }
  if (admissionClosed) return rejectBeforeAdmission(503, 'bridge_shutting_down', {
    error:'bridge shutting down', retryable:false, model_invocation:false, physical_attempt_count:0,
  });
  releaseAdmission = acquireOneShot(kind);
  if (!releaseAdmission) {
    return rejectBeforeAdmission(429, 'admission_limit', {
      error: 'provider concurrency limit reached; retry with backoff',
      kind,
      retryable: true,
      failureClass: 'admission_limit',
      activeOneShotCount,
      maxActiveOneShots: MAX_ACTIVE_ONESHOTS,
      activeForKind: activeOneShots.get(kind) || 0,
      maxActivePerProvider: MAX_ACTIVE_PER_PROVIDER,
    });
  }
  let promptFileDir = null;
  let isolatedProviderHome = null;
  if (!useDanger && filesystemPolicy === 'isolated_home') {
    try {
      isolatedProviderHome = createIsolatedProviderHome();
    } catch (err) {
      return rejectBeforeAdmission(500, 'safe_isolation_setup', {
        error: `could not create isolated provider home: ${err.message}`,
        dropped_out: true,
      }, {
        provider: kind, dangerous: false, filesystem_policy: filesystemPolicy,
        read_only_enforced: false, isolated_home: true, isolated_home_cleanup: 'setup_failed', request_id: requestId,
      });
    }
  }
  let promptFile = '';
  const effectivePrompt = preparedPrompt.text;
  const promptForArgs = effectivePrompt;
  if (hasPromptFile) {
    try {
      promptFileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'RelayBridge-prompt-'));
      promptFile = path.join(promptFileDir, 'prompt.txt');
      fs.writeFileSync(promptFile, effectivePrompt, 'utf8');
    } catch (err) {
      const isolationCleanup = isolatedProviderHome
        ? cleanupIsolatedProviderHome(isolatedProviderHome)
        : { status: 'not_applicable', detail: '' };
      isolatedProviderHome = null;
      return rejectBeforeAdmission(500, isolationCleanup.status === 'failed_preserved' ? 'isolation_cleanup' : 'configuration', {
        error: 'could not create temporary prompt file: ' + err.message,
      }, {
        provider: kind, dangerous: false, filesystem_policy: filesystemPolicy,
        read_only_enforced: false, isolated_home: true,
        isolated_home_cleanup: isolationCleanup.status,
        isolated_home_cleanup_detail: isolationCleanup.detail || null,
        request_id: requestId,
      });
    }
  }
  const slotResolved = renderPromptSlot(slot, { prompt_file: promptFile, prompt: promptForArgs, cwd: resolvedCwd });
  const supportsClaudeStreamFinalization = entry.oneshot_graceful_finalize === 'claude_stream_json'
    && preparedPrompt.evidence.transport === 'stdin'
    && slotResolved.some((arg, index) => arg === '--input-format' && slotResolved[index + 1] === 'stream-json');
  const promptTransport = supportsClaudeStreamFinalization ? 'stdin_stream_json' : preparedPrompt.evidence.transport;
  const initialStreamFrame = supportsClaudeStreamFinalization ? claudeStreamUserMessage(effectivePrompt) : null;
  const cleanupPromptFile = () => {
    if (!promptFileDir) return;
    try { fs.rmSync(promptFileDir, { recursive: true, force: true }); } catch {}
    promptFileDir = null;
  };
  const [bin, ...args] = slotResolved;
  // Multi-account: point the CLI's credential directory at the selected
  // account before anything resolves the binary or builds the route metadata.
  const childEnv = buildEnv(
    { ...oneShotEnv, ...(isolatedProviderHome?.env || {}) },
    entry.strip_env || [],
  );
  // Applied AFTER buildEnv, never through it. strip_env is applied last inside
  // buildEnv, so a seat that ever listed its own credential variable there
  // would have it silently removed — and the run would then execute against
  // whichever account the operator's own config directory holds. Running work
  // on the wrong plan is worse than failing, so this assignment is not
  // strippable.
  Object.assign(childEnv, dispatchAccount.env);
  if (kind === 'copilot') delete childEnv.COPILOT_ALLOW_ALL;
  const resolvedBin = resolveExecutable(bin, childEnv);
  const modelFlagSent = modelControls(slot, entry)[0]?.flag || null;
  // Return non-secret route metadata with every one-shot response.  This lets
  // committee callers prove which model/effort was requested instead of
  // guessing from a generic "Claude" label.
  const route = {
    ...(fundingDecision ? { funding: fundingDecision } : {}),
    provider: kind,
    // Which of the provider's accounts paid for this run. Null for a seat with
    // a single sign-in, so existing receipts are unchanged. It rides on the
    // route because that is what reaches both the receipt and the ledger.
    account: dispatchAccount.account && !dispatchAccount.account.implicit
      ? dispatchAccount.account.id : null,
    quota_seat: dispatchAccount.quotaSeat || null,
    // Threads the native-Claude admission freshness onto both the response
    // (route is spread into oneshot payloads) and the persisted receipt
    // (appendBridgeProviderReceipt embeds `route` wholesale). null for any
    // non-native-identity dispatch, so existing receipts are unchanged.
    native_usage_freshness: nativeLaunchIdentity?.required
      ? (staleAdmittedNativeUsage ? 'stale_admitted' : 'fresh')
      : null,
    stale_reason: staleAdmittedNativeUsage ? staleAdmitReason : null,
    transport: entry.transport || 'cli',
    configured_binary: bin,
    resolved_binary: resolvedBin,
    task_tier: execution.requestedTaskTier,
    requested_model_tier: execution.requestedModelTier,
    model_tier: modelChoice.modelTier,
    caller_requested_model: typeof body?.model === 'string' ? body.model : null,
    planned_model: body?.execution?.model ?? null,
    requested_model: execution.model,
    execution,
    resolved_outgoing_model: execution.model,
    model_identity_source: modelChoice.source,
    observed_model: null,
    model_flag_sent: modelFlagSent,
    resolved_model_identity: execution.model,
    requested_effort: requestedEffort,
    target_effort: effectiveEffort,
    applied_effort: effortResolution.appliedEffort,
    effort_explicit: !!requestedEffort,
    effort_source: requestedEffort ? 'request' : (tierEffort ? 'task_tier' : 'provider_default'),
    max_effort_override: body?.maxEffortOverride === true,
    effort_method: effortResolution.method,
    effort_control: effortResolution.control,
    effort_fallback_reason: effortFallbackReason,
    suppressed_cli_flags: (modelChoice.suppressArgs || []).map((spec) => spec.flag),
    dangerous: useDanger,
    filesystem_policy: filesystemPolicy,
    read_only_enforced: !useDanger && filesystemPolicy === 'read_only_enforced',
    isolated_home: filesystemPolicy === 'isolated_home',
    isolated_home_id: isolatedProviderHome?.id || null,
    isolated_home_cleanup: isolatedProviderHome ? 'pending' : 'not_applicable',
    prompt_transport: promptTransport,
    prompt_truncated: false,
    prompt_evidence: preparedPrompt.evidence,
    ...(outputProfile ? { output_profile:outputProfile } : {}),
    prompt_wire_input: initialStreamFrame === null ? null : {
      transport: 'stdin_stream_json', bytes: Buffer.byteLength(initialStreamFrame, 'utf8'),
      sha256: crypto.createHash('sha256').update(initialStreamFrame).digest('hex'),
    },
    prompt_policy: safePromptPrefix
      ? (entry.oneshot_safe_prompt_policy || 'configured_safe_prompt_prefix') : null,
    prompt_policy_chars: safePromptPrefix.length,
    transport_prompt_chars: effectivePrompt.length,
    requested_timeout_ms: Number.isFinite(Number(timeoutMs)) ? Math.trunc(Number(timeoutMs)) : null,
    effective_timeout_ms: supervisorOptions.hardDeadline === false ? null : supervisorOptions.hardCapMs,
    dynamic_supervision: supervisorOptions.adaptive === true,
    child_process_policy: childProcessPolicy,
    cli_deadline: cliDeadline.deadline,
    timeout_clamped: explicitTimeout != null && Math.trunc(Number(timeoutMs)) !== explicitTimeout,
    environment_overrides: Object.keys({ ...oneShotEnv, ...(isolatedProviderHome?.env || {}) }).sort(),
    request_id: requestId,
    invocation_id: invocationId,
    attempt_id: attemptId,
    outer_receipt_id: outerReceiptId,
    client_surface: body?._relayClient || null,
    client_deadline_at: body?._relayClientDeadlineAt !== null
      && body?._relayClientDeadlineAt !== ''
      && Number.isFinite(Number(body._relayClientDeadlineAt))
      ? Number(body._relayClientDeadlineAt) : null,
    grounding,
  };
  const cleanupProviderHome = () => {
    if (!isolatedProviderHome || route.isolated_home_cleanup !== 'pending') {
      return { ok: true, status: route.isolated_home_cleanup };
    }
    const result = cleanupIsolatedProviderHome(isolatedProviderHome);
    route.isolated_home_cleanup = result.status;
    route.isolated_home_cleanup_detail = result.detail || null;
    isolatedProviderHome = null;
    return result;
  };
  // HTTP adapters have no executable. Every CLI path qualifies BEFORE
  // cancellation receipts/listeners or child admission can record an attempt.
  let launch = null;
  if (!['ollama_api', 'openai_chat_api'].includes(entry.oneshot_adapter)) {
    if (kind === 'copilot' && useDanger) {
      try {
        if (body.dangerous !== true) writerPermissionArgs('', args, false);
        const scriptPrefix = /^node(?:\.exe)?$/i.test(path.basename(resolvedBin)) && path.isAbsolute(args[0] || '') && /\.(?:c|m)?js$/i.test(args[0]) ? [args[0]] : [];
        const helpLaunch = qualifiedProviderLaunch(resolvedBin, [...scriptPrefix, '--help'], childEnv);
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', onClose);
        let probe;
        try {
          const probeKey = crypto.createHash('sha256').update(JSON.stringify({ file: helpLaunch.file, args: helpLaunch.args, env: helpLaunch.env })).digest('hex');
          probe = await probePool.run(`copilot_writer:${probeKey}`, signal => runPhysicalProbe(helpLaunch, 8000, signal), { signal: controller.signal });
        } finally { res.removeListener('close', onClose); }
        if (controller.signal.aborted || res.destroyed) { cleanupPromptFile(); cleanupProviderHome(); releaseAdmission(); return; }
        const qualified = writerPermissionArgs(probe.exitCode === 0 && !probe.timedOut ? probe.stdout : '', args, true);
        args.splice(0, args.length, ...qualified);
        route.permission_policy = { id: 'copilot_noninteractive_tools_v1', source: 'installed_cli_help',
          scope: 'vendor_tool_approval', filesystemContained: false, flags: [...COPILOT_WRITER_FLAGS] };
      } catch (error) {
        cleanupPromptFile(); cleanupProviderHome();
        return rejectBeforeAdmission(409, 'permission_policy_unavailable', { error: error.validation?.reason || 'Copilot noninteractive writer controls could not be qualified.',
          model_invocation: false, physical_attempt_count: 0 }, route);
      }
    }
    try { launch = qualifiedProviderLaunch(resolvedBin, args, childEnv); }
    catch (err) {
      cleanupPromptFile();
      const cleanup = cleanupProviderHome();
      return rejectBeforeAdmission(400, cleanup.ok ? 'validation' : 'isolation_cleanup', {
        error: err.message, errorCode: err.code || null, validation: err.validation || null,
      }, route);
    }
    route.launch_adapter = launch.adapter;
  }
  const persistCancellationReceipt = () => {
    if (res._relayReceiptPersisted) return;
    const payload = typeof res._relayCancellationPayload === 'function'
      ? res._relayCancellationPayload()
      : {
          kind,
          route,
          exitCode: -1,
          stdout: '',
          stderr: '',
          failureClass: disconnectFailureClass({
            client: route.client_surface, deadlineAt: route.client_deadline_at,
          }),
          stop_reason: disconnectFailureClass({
            client: route.client_surface, deadlineAt: route.client_deadline_at,
          }),
          cancelled: true,
          timed_out: false,
          dropped_out: true,
          model_invocation: res._relayOwnedTransport ? (ownedRunSnapshot()?.modelInvocation ?? null) : true,
        };
    try {
      const receipt = appendBridgeProviderReceipt({ kind, prompt, route, payload, startedAt });
      res._relayReceiptPersisted = receipt.receiptId;

    } catch (error) {
      res._relayReceiptPersisted = `rcpt_unpersisted_${Date.now().toString(36)}`;
      console.error(`[RelayBridge] cancellation receipt persistence failed: ${error.message}`);
    }
  };
  // Persist a terminal cancellation even when the HTTP client is already
  // gone. Previously the provider was killed but its token/time attempt
  // disappeared because sendOneShotResult refuses to write to a dead socket.
  // An isolated home cannot be cleaned while its provider is still alive: the
  // process could recreate state after deletion. Defer that receipt until the
  // child close/error path has confirmed termination and terminal cleanup.
  res.once('close', () => {
    if (res._relayLifecycle) return;
    if (res.writableEnded || res._relayReceiptPersisted) return;
    // A client disconnect detaches rather than cancels (Refs #133): the
    // provider keeps running to natural completion and the real terminal
    // receipt is persisted from proc.on('error')/settleFromClose via
    // sendOneShotResult's persistAfterDisconnect escape hatch, not here.
    // Deferring uniformly (rather than eagerly stubbing a "cancelled"
    // receipt) avoids a stale receipt pre-empting the real result.
    res._relayIsolationReceiptDeferred = true;
  });
  if (['ollama_api', 'openai_chat_api'].includes(entry.oneshot_adapter)) {
    if (privateContext?.requiresOwner) return rejectBeforeAdmission(409, 'owned_transport_unsupported', {
      error: 'Owned workflow execution requires a qualified native transport.', model_invocation: false, physical_attempt_count: 0,
    }, route);
    return runHttpProviderOneShot({
      entry: { ...entry, model: execution.model }, prompt, effectivePrompt, res, route, startedAt, cwd: resolvedCwd,
      supervisorOptions,
      accountId: dispatchAccount.account?.id || null, releaseAdmission,
      cleanupResources: () => { cleanupPromptFile(); return cleanupProviderHome(); },
    });
  }
  let proc;
  let ownedHandle = null;
  const ownedRunSnapshot = () => { try { return ownedHandle?.snapshot() || null; } catch { return null; } };
  const runId = `run_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
  route.run_id = runId;
  let writerWorkspaceBaseline = null;
  if (fundingDecision) {
    try {
      const current = fundingForRequest(body, loadConfig());
      assertFundingSubscriptionAdmission(current, subscriptionUsage.headroom(dispatchAccount.quotaSeat, { model: execution.model, bucket: entry.native_usage_bucket }));
      if (current.decisionHash !== fundingDecision.decisionHash) throw Object.assign(new Error('funding_decision_changed'), { code: 'funding_decision_changed' });
    } catch (error) {
      cleanupPromptFile(); cleanupProviderHome();
      return rejectBeforeAdmission(409, error.code, { error: error.message, errorCode: error.code, model_invocation: false, physical_attempt_count: 0 }, route);
    }
  }
  let providerInputWriteError = false;
  let gracefulFinalization = null;
  let providerExited = false;
  try {
    // Re-check both the startup-pinned allowed-root identity and the selected
    // directory immediately before child creation. Node's spawn API has no
    // portable cwd-by-handle primitive, so this is the narrowest available
    // TOCTOU boundary without changing provider execution semantics.
    const spawnCwdIdentity = revalidateAllowedCwdIdentity(resolvedCwdIdentity);
    if (expectedCwdIdentityHash
      && expectedCwdIdentityHash !== spawnCwdIdentity.cwdIdentityHash) {
      throw cwdIdentityChangedError(
        expectedCwdIdentityHash, spawnCwdIdentity.cwdIdentityHash,
      );
    }
    resolvedCwd = spawnCwdIdentity.resolved;
    ownedExecutionBackend?.assertWorkspaceLaunchAllowed({ cwd: resolvedCwd, privateContext, dangerous: useDanger });
    if (useDanger) {
      // Recheck after every await above, and reserve in the same tick so a
      // concurrent holder sees this writer before its control is registered.
      const holder = plainWriterHolder(resolvedCwd, { privateContext, continuityId: body.continuityId || null });
      if (holder) throw Object.assign(new Error('Another writer holds an overlapping workspace.'), { code: 'workspace_writer_busy', holder });
      writerReservations.set(runId, { runId, cwd: resolvedCwd, settled: false, dangerous: true, route: { request_id: requestId } });
    }
    if (useDanger) writerWorkspaceBaseline = captureWriterWorkspaceSnapshot(resolvedCwd);
    // B1: a stale admit still must verify account/identity against the actual spawn env;
    // only the freshness/headroom comparison is skipped for a stale admit.
    if (staleAdmittedNativeUsage ? !sameClaudeLaunchIdentity(nativeLaunchIdentity, launch.env)
      : !validateClaudeLaunchAdmission(nativeLaunchIdentity, launch.env, reserveCheck)) throw Object.assign(new Error('Native Claude launch identity or capacity changed.'), { code: 'NATIVE_LAUNCH_ADMISSION_CHANGED' });
    // The reserve claim is re-proven against current usage immediately before spawn.
    if (reserveRefusal) {
      const denied = reserveRefusal(subscriptionUsage.verdict(dispatchAccount.quotaSeat || quotaSeatForProvider(kind),
        { model: execution.model, bucket: entry.native_usage_bucket }));
      if (denied) throw Object.assign(new Error('Unified-run reserve authority changed before launch.'), { code: denied });
    }
    const spawnOpts = {
      cwd: resolvedCwd,
      env: launch.env,
      windowsHide: true,
      // NOTE: this spawn deliberately does NOT set `detached`, even though
      // killProcessTree's fast path (process.kill(-pid)) needs a process group
      // to exist and therefore always ESRCHes here, falling back to a racy `ps`
      // walk. Adding it is a real fix for that, but it also converts every
      // killProcessTree call on this child from a harmless no-op into a real
      // group kill, and doing so fails the prompt-file transport test with
      // exitCode null (signal death) — the kill paths around a normal run have
      // to be audited before the group can be created. Tracked separately.
    };
    if (privateContext?.requiresOwner) {
      res._relayOwnedTransport = true;
      if (!ownedExecutionBackend?.isExecutionContext(privateContext)) throw Object.assign(new Error('Owned task context is invalid.'), { code: 'OWNER_TASK_CONTEXT_INVALID' });
      const identity = { provider: kind, accountId: dispatchAccount.account?.id || 'default',
        executionHash: ownerIdentityHash(execution), cwdIdentityHash: spawnCwdIdentity.cwdIdentityHash, cwdPolicyId: CWD_POLICY_IDENTITY };
      ownedDispatchIdentities.set(privateContext.taskId, Object.freeze(identity));
      ownedNativeAdmissions.set(privateContext.taskId, { runId, identity: nativeLaunchIdentity, env: launch.env, reserveCheck });
      ownedHandle = ownedExecutionBackend.prepareLaunch(privateContext, {
        binding: { requestId, invocationId, attemptId, runId, taskId: privateContext.taskId,
          reservationId: privateContext.reservationId, ...identity },
        launch: { file: launch.file, args: launch.args, cwd: resolvedCwd, env: launch.env },
        profile: { version: 1, kind: 'linux_pid1_owner', policyId: identity.cwdPolicyId,
          cwdIdentityHash: identity.cwdIdentityHash, executionHash: identity.executionHash, writeRoots: [] },
      });
      liveOwnedAdmissions.add(ownedHandle.ownerId);
      const releasePhysicalAdmission = releaseAdmission;
      releaseAdmission = () => {}; // Only the journal's applied marker releases this slot.
      ownedExecutionBackend.onReleased(ownedHandle.ownerId, () => {
        releasePhysicalAdmission(); liveOwnedAdmissions.delete(ownedHandle.ownerId);
        ownedDispatchIdentities.delete(privateContext.taskId);
        ownedNativeAdmissions.delete(privateContext.taskId);
        activeRuns.delete(runId); continuityControls.delete(runId); writerReservations.delete(runId);
      });
      proc = await ownedHandle.start();
      if (!proc) throw Object.assign(new Error('Owned launch stopped before provider dispatch.'), { code: 'OWNER_START_CANCELLED' });
      ownedChildStops.set(proc, () => ownedHandle.stop());
      route.execution_owner = { ownerId: ownedHandle.ownerId, bindingHash: ownedHandle.bindingHash };
    } else {
      if (staleAdmittedNativeUsage ? !sameClaudeLaunchIdentity(nativeLaunchIdentity, launch.env)
        : !validateClaudeLaunchAdmission(nativeLaunchIdentity, launch.env, reserveCheck)) throw Object.assign(new Error('Native Claude launch admission changed.'), { code: 'NATIVE_LAUNCH_ADMISSION_CHANGED' });
      proc = trackChild(spawn(launch.file, launch.args, spawnOpts));
    }
    // ChildProcess stdin errors are emitted asynchronously and are not caught
    // by try/catch around write(). Always consume them so an early provider
    // exit (EPIPE) cannot crash the bridge process.
    guardProviderInput(proc.stdin, () => {
      providerInputWriteError = true;
      if (gracefulFinalization?.requested) {
        gracefulFinalization.sent = false;
        gracefulFinalization.reason = 'provider_input_write_failed';
      }
    });
    // executeOneShot returns after wiring the child events; the response is
    // delivered by proc.on('close'). Background-task capture must distinguish
    // that intentional deferred response from a handler that forgot to reply.
    res._relayDeferredResponse = true;
  } catch (err) {
    if (!ownedHandle) writerReservations.delete(runId);
    if (err.code === 'workspace_writer_busy') {
      releaseAdmission();
      return rejectBeforeAdmission(409, 'workspace_writer_busy', { error: err.message, errorCode: err.code, holder: err.holder,
        model_invocation: false, physical_attempt_count: 0 });
    }
    if (ownedHandle) {
      ownedHandle.stop();
      try { await ownedExecutionBackend.abortBeforePermit(ownedHandle.ownerId, 'Owned launch failed before permit.'); } catch {}
      // Keep resources until actual physical completion, even after a writer-only abort.
      ownedHandle.physicalDone.then(() => {
        writerReservations.delete(runId);
        cleanupPromptFile(); cleanupProviderHome();
        if (res._relayIsolationReceiptDeferred) persistCancellationReceipt();
      }).catch(() => {});
    } else { if (privateContext?.taskId) ownedNativeAdmissions.delete(privateContext.taskId); cleanupPromptFile(); cleanupProviderHome(); }
    releaseAdmission();
    if (err.validation) {
      return rejectBeforeAdmission(400, 'validation', {
        error: err.validation.reason,
        errorCode: err.code || null,
        validation: err.validation,
      });
    }
    return sendOneShotResult(res, { kind, route, exitCode: -1, stdout: '', stderr: err.message, error: 'spawn failed', dropped_out: true, model_invocation: false }, {
      kind, prompt, route, startedAt, cwd: resolvedCwd,
      accountId: dispatchAccount.account?.id || null,
      // Finding 2 (Refs #133): the non-owned launch-throw path must still
      // persist exactly one terminal receipt even when the client already
      // disconnected before spawn failed here -- sendOneShotResult otherwise
      // silently no-ops on a dead socket (line ~1112), leaving zero receipts.
      persistAfterDisconnect: true,
    });
  }
  let stdout = '';
  let stderr = '';
  let supervisorStdout = null;
  let lateStdout = '';
  const retainLateStdout = (chunk) => {
    const remaining = Math.max(0, 65536 - lateStdout.length);
    if (remaining) lateStdout += String(chunk || '').slice(0, remaining);
  };
  let timedOut = false;
  let clientGone = false;
  let settled = false;
  let writerDiffSummary = null;
  let providerInputClosed = false;
  const closeProviderInput = () => {
    if (providerInputClosed) return;
    providerInputClosed = true;
    try { proc.stdin.end(); } catch {}
  };
  gracefulFinalization = {
    supported: supportsClaudeStreamFinalization,
    requested: false,
    sent: false,
    method: supportsClaudeStreamFinalization ? 'claude_stream_json_user_message' : null,
    reason: supportsClaudeStreamFinalization ? null : 'provider_transport_does_not_support_mid_run_input',
    reserve: null,
  };
  const requestGracefulFinalization = (verdict) => {
    if (gracefulFinalization.requested) return;
    gracefulFinalization.requested = true;
    gracefulFinalization.reserve = verdict?.reserve || null;
    supervisor.acknowledgeFinalization(gracefulFinalization.reserve);
    if (!supportsClaudeStreamFinalization || providerInputClosed
      || providerInputWriteError
      || proc.stdin.destroyed || proc.stdin.writableEnded) {
      gracefulFinalization.reason = providerInputWriteError
        ? 'provider_input_write_failed'
        : providerInputClosed
          ? 'provider_input_already_closed' : 'provider_transport_does_not_support_mid_run_input';
      return;
    }
    const message = [
      verdict?.reason === 'quota_reserve' ? 'RelayBridge subscription reserve reached. Stop starting new work.'
        : 'RelayBridge token-budget reserve reached. Stop starting new work.',
      'Return a concise final checkpoint now: completed findings, exact files changed, tests run, and remaining work.',
      'Do not include secrets, credentials, raw tool arguments, or raw command output.',
    ].join(' ');
    try {
      proc.stdin.write(claudeStreamUserMessage(message), (error) => {
        if (settled) return;
        if (error) {
          providerInputWriteError = true;
          gracefulFinalization.sent = false;
          gracefulFinalization.reason = 'provider_input_write_failed';
        } else if (!providerInputWriteError) {
          gracefulFinalization.sent = true;
          gracefulFinalization.reason = null;
        }
      });
    } catch (error) {
      providerInputWriteError = true;
      gracefulFinalization.sent = false;
      gracefulFinalization.reason = 'provider_input_write_failed';
    }
  };
  const collectWriterDiffSummary = () => {
    if (!useDanger) return null;
    if (!providerExited) {
      return {
        available: false,
        reason: 'provider_still_running',
        changedFileCount: null,
        changedFileCountLowerBound: 0,
        changeCountComplete: false,
        files: [],
        filesTruncated: false,
      };
    }
    if (!writerDiffSummary) {
      writerDiffSummary = summarizeWriterWorkspaceDiff(
        writerWorkspaceBaseline,
        captureWriterWorkspaceSnapshot(resolvedCwd),
      );
    }
    return writerDiffSummary;
  };
  res._relayCancellationPayload = () => {
    const semanticStdout = supervisorStdout ?? stdout;
    const transportStdout = stdout + lateStdout;
    const parsedOutput = parseConfiguredOneShotOutput(entry, semanticStdout, {
      ignoreTerminalResult: stopReason === 'token_budget' || ['grok_json','gemini_cli_json','codex_json'].includes(entry.oneshot_output_parser), stderr,
    });
    const retainedPartial = stopReason === 'token_budget' && !!parsedOutput.partialDiagnostic;
    const checkpoint = stopReason === 'token_budget'
      ? parsedOutput.partialCheckpoint : null;
    const cancellationState = resolveCancellationTerminalState({
      stopReason,
      timedOut,
      disconnectClass: disconnectFailureClass({
        client: body?._relayClient, deadlineAt: body?._relayClientDeadlineAt,
      }),
    });
    const progress = supervisor.snapshot();
    return {
      kind,
      route,
      exitCode: -1,
      stdout: parsedOutput.output,
      stderr: cleanOutput([entry.oneshot_output_parser === 'codex_json' ? '' : stderr, parsedOutput.diagnostic, parsedOutput.parseError].filter(Boolean).join('\n')),
      usage: acceptedProviderUsage(parsedOutput, progress.providerUsage),
      failureClass: cancellationState.failureClass,
      result_subtype: parsedOutput.resultSubtype,
      result_schema_disagreement: parsedOutput.resultSchemaDisagreement,
      provider_retries: parsedOutput.retries,
      provider_stop_reason: parsedOutput.providerStopReason,
      provider_terminal_reason: parsedOutput.terminalReason,
      provider_api_error_status: parsedOutput.apiErrorStatus,
      quota_evidence: acceptedTerminalQuotaEvidence(parsedOutput, kind),
      rate_limited: parsedOutput.apiErrorStatus === 429,
      budget_exceeded: stopReason === 'token_budget',
      provider_permission_denials: kind === 'copilot' ? copilotDenials.summary() : parsedOutput.permissionDenials,
      permission_denied: stopReason === 'provider_permission_denied',
      provider_num_turns: parsedOutput.numTurns ?? progress.providerUsage?.turns ?? null,
      provider_duration_ms: parsedOutput.providerDurationMs,
      provider_api_duration_ms: parsedOutput.providerApiDurationMs,
      provider_error_count: parsedOutput.errorCount,
      provider_error_observed: parsedOutput.errorObserved,
      provider_error_invalid: parsedOutput.errorInvalid,
      provider_error_diagnostic_truncated: parsedOutput.errorDiagnosticTruncated,
      provider_error_diagnostic: parsedOutput.diagnostic,
      ...(retainedPartial ? {
        partial_result: true,
        partial_diagnostic: parsedOutput.partialDiagnostic,
        partial_diagnostic_truncated: parsedOutput.partialDiagnosticTruncated === true,
        partial_checkpoint: checkpoint?.text || '',
        partial_checkpoint_bytes: checkpoint?.bytes || 0,
        partial_checkpoint_original_bytes: checkpoint?.originalBytes || 0,
        partial_checkpoint_hash: checkpoint?.sha256 || null,
        partial_checkpoint_truncated: checkpoint?.truncated === true,
        partial_checkpoint_event_type: checkpoint?.eventType || null,
        partial_checkpoint_message_id_hash: checkpoint?.messageIdHash || null,
        partial_checkpoint_unavailable_reason: checkpoint?.unavailableReason || null,
        partial_checkpoint_selection_reason: checkpoint?.selectionReason || null,
      } : {}),
      ...(stopReason === 'token_budget'
        ? {
          cleaned_output_unavailable: !parsedOutput.output,
          cleaned_output_unavailable_reason: !parsedOutput.output
            ? (parsedOutput.parseError ? 'incomplete_or_malformed_terminal_result' : 'terminal_result_had_no_clean_text')
            : null,
          graceful_finalization: { ...gracefulFinalization },
          writer_diff_summary: collectWriterDiffSummary(),
        } : {}),
      transport_output_chars: String(transportStdout).length,
      transport_output_hash: crypto.createHash('sha256').update(String(transportStdout)).digest('hex'),
      stop_reason: cancellationState.stopReason,
      supervisor_stop_reason: cancellationState.supervisorStopReason,
      stop_detail: stopReason ? stopDetail : 'the caller disconnected before the provider returned a usable result',
      progress,
      process_census: continuityControl.processCensus || null,
      process_warnings: continuityControl.processWarnings || [],
      native_transport: continuityControl.nativeTransport || null,
      writer_diff_summary: collectWriterDiffSummary(),
      cancelled: cancellationState.cancelled,
      timed_out: cancellationState.timedOut,
      dropped_out: true,
      model_invocation: ownedHandle ? (ownedRunSnapshot()?.modelInvocation ?? null) : true,
    };
  };

  // Progress-based supervision instead of a single kill clock. A run that keeps
  // emitting new content is left alone to finish; one that goes silent or
  // starts repeating itself is stopped early with a reason, so tokens are not
  // spent on a wedged or looping stage. See lib/run-supervisor.js.
  const supervisor = new RunSupervisor({ ...supervisorOptions,
    finalizationSupported: supportsClaudeStreamFinalization });
  const nativeDispatchedAt = Date.now();
  supervisor.progress.runId = runId; supervisor.progress.attemptId = route.attempt_id;
  supervisor.progress.parser = entry.oneshot_output_parser || 'text';
  const continuityControl = { runId, kind, route, startedAt, supervisor, pid: proc.pid, cwd: resolvedCwd,
    objective: prompt, quotaFingerprint: subscriptionUsage.fingerprint(route.quota_seat), continuityId: body.continuityId || null, settled: false, reserve: null,
    nativeLaunchIdentity, dangerous: useDanger, reserveCheck,
    finalizeSupported: supportsClaudeStreamFinalization,
    finalize: requestGracefulFinalization };
  activeRuns.set(runId, continuityControl);
  continuityControls.set(runId, continuityControl);
  if (!ownedHandle) writerReservations.delete(runId); // the live control now holds
  continuityControl.handoffPath = continuity.saveRun(continuityControl);
  let stopReason = null;
  let stopDetail = '';
  let stopBudgetEnforcement = null;
  let stopCheckpointPath = null;
  let sampling = false;
  let outputSpillFd = null;
  let outputSpillPath = null;
  const OUTPUT_SPILL_TAIL_BYTES = 8 * 1024 * 1024;
  const censusCpu = createCensusCpuTracker();
  const copilotDenials = createCopilotDenialObserver(kind);
  const usageObserver = createProviderUsageObserver(entry.oneshot_output_parser, supervisor, {
    onEvent: (event) => {
      if (nativeLaunchIdentity.required && !sameClaudeLaunchIdentity(nativeLaunchIdentity)) {
        continuityControl.stop?.('account_identity_changed'); return;
      }
      const observation = parseClaudeStreamRateLimit(event, { quotaSeat: route.quota_seat || quotaSeatForProvider(kind),
        accountFingerprint: nativeLaunchIdentity.identity?.accountFingerprint });
      if (observation) subscriptionUsage.observe(observation);
    },
    onTerminal: () => {
      if (supportsClaudeStreamFinalization) closeProviderInput();
    },
  });
  // Kills are the only supervisor-driven stops now (wedged, loop_confirmed,
  // burn_without_progress, assessor_stuck; Refs #133). Every kill path must
  // save a continuity checkpoint before the process actually dies, so a
  // resumed run has the latest public state; the checkpoint path is attached
  // to the stop detail as evidence.
  const latchSupervisorVerdict = (verdict) => {
    if (verdict.action !== 'kill' || stopReason) return false;
    stopReason = verdict.reason;
    stopDetail = verdict.detail;
    supervisorStdout = stdout;
    timedOut = ['wedged', 'loop_confirmed', 'burn_without_progress'].includes(verdict.reason);
    // Evidence: the check-in fingerprints that justified the kill (verdict.evidence,
    // populated by lib/run-supervisor.js #stopOrNotify) plus the checkpoint saved
    // just before the process actually dies.
    continuityControl.stopEvidence = verdict.evidence || null;
    continuityControl.handoffPath = continuity.saveRun(continuityControl);
    stopCheckpointPath = continuityControl.handoffPath;
    continuityControl.stopCheckpointPath = stopCheckpointPath;
    return true;
  };
  // S2/S4 (Refs #133): stallAction:"notify" (this.stall) and unverifiable
  // CPU silence (this.unsampledStall) never kill, but they must still be
  // visible as incidents, once each per run, with the check-in evidence
  // that triggered them.
  let stallIncidentReported = false;
  let unsampledStallIncidentReported = false;
  const reportSupervisorIncidents = () => {
    const snap = supervisor.snapshot();
    const lastCheckin = snap.checkins?.length ? snap.checkins[snap.checkins.length - 1] : null;
    const lastDetectors = lastCheckin?.detectors?.length ? ` [last check-in detectors: ${lastCheckin.detectors.join(',')}]` : '';
    if (snap.stall && !stallIncidentReported) {
      stallIncidentReported = true;
      incidentLog.report({ classification: 'supervision_stall', runId, phase: 'supervision',
        provider: kind, summary: `stallAction notify: ${snap.stall.reason} -- ${snap.stall.detail}${lastDetectors}`.slice(0, 299),
        nextAction: 'Inspect the run; stallAction:"notify" never kills, evidence is in the check-in log.' });
    }
    if (snap.unsampledStall && !unsampledStallIncidentReported) {
      unsampledStallIncidentReported = true;
      incidentLog.report({ classification: 'supervision_stall', runId, phase: 'supervision',
        provider: kind, summary: `unsampled CPU silence (never killed): ${snap.unsampledStall.detail}${lastDetectors}`.slice(0, 299),
        nextAction: 'CPU could not be sampled to confirm idleness; inspect the run manually.' });
    }
  };

  continuityControl.stop = (reason = 'quota_reserve') => {
    continuityControl.handoffPath = continuity.saveRun(continuityControl);
    if (latchSupervisorVerdict({ action: 'kill', reason, detail: 'Checkpoint saved before controlled stop.' })) { killProcessTree(proc); return true; }
    return false;
  };
  const finishSupervision = () => {
    clearInterval(tick);
    if (outputSpillFd !== null) { try { fs.closeSync(outputSpillFd); } catch {} outputSpillFd = null; }
    if (!ownedHandle) activeRuns.delete(runId);
  };
  const tick = setInterval(() => {
    if (settled) return finishSupervision();
    const nativeState = nativeTransportState(cliDeadline.deadline, nativeDispatchedAt);
    continuityControl.nativeTransport = nativeState;
    if (nativeState?.checkpointNeeded && !continuityControl.nativeCheckpointSaved) {
      continuityControl.handoffPath = continuity.saveRun(continuityControl, { writer_diff_summary: collectWriterDiffSummary(),
        stop_reason: 'native_transport_limit_approaching' });
      continuityControl.nativeCheckpointSaved = true;
    }
    if (nativeState?.stopNeeded) continuityControl.stop('native_transport_limit');
    const applyVerdict = () => {
      // Auto-finalization on budget proximity was removed with the provider
      // budget kill (Refs #133); evaluate() never returns 'finalize' any
      // more, only 'continue' or 'kill'. requestGracefulFinalization remains
      // directly callable by other code paths.
      const verdict = supervisor.evaluate();
      if (latchSupervisorVerdict(verdict)) killProcessTree(proc);
      else reportSupervisorIncidents();
    };
    // Sample descendants even while model output is buffered. This is
    // observational evidence, never termination or filesystem authority.
    if (!sampling) {
      sampling = true;
      sampleProcessCensus(proc.pid)
        .then((census) => {
          if (settled) return;
          continuityControl.processCensus = census;
          continuityControl.processWarnings = [...new Set([...(continuityControl.processWarnings || []), ...fanoutWarnings(census, childProcessPolicy)])];
          supervisor.recordCpuSample(censusCpu(census));
          if (continuityControl.processWarnings.length && childProcessPolicy?.action === 'stop') continuityControl.stop(continuityControl.processWarnings[0]);
        })
        .catch(() => { supervisor.recordCpuSample(null); })
        .finally(() => { sampling = false; if (!settled) applyVerdict(); });
      return;
    }
    applyVerdict();
  }, 5000);
  if (typeof tick.unref === 'function') tick.unref();


  res.on('close', () => {
    // Detach, not cancel (B2, Refs #133): a client disconnect used to kill
    // the provider process and record mcp_deadline_cancelled, which is a
    // disguised time cap. The run now keeps running to natural completion;
    // proc.on('error')/settleFromClose still persist the real terminal
    // receipt (see sendOneShotResult's persistAfterDisconnect below). An
    // explicit cancel (cancel_active_run/cancel_task/notifications/cancelled)
    // goes through /api/runs/:runId/cancel -> cancelActiveRun(), which is
    // independent of this handler and still kills.
    if (!res.writableEnded) clientGone = true;
  });
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  // Output bytes are never a kill trigger (Refs #133): recordOutput keeps
  // accepting and parsing every chunk for progress/loop detection regardless
  // of size, and returns false once total bytes pass spillAfterBytes. Past
  // that point we stop growing the in-memory buffer without bound — instead
  // the overflow is appended to a spill file under the run's data directory
  // and only the most recent OUTPUT_SPILL_TAIL_BYTES are kept in memory, so
  // stream-json result parsing still sees the final events.
  const spillOverflow = (chunk) => {
    if (!chunk) return;
    if (!outputSpillPath) {
      outputSpillPath = path.join(DATA_DIR, 'runs', `${runId}.output-spill.log`);
      try { fs.mkdirSync(path.dirname(outputSpillPath), { recursive: true }); } catch {}
      try { outputSpillFd = fs.openSync(outputSpillPath, 'a'); } catch { outputSpillFd = null; }
      supervisor.recordOutputSpillPath(outputSpillPath);
      continuityControl.outputSpillPath = outputSpillPath;
    }
    if (outputSpillFd !== null) { try { fs.writeSync(outputSpillFd, chunk); } catch {} }
    stdout += chunk;
    if (Buffer.byteLength(stdout, 'utf8') > OUTPUT_SPILL_TAIL_BYTES) {
      stdout = stdout.slice(-OUTPUT_SPILL_TAIL_BYTES);
    }
  };
  proc.stdout.on('data', (d) => {
    if (stopReason) {
      // Retain a bounded tail solely for transport byte/hash evidence. It is
      // never re-fed into parsing, usage, failure, cooldown, or receipt status.
      retainLateStdout(d);
      return;
    }
    const chunk = String(d);
    const semanticChars = usageObserver.record(chunk);
    const semanticChunk = chunk.slice(0, semanticChars);
    const lateChunk = chunk.slice(semanticChars);
    if (semanticChunk) {
      if (supervisor.recordOutput(semanticChunk)) stdout += semanticChunk;
      else spillOverflow(semanticChunk);
    }
    // Auto-finalization on budget proximity was removed (Refs #133);
    // evaluate() only ever returns 'continue' or 'kill' here.
    const verdict = supervisor.evaluate();
    if (latchSupervisorVerdict(verdict)) {
      retainLateStdout(lateChunk);
      killProcessTree(proc);
    } else {
      reportSupervisorIncidents();
    }
  });
  proc.stderr.on('data', (d) => {
    if (!stopReason && supervisor.recordOutput(d, Date.now(), 'stderr')) stderr += d;
    if (!stopReason && copilotDenials.record(d)) continuityControl.stop('provider_permission_denied');
  });
  proc.on('error', (err) => {
    if (ownedHandle) { ownedHandle.stop(); return; }
    if (settled) return;
    providerExited = true;
    // G5 follow-up (Refs #133): sticky exit flag. From here on every
    // supervisor.evaluate() call (periodic tick, stdout 'data' still in
    // flight, usageObserver flush) defaults to record-only (latch: false),
    // regardless of call site, closing the post-exit-but-pre-close latch
    // window.
    supervisor.markExited();
    settled = true;
    continuityControl.settled = true;
    continuity.saveRun(continuityControl);
    continuityControls.delete(runId);
    finishSupervision();
    cleanupPromptFile();
    const isolationCleanup = cleanupProviderHome();
    releaseAdmission();
    // Detached (client gone) still gets the real terminal receipt persisted
    // via persistAfterDisconnect; only the HTTP response write is skipped.
    const spawnProjection = entry.oneshot_output_parser === 'codex_json' ? parseCodexOutput(stdout, { ignoreTerminalResult: true }) : null;
    sendOneShotResult(res, { kind, route, exitCode: -1, stdout: spawnProjection ? '' : stdout, stderr: spawnProjection ? 'Provider process failed.' : stderr + '\n' + err.message, error: spawnProjection ? 'Provider process failed.' : err.message, failureClass: isolationCleanup.ok ? null : 'isolation_cleanup', dropped_out: true }, {
      kind, prompt, route, startedAt, cwd: resolvedCwd,
      accountId: dispatchAccount.account?.id || null,
      persistAfterDisconnect: true,
    });
  });
  const settleFromClose = (code) => {
    if (settled) return;
    providerExited = true;
    // G5 follow-up (Refs #133): see the proc.on('error') site above -- same
    // sticky exit flag, closing the tick/stdout-data latch window between
    // process exit and this close handler running.
    supervisor.markExited();
    settled = true;
    continuityControl.settled = true;
    continuity.saveRun(continuityControl);
    if (!ownedHandle) continuityControls.delete(runId);
    finishSupervision();
    cleanupPromptFile();
    const isolationCleanup = cleanupProviderHome();
    releaseAdmission();
    if (ownedHandle) setImmediate(() => {
      try { ownedExecutionBackend.requestFinalizeTask(ownedHandle.ownerId); }
      catch (error) { console.error('[RelayBridge] owned result remains held:', error.code || 'OWNER_RESULT_UNCONFIRMED'); }
    });
    // Detached (client gone) still computes and persists the real terminal
    // result below; sendOneShotResult's persistAfterDisconnect meta flag
    // skips only the now-dead HTTP write, not receipt persistence.
    usageObserver.flush();
    copilotDenials.flush();
    const semanticStdout = supervisorStdout ?? stdout;
    const transportStdout = stdout + lateStdout;
    let parsedOutput = parseConfiguredOneShotOutput(entry, semanticStdout, {
      ignoreTerminalResult: !!stopReason && ['claude_json','grok_json','gemini_cli_json','codex_json'].includes(entry.oneshot_output_parser), stderr, exitCode:code,
    });
    if (parsedOutput.usage || parsedOutput.numTurns !== null) {
      supervisor.recordProviderUsage({ ...(parsedOutput.usage || {}), turns: parsedOutput.numTurns }, { phase: 'terminal' });
    }
    // flush() can accept usage from a final non-newline envelope whose other
    // terminal fields fail parsing. This call still records that usage as a
    // check-in (evidence, checkins history). N2/G5 (Refs #133): the provider
    // has already exited by the time settleFromClose runs, and
    // supervisor.markExited() was already called above (sticky #exited
    // flag), so this is belt-and-suspenders record-only evaluation -- it can
    // never latch `stopped` even on a fresh RunSupervisor instance that
    // reached this call site some other way. Only a verdict latched while
    // the process was alive may ever set stopReason or `stopped`.
    if (supervisor.snapshot().providerUsage) supervisor.markExited();
    const supervisedUsage = supervisor.snapshot().providerUsage;
    const authoritativeUsage = acceptedProviderUsage(parsedOutput, supervisedUsage);
    const cleanedStdout = parsedOutput.output;
    // Codex exec's text mode puts the final answer on stdout and its progress
    // transcript (including tool output and echoed prompts) on stderr. An
    // exit-zero final answer cannot acquire quota/budget/auth failure from a
    // source file that the agent read. Keep count/hash, not that large private
    // transcript. Failed/no-answer runs still use their diagnostic channel.
    // https://learn.chatgpt.com/docs/non-interactive-mode
    const codexProgressTranscript = (kind === 'codex' || entry.npm_package === '@openai/codex')
      && (entry.oneshot_output_parser || 'text') === 'text' && code === 0 && !!cleanedStdout
      && !parsedOutput.isError && !parsedOutput.parseError && !parsedOutput.failureClass && !stopReason;
    const nativeStructuredOutput = ['grok_json','gemini_cli_json','codex_json'].includes(entry.oneshot_output_parser);
    // Native JSON's diagnostic channel can contain startup/MCP noise. Only
    // parsed provider error fields establish failure or account authority.
    const claudeTerminalEnvelope = entry.oneshot_output_parser === 'claude_json' && parsedOutput.terminalEnvelopePresent;
    const providerStderr = codexProgressTranscript || nativeStructuredOutput || claudeTerminalEnvelope ? '' : stderr;
    const providerFailureDiagnostic = nativeStructuredOutput && !parsedOutput.diagnosticIsProviderError ? '' : parsedOutput.diagnostic;
    if (Array.isArray(parsedOutput.usage?.model_usage) && parsedOutput.usage.model_usage.length) {
      const dominant = [...parsedOutput.usage.model_usage].sort((left, right) =>
        Number(right.cost_usd || 0) - Number(left.cost_usd || 0)
        || (Number(right.output_tokens || 0) + Number(right.input_tokens || 0)
          + Number(right.cache_read_input_tokens || 0) + Number(right.cache_creation_input_tokens || 0))
          - (Number(left.output_tokens || 0) + Number(left.input_tokens || 0)
            + Number(left.cache_read_input_tokens || 0) + Number(left.cache_creation_input_tokens || 0))
      )[0];
      if (dominant?.model) {
        route.observed_model = dominant.model;
        route.resolved_model_identity = dominant.model;
        route.resolved_model_source = 'provider_reported_model_usage';
      }
    }
    // Treat model prose on stdout as content when the provider exited zero and
    // returned a usable answer. Failure phrases are authoritative on stderr,
    // or in stdout only when the process itself failed / returned no answer.
    // This prevents an audit discussing "rate limit" or HTTP 429 handling from
    // being misclassified as a provider failure.
    const failureBlob = vendorEvidenceText({
      stderr: providerStderr, stdout: semanticStdout, diagnostic: providerFailureDiagnostic,
      // Once Claude supplied an envelope, only its parsed errors[]/status
      // establish failure; streamed assistant/tool prose is never authority.
      includeStdout: !nativeStructuredOutput && !claudeTerminalEnvelope && (code !== 0 || !cleanedStdout || parsedOutput.isError || parsedOutput.parseError),
      supervisorStopReason: stopReason,
    }).toLowerCase();
    const rate_signals = [
      'rate limit', 'rate-limit', 'too many requests', 'quota exceeded', 'usage limit reached',
      'hit your usage limit', 'hit your limit', "you've hit your session limit",
      "you've hit your weekly limit", 'server is temporarily limiting requests',
      'upgrade to pro', '429', 'credit balance is too low', 'usage limit', 'out of credits',
    ];
    const budget_signals = ['exceeded usd budget','exceeded the usd budget','max-budget-usd','budget exceeded','budget cap reached'];
    const authoritativeApiFailure = claudeApiStatusFailureClass(
      parsedOutput.apiErrorStatus,
      cleanOutput([providerStderr, providerFailureDiagnostic].filter(Boolean).join('\n')),
    );
    const tokenBudgetExceeded = stopReason === 'token_budget';
    const terminalQuotaEvidence = acceptedTerminalQuotaEvidence(parsedOutput, kind);
    const copilotQuotaEvidence = tokenBudgetExceeded ? null : detectCopilotMonthlyQuota({
      provider: kind,
      stdout: stopReason ? '' : cleanedStdout,
      stderr: providerStderr,
      exitCode: code,
    });
    const runClassification = classifyRunFailure({
      provider: kind,
      prompt,
      model: route.resolved_model_identity || null,
      stopReason,
      stdout: cleanedStdout,
      stderr: cleanOutput([providerStderr, providerFailureDiagnostic].filter(Boolean).join('\n')),
      exitCode: code,
      modelFlagSent: !!route.model_flag_sent,
    });
    const cursorActionRequired = runClassification.actionRequired || null;
    const cursorUsageQuotaExhausted = cursorActionRequired?.kind === 'usage_quota_exhausted';
    // A token-budget check-in must never be recolored as a rate limit by
    // ordinary prose (stderr or model text discussing limits). An
    // authoritative provider API 429 status still counts, since it reflects
    // typed evidence rather than free text caught in the failure blob. Any
    // run that produced a typed terminal result document (a clean success,
    // or a malformed-field parse failure) is never reclassified from
    // stderr/text prose either: only a genuine crash with no result document
    // at all may fall back to the prose heuristic.
    // Only a genuinely typed terminal document exempts prose from the
    // rate-limit heuristic. claude_json reports terminalDocumentFound
    // directly; native JSON parsers (grok_json/gemini_cli_json/codex_json)
    // fall back to the exit/output/error shape since they don't set that
    // field. Plain-text output (the codex default parser, and any other
    // unstructured provider) is never a typed document -- a clean-looking
    // exit-zero/stdout text run must still be reclassifiable from stderr
    // prose (Refs #181), since text parsing carries no real success/failure
    // typing at all.
    const hadTypedTerminal = parsedOutput.terminalDocumentFound !== undefined
      ? parsedOutput.terminalDocumentFound
      : (nativeStructuredOutput && code === 0 && !!cleanedStdout && !parsedOutput.isError && !parsedOutput.parseError && !parsedOutput.failureClass);
    const rate_limited = !!terminalQuotaEvidence || (parsedOutput.resultSubtype !== 'error_max_budget_usd'
      && !cursorUsageQuotaExhausted
      && (authoritativeApiFailure === 'rate_limit'
        || !!copilotQuotaEvidence
        || !!runClassification.quotaEvidence
        || (!stopReason && !hadTypedTerminal && rate_signals.some(s => failureBlob.includes(s)))));
    const budget_exceeded = tokenBudgetExceeded || parsedOutput.resultSubtype === 'error_max_budget_usd'
      || authoritativeApiFailure === 'budget'
      || cursorUsageQuotaExhausted
      || (!stopReason && budget_signals.some(s => failureBlob.includes(s)));
    // Some CLIs report unrelated MCP authentication warnings on stderr even
    // after the selected provider completed successfully. Only classify the
    // provider route as unauthenticated when the command failed or produced no
    // usable answer.
    const auth_failed = authoritativeApiFailure === 'auth' || parsedOutput.failureClass === 'auth'
      || (!nativeStructuredOutput && (code !== 0 || !cleanedStdout || parsedOutput.isError)
        && runClassification.kind === 'auth_failed')
      || (entry.oneshot_output_parser === 'codex_json' && parsedOutput.diagnosticIsProviderError === true && runClassification.kind === 'auth_failed');
    const permission_denied = stopReason === 'provider_permission_denied' || copilotDenials.summary().count > 0 || authoritativeApiFailure === 'permission'
      || runClassification.kind === 'headless_command_permission_auto_denied';
    // This is a CLI-reported timeout, not proof of which timer expired.
    // Antigravity emits identical text for local context errors and trajectory
    // errors. Preserve uncertainty unless Relay or structured API status gives
    // the cause; healthy model prose discussing timeouts remains successful.
    const providerInternalTimedOut = (code !== 0 || !cleanedStdout || parsedOutput.isError)
      && hasProviderInternalTimeoutDiagnostic(failureBlob);
    const providerTimedOut = timedOut || authoritativeApiFailure === 'timeout' || providerInternalTimedOut;
    const retainedPartial = !!stopReason && !!parsedOutput.partialDiagnostic;
    const checkpoint = retainedPartial ? parsedOutput.partialCheckpoint : null;
    const modelUnavailableEvidence = claudeModelUnavailableEvidence({
      kind, entry, rawStdout: semanticStdout, parsed: parsedOutput, route, model: execution.model, code,
      exclusions: {
        stopReason, isolationFailed: !isolationCleanup.ok, tokenBudgetExceeded, terminalQuotaEvidence,
        copilotQuotaEvidence, runQuotaEvidence: runClassification.quotaEvidence, cursorActionRequired,
        rate_limited, budget_exceeded, auth_failed, permission_denied, providerTimedOut, timedOut, retainedPartial,
        planRestriction: runClassification.kind === 'plan_restriction',
        // Spilled output keeps only a tail in memory; that tail cannot prove
        // the complete stream had no earlier assistant, tool or subagent line.
        outputSpilled: !!outputSpillPath,
      },
    });
    const finalFailureClass = !isolationCleanup.ok ? 'isolation_cleanup'
      : ['owner_proof_unconfirmed', 'owner_permit_failed'].includes(stopReason) ? stopReason
      : stopReason === 'operator_cancelled' ? 'operator_cancelled'
      : stopReason === 'provider_permission_denied' ? 'policy'
      : ['child_fanout', 'scope_expansion', 'native_transport_limit'].includes(stopReason) ? stopReason
      : stopReason === 'quota_reserve' ? 'quota_reserve'
      : stopReason === 'assessor_stuck' ? 'assessor_stuck'
      : stopReason === 'account_identity_changed' ? 'account_identity_changed'
      : tokenBudgetExceeded ? 'token_budget'
      : parsedOutput.resultSubtype === 'error_max_budget_usd' ? 'budget'
      : cursorUsageQuotaExhausted ? 'budget'
      : runClassification.kind === 'plan_restriction' ? 'plan_restriction'
      : modelUnavailableEvidence ? 'model_unavailable'
      : authoritativeApiFailure || (rate_limited ? 'rate_limit'
        : budget_exceeded ? 'budget'
          : auth_failed ? 'auth'
            : timedOut ? 'timeout'
              : providerInternalTimedOut ? 'provider_timeout_unclassified'
              : permission_denied ? 'policy'
                : parsedOutput.failureClass || (code !== 0 ? runClassification.kind : null));
    const dropped_out = !!stopReason || !isolationCleanup.ok || tokenBudgetExceeded || providerTimedOut || code !== 0 || permission_denied || rate_limited || budget_exceeded
      || auth_failed || parsedOutput.isError || !!parsedOutput.failureClass
      || !!parsedOutput.parseError || !cleanedStdout;
    continuityControl.handoffPath = continuity.saveRun(continuityControl, { stdout: cleanedStdout,
      partial_checkpoint: parsedOutput.partialCheckpoint?.text, writer_diff_summary: collectWriterDiffSummary(), stop_reason: stopReason });
    const sentPayload = sendOneShotResult(res, {
      continuity: { handoffPath: continuityControl.handoffPath, continuityId: continuityControl.continuityId },
      // S3 (Refs #133): the checkpoint saved by latchSupervisorVerdict just
      // before a supervisor kill (wedged/loop_confirmed/burn_without_progress/
      // assessor_stuck) must survive onto the receipt, not just live on
      // continuityControl -- the terminal continuity.saveRun() above
      // reassigns handoffPath to a later, non-stop checkpoint.
      ...(stopCheckpointPath ? { stop_checkpoint_id: runId, stop_checkpoint_path: stopCheckpointPath } : {}),
      kind,
      route,
      exitCode: code,
      stdout: cleanedStdout,
      stderr: cleanOutput([providerStderr, parsedOutput.diagnostic, parsedOutput.parseError].filter(Boolean).join('\n')),
      ...(codexProgressTranscript ? { provider_diagnostic_chars: stderr.length,
        provider_diagnostic_hash: crypto.createHash('sha256').update(stderr).digest('hex') } : {}),
      usage: authoritativeUsage,
      failureClass: finalFailureClass,
      result_subtype: parsedOutput.resultSubtype,
      result_schema_disagreement: parsedOutput.resultSchemaDisagreement,
      provider_retries: parsedOutput.retries,
      provider_stop_reason: parsedOutput.providerStopReason,
      provider_terminal_reason: parsedOutput.terminalReason,
      provider_api_error_status: parsedOutput.apiErrorStatus,
      provider_permission_denials: kind === 'copilot' ? copilotDenials.summary() : parsedOutput.permissionDenials,
      provider_num_turns: parsedOutput.numTurns ?? supervisedUsage?.turns ?? null,
      provider_duration_ms: parsedOutput.providerDurationMs,
      provider_api_duration_ms: parsedOutput.providerApiDurationMs,
      provider_error_count: parsedOutput.errorCount,
      provider_error_observed: parsedOutput.errorObserved,
      provider_error_invalid: parsedOutput.errorInvalid,
      provider_error_diagnostic_truncated: parsedOutput.errorDiagnosticTruncated,
      provider_error_diagnostic: parsedOutput.diagnostic,
      ...(retainedPartial ? {
        partial_result: true,
        partial_diagnostic: parsedOutput.partialDiagnostic,
        partial_diagnostic_truncated: parsedOutput.partialDiagnosticTruncated === true,
        partial_checkpoint: checkpoint?.text || '',
        partial_checkpoint_bytes: checkpoint?.bytes || 0,
        partial_checkpoint_original_bytes: checkpoint?.originalBytes || 0,
        partial_checkpoint_hash: checkpoint?.sha256 || null,
        partial_checkpoint_truncated: checkpoint?.truncated === true,
        partial_checkpoint_event_type: checkpoint?.eventType || null,
        partial_checkpoint_message_id_hash: checkpoint?.messageIdHash || null,
        partial_checkpoint_unavailable_reason: checkpoint?.unavailableReason || null,
        partial_checkpoint_selection_reason: checkpoint?.selectionReason || null,
      } : {}),
      ...(tokenBudgetExceeded ? {
        cleaned_output_unavailable: !cleanedStdout,
        cleaned_output_unavailable_reason: !cleanedStdout
          ? (parsedOutput.parseError ? 'incomplete_or_malformed_terminal_result' : 'terminal_result_had_no_clean_text')
          : null,
        writer_diff_summary: collectWriterDiffSummary(),
      } : {}),
      graceful_finalization: tokenBudgetExceeded || gracefulFinalization.requested
        ? { ...gracefulFinalization } : null,
      quota_evidence: terminalQuotaEvidence || copilotQuotaEvidence || runClassification.quotaEvidence || null,
      provider_action_required: cursorActionRequired || modelUnavailableEvidence,
      transport_output_chars: String(transportStdout).length,
      transport_output_hash: crypto.createHash('sha256').update(String(transportStdout)).digest('hex'),
      rate_limited,
      budget_exceeded,
      auth_failed,
      permission_denied,
      policy_reason: permission_denied ? runClassification.kind : null,
      policy_detail: permission_denied ? runClassification.detail : null,
      model: modelChoice.model,
      model_tier: modelChoice.modelTier,
      stop_reason: stopReason || (providerInternalTimedOut ? 'provider_timeout_unclassified' : null),
      supervisor_stop_reason: stopReason,
      provider_timeout_source: timedOut ? 'relay_supervisor'
        : authoritativeApiFailure === 'timeout' ? 'provider_api_status'
          : providerInternalTimedOut ? 'provider_cli_diagnostic' : null,
      stop_detail: stopDetail || ((permission_denied || code !== 0) ? runClassification.detail : ''),
      provider_budget: supervisor.snapshot().providerBudget,
      provider_budget_enforcement: tokenBudgetExceeded ? stopBudgetEnforcement
        : (supervisor.snapshot().providerUsagePhase === 'unavailable' ? 'unavailable' : supervisor.snapshot().providerUsagePhase),
      progress: supervisor.snapshot(),
      process_census: continuityControl.processCensus || null,
      process_warnings: continuityControl.processWarnings || [],
      native_transport: continuityControl.nativeTransport || null,
      provider_state: kind === 'perplexity' ? readPerplexityState(stderr) : null,
      timed_out: providerTimedOut,
      cancelled: stopReason === 'operator_cancelled',
      dropped_out,
      model_invocation: ownedHandle ? (ownedRunSnapshot()?.modelInvocation ?? null) : true,
    }, {
      kind, prompt, route, startedAt, cwd: resolvedCwd, transportStdout: semanticStdout,
      accountId: dispatchAccount.account?.id || null,
      persistAfterDisconnect: true,
    });
    // GitHub middleware: only successful runs checkpoint — a dropped-out run
    // may have left half-applied edits, which the human should triage first.
    if (sentPayload && !sentPayload.dropped_out) {
      trackRunAfterResponse({ runId, kind, user: runUser, prompt, cwd: resolvedCwd, intent: runIntent });
    }
  };
  if (ownedHandle) {
    ownedHandle.completion.then(observation => {
      if (observation?.evidence === 'process_tree_settled' || settled || res.writableEnded || res.destroyed) return;
      const physical = ownedRunSnapshot();
      continuityControl.handoffPath = continuity.saveRun(continuityControl, { stop_reason: 'execution_uncertain' });
      sendOneShotResult(res, { kind, route, exitCode: -1, stdout: '', stderr: '',
        failureClass: 'execution_uncertain', dropped_out: true, model_invocation: physical?.modelInvocation ?? null,
        physical_attempt_count: physical?.physicalAttemptCount ?? null, physical_settled: false,
        continuity: { handoffPath: continuityControl.handoffPath },
      }, { kind, prompt, route, startedAt, cwd: resolvedCwd, accountId: dispatchAccount.account?.id || null });
      // The semantic failure is available to callers; resources, capacity and
      // the active owner remain held until independent physical proof arrives.
    }).catch(error => console.error('[RelayBridge] owned completion remains held:', error.code || 'OWNER_COMPLETION_UNCONFIRMED'));
    ownedHandle.physicalDone.then(async () => {
      try { await ownedHandle.confirmPhysical(); }
      catch (error) {
        latchSupervisorVerdict({ action: 'kill', reason: 'owner_proof_unconfirmed', detail: 'Physical result could not be committed; the reservation is retained.' });
        console.error('[RelayBridge] owned proof remains held:', error.code || 'OWNER_PROOF_UNAVAILABLE');
      }
      settleFromClose(ownedRunSnapshot()?.rootExit?.code ?? proc.exitCode ?? -1);
    }).catch(error => {
      console.error('[RelayBridge] owned settlement remains held:', error.code || 'OWNER_PROOF_UNAVAILABLE');
    });
  } else proc.on('close', settleFromClose);
  // 'close' waits for every inherited stdio pipe to reach EOF, so a CLI that
  // leaves an MCP server or node shim holding stdout exits without ever firing
  // it: nothing settles, the admission slot stays taken, and the request hangs
  // until the client gives up. 'exit' is the child's own death, so settle from
  // a grace window after it — the same guarantee runProbe arms after a kill
  // ("killing the tree is not a guarantee of an exit event"). A normal run's
  // 'close' lands within microseconds of 'exit' and wins the `settled` race, so
  // this only fires when a survivor is holding the pipe open.
  proc.on('exit', (code) => {
    if (ownedHandle) return;
    const graceful = setTimeout(() => settleFromClose(code === null ? -1 : code), ONESHOT_CLOSE_GRACE_MS);
    if (typeof graceful.unref === 'function') graceful.unref();
  });
  // Providers without a placeholder (Claude/Codex/Perplexity wrapper) read
  // stdin. Antigravity consumes {prompt}; Grok consumes {prompt_file}.
  if (ownedHandle) {
    try {
      if (await ownedHandle.permit() !== true) throw Object.assign(new Error('Provider permit was declined.'), { code: 'OWNER_PERMIT_UNCONFIRMED' });
    }
    catch (error) {
      latchSupervisorVerdict({ action: 'kill', reason: 'owner_permit_failed', detail: 'Provider permission was not confirmed.' });
      ownedHandle.stop();
      try { await ownedExecutionBackend.abortBeforePermit(ownedHandle.ownerId, 'Owned provider permit was not confirmed.'); } catch {}
      return;
    }
  }
  if (promptTransport === 'stdin_stream_json') {
    try {
      proc.stdin.write(initialStreamFrame, (error) => {
        if (!error) return;
        providerInputWriteError = true;
        closeProviderInput();
      });
    } catch {
      providerInputWriteError = true;
      closeProviderInput();
    }
  } else if (promptTransport === 'stdin') {
    try { proc.stdin.write(effectivePrompt); proc.stdin.end(); } catch {}
  } else {
    try { proc.stdin.end(); } catch {}
  }
}

// Internal unified-run, reserve and qualification fields are server-owned.
function refuseInternalFields(req, res) {
  try { assertNoInternalFields(req.body || {}); return false; }
  catch (error) {
    res.status(400).json({ ok: false, error: 'Request carries server-internal fields.', errorCode: error.code,
      model_invocation: false, physical_attempt_count: 0 });
    return true;
  }
}
app.post('/api/oneshot', trackedHandler((req, res) => refuseInternalFields(req, res) ? undefined : executeOneShot({
  ...req.body,
  _relayClient: req.get('X-RelayBridge-Client') || null,
  _relayClientDeadlineAt: req.get('X-RelayBridge-Client-Deadline-At') || null,
}, res)));

// ---- Async task queue (lib/task-queue.js) --------------------------------
// Submission is decoupled from collection so work outlives the surface that
// started it: submit from a chat, collect from Cowork or the CLI later.
const { createTaskQueue } = require('./lib/task-queue');
// Initialize before the queue: startup reconciliation also reports failures.
const incidentLog = createIncidentLog({
  dataDir: path.join(DATA_DIR, 'incidents'),
  log: (m) => console.log(m),
});
ownedExecutionBackend = createOwnedExecutionBackend({
  enabled: loadConfig()._ownership?.enabled === true, dataDir: DATA_DIR,
  receiptStoreId: RECEIPT_STORE_IDENTITY.id,
  getTaskQueue: () => taskQueue, getPipeline: () => workflowPipeline,
  readExecutionIdentity: task => ownedDispatchIdentities.get(task.id) || null,
  validateLaunchAdmission: binding => {
    const captured = ownedNativeAdmissions.get(binding.taskId);
    return !!captured && captured.runId === binding.runId && validateClaudeLaunchAdmission(captured.identity, captured.env, captured.reserveCheck);
  },
});
const taskQueue = createTaskQueue({
  dataDir: path.join(DATA_DIR, 'tasks'),
  executeOneShot, readCollab, writeCollab,
  autoStart: false,
  executionOwners: ownedExecutionBackend.taskAuthority,
  requiresExecutionOwner: task => ownedExecutionBackend.requiresOwnedTask(task),
  appendDeliveryReceipt: createDeliveryReceiptSink({ directory: RECEIPTS_DIR, append: appendBridgeReceiptRecord }),
  stopExecution: (task) => { for (const run of continuityControls.values()) {
    if (task.body?.requestId && run.route.request_id === task.body.requestId) run.stop?.('client_cancelled');
  } },
  receiptStoreId: RECEIPT_STORE_IDENTITY.ready ? RECEIPT_STORE_IDENTITY.id : null,
  maxConcurrent: CONCURRENCY_POLICY.maxConcurrentTasks,
  onFailure: (task) => incidentLog.report(taskFailureDetails(task)),
  log: (m) => console.log(m),
});

app.post('/api/tasks', trackedHandler(async (req, res) => {
  if (refuseInternalFields(req, res)) return;
  try {
    const input = req.body || {};
    if (input.deliveryMode !== undefined && input.deliveryMode !== 'queued') {
      throw validationError('invalid_delivery', 'deliveryMode', 'deliveryMode must be queued when supplied');
    }
    const providerBudget = validateProviderBudget(input.providerBudget);
    validateChildProcessPolicy(input.childProcessPolicy);
    const { classifyTask } = await ROUTER_MODULE_PROMISE;
    const classifiedTaskTier = typeof input.prompt === 'string'
      ? classifyTask(input.prompt).tier : undefined;
    const taskTier = input.taskTier !== undefined ? input.taskTier : input.execution != null ? undefined : classifiedTaskTier;
    const modelTier = input.modelTier !== undefined
      ? input.modelTier : input.execution != null ? undefined : modelTierForTaskTier(taskTier);
    const budgetTaskTier = typeof input.budgetTaskTier === 'string'
      ? input.budgetTaskTier
      : input.execution?.resolvedTaskTier || taskTier || classifiedTaskTier;
    const prepared = { ...input, _relayClient: req.get('X-RelayBridge-Client') || null, dangerous: input.dangerous === true, providerBudget, budgetTaskTier, taskTier, modelTier };
    const snapshot = captureAllowedCwdIdentity(prepared.cwd);
    const controls = validateProviderIntent(prepared, loadConfig(), snapshot);
    if (input.expectedCwdIdentityHash !== undefined && input.expectedCwdIdentityHash !== snapshot.cwdIdentityHash
      || input.expectedCwdPolicyId !== undefined && input.expectedCwdPolicyId !== CWD_POLICY_IDENTITY
      || input.expectedPromptHash !== undefined && input.expectedPromptHash !== controls.promptEvidence.effectiveHash) {
      throw validationError('queued_admission_changed', 'expectedCwdIdentityHash', 'Queued admission no longer matches the accepted workspace or prompt.');
    }
    if (controls.outputProfile && controls.preparedPrompt.length > 100000) {
      throw profileError('The compiled task exceeds the queue limit of 100000 characters; shorten the original task or guidance.');
    }
    const { outputProfile: _selection, ...queueBody } = prepared;
    const submitted = { ...queueBody, cwd: snapshot.resolved,
      ...(controls.outputProfile ? { prompt:controls.preparedPrompt, title:input.title || input.prompt.split('\n')[0] } : {}),
      execution: controls.execution };
    if (input.deliveryMode === 'queued') {
      const { taskId, deliveryMode, ...intent } = submitted;
      intent.requestId = input.requestId === undefined ? `queued:${taskId}` : input.requestId;
      intent.cwd = snapshot.resolved;
      intent.expectedCwdIdentityHash = snapshot.cwdIdentityHash;
      intent.expectedCwdPolicyId = CWD_POLICY_IDENTITY;
      intent.expectedPromptHash = controls.promptEvidence.effectiveHash;
      taskQueue.submitDurable(taskId, intent);
      return res.status(202).json(taskQueue.getResult(taskId));
    }
    res.json(taskQueue.submit(submitted));
  }
  catch (err) {
    if (['TASK_INTENT_CONFLICT', 'QUEUE_EXECUTION_UNCERTAIN', 'DELIVERY_UNAVAILABLE', 'INVALID_DELIVERY'].includes(err.code)) return sendDeliveryError(res, err);
    return rejectInvalidIntent(res, req.body || {}, err);
  }
}));
function sendDeliveryError(res, error) {
  const code = error.code || 'INVALID_DELIVERY';
  const status = code === 'TASK_NOT_FOUND' ? 404 : ['TASK_INTENT_CONFLICT', 'RESULT_IDENTITY_MISMATCH'].includes(code) ? 409
    : ['DELIVERY_UNAVAILABLE', 'QUEUE_EXECUTION_UNCERTAIN'].includes(code) ? 503 : 400;
  return res.status(status).json({ ok: false, code,
    error: ['TASK_NOT_FOUND', 'TASK_INTENT_CONFLICT', 'RESULT_IDENTITY_MISMATCH', 'DELIVERY_UNAVAILABLE', 'QUEUE_EXECUTION_UNCERTAIN', 'INVALID_DELIVERY'].includes(code)
      ? error.message : 'invalid result delivery request', model_invocation: false });
}
app.get('/api/tasks/:id/result', (req, res) => {
  try { res.json(taskQueue.getResult(req.params.id)); }
  catch (error) { sendDeliveryError(res, error); }
});
app.post('/api/tasks/:id/result/ack', (req, res) => {
  try { res.json(taskQueue.acknowledgeResult(req.params.id, req.body || {})); }
  catch (error) { sendDeliveryError(res, error); }
});
app.get('/api/tasks', (req, res) => {
  try { res.json({ tasks: taskQueue.list({ collab: req.query.collab, status: req.query.status, limit: req.query.limit }), stats: taskQueue.stats() }); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
app.get('/api/tasks/:id', (req, res) => {
  try {
    const task = taskQueue.get(req.params.id);
    if (!task) return res.status(404).json({ error: 'task not found' });
    res.json(task);
  } catch (err) { res.status(400).json({ error: err.message }); }
});
app.post('/api/tasks/:id/cancel', (req, res) => {
  try { res.json(taskQueue.cancel(req.params.id)); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

// ---- Incident inbox (lib/incident-log.js) --------------------------------
// A phase that stops because the provider omitted its verdict marker looks
// exactly like a crash from the outside.  This records which it was, with the
// exact ids, sanitized and deduplicated.
app.get('/api/incidents', (req, res) => {
  try {
    res.json({
      incidents: incidentLog.list({
        status: req.query.status, classification: req.query.classification, limit: req.query.limit,
      }),
      stats: incidentLog.stats(),
    });
  } catch (err) { res.status(400).json({ error: err.message }); }
});
app.get('/api/incidents/:id', (req, res) => {
  const incident = incidentLog.get(req.params.id);
  if (!incident) return res.status(404).json({ error: 'incident not found' });
  res.json(incident);
});
app.post('/api/incidents/:id/ack', (req, res) => {
  try { res.json(incidentLog.acknowledge(req.params.id, req.body || {})); }
  catch (err) { res.status(404).json({ error: err.message }); }
});

// ---- Delegation (lib/delegation.js) --------------------------------------
// Accepts a batch of asks, ranks them, picks the cheapest capable provider for
// each, and hands them to the queue above under an explicit handoff contract.
// It owns no processes and no second queue.
// Classification and provider selection are async (the router module and the
// diagnostics sweep both are), while the coordinator is deliberately sync so it
// can be tested without a bridge.  The route resolves both up front and hands
// the results in.
let delegationClassifier = () => ({ tier: 'standard' });
let delegationSelection = new Map();

const delegation = createDelegationCoordinator({
  dataDir: path.join(DATA_DIR, 'delegations'),
  taskQueue,
  incidents: incidentLog,
  classify: (prompt) => delegationClassifier(prompt),
  selectProvider: ({ task }) => delegationSelection.get(task) || {
    ready: false, reason: 'no plan was computed for this task',
  },
  prepareTaskBody: (body) => {
    const snapshot = captureAllowedCwdIdentity(body.cwd);
    if ((body.expectedCwdIdentityHash && body.expectedCwdIdentityHash !== snapshot.cwdIdentityHash)
      || (body.expectedCwdPolicyId && body.expectedCwdPolicyId !== CWD_POLICY_IDENTITY)) {
      throw cwdIdentityChangedError(body.expectedCwdIdentityHash, snapshot.cwdIdentityHash);
    }
    const controls = validateProviderIntent(body, loadConfig(), snapshot);
    return { ...body, execution: controls.execution, cwd: snapshot.resolved,
      expectedCwdIdentityHash: snapshot.cwdIdentityHash, expectedCwdPolicyId: CWD_POLICY_IDENTITY };
  },
  log: (m) => console.log(m),
});

app.post('/api/delegate', rateLimit(delegationRateLimitOptions), trackedHandler(async (req, res) => {
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  const input = req.body || {};
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  if (!tasks.length) return res.status(400).json({ error: 'tasks (non-empty array) required' });
  if (tasks.length > 50) return res.status(400).json({ error: 'a delegation batch is limited to 50 tasks' });
  try {
    const { classifyTask } = await ROUTER_MODULE_PROMISE;
    delegationClassifier = classifyTask;
    if (tasks.some((task) => !task || typeof task !== 'object' || Array.isArray(task)
      || typeof (task.prompt || task.objective) !== 'string' || !(task.prompt || task.objective).trim())) {
      return res.status(400).json({ error: 'every task must be an object with a non-empty string prompt' });
    }
    // Delegated invocations carry a fixed field list, so a per-task funding or
    // account selector would be dropped and the task launched on the default
    // route. Refuse the whole batch instead.
    for (const task of tasks) {
      try {
        assertCanonicalFunding(task, false);
        if (Object.hasOwn(task, 'expectedAccountId')) throw Object.assign(new Error('funding_envelope_unsupported'), { code: 'funding_envelope_unsupported' });
      } catch (error) {
        return res.status(400).json({ error: error.code, errorCode: error.code, model_invocation: false, physical_attempt_count: 0 });
      }
    }
    const selection = new Map();
    for (const task of tasks) {
      const prompt = (task.prompt || task.objective).trim();
      if (!prompt) continue;
      let plan;
      try {
        // A task that cannot be planned is recorded as blocked with the reason,
        // not allowed to fail the whole batch: the other asks are still valid.
        plan = (await planTask({
          task: prompt,
          requestedEffort: task.effort ?? null,
          intent: { ...task, cwd: task.cwd || input.cwd },
          signal: controller.signal,
          taskTierOverride: delegationTaskTier(task, classifyTask(prompt)),
          kind: typeof task?.kind === 'string' ? task.kind : null,
          requestedProviderBudget: validateProviderBudget(task?.providerBudget),
          filesystemAuthority: planningFilesystemAuthority({
            dangerous: task?.dangerous === true,
            acknowledgeFilesystemWrites: task?.acknowledgeFilesystemWrites === true,
          }),
        })).plan;
      } catch (err) {
        selection.set(task, { ready: false, reason: err.message });
        continue;
      }
      // Cheapest capable, not "the best available": the whole point of
      // delegating is that a frontier seat is the last resort, not the default.
      const choice = plan.cheapestCapable || plan.primary;
      selection.set(task, choice && choice.ready !== false ? {
        kind: choice.kind,
        modelTier: choice.modelTier,
        effort: choice.effort,
        costClass: choice.costClass,
        providerBudget: choice.providerBudget,
        ready: true,
        execution: choice.execution,
        invocation: {
          cwd: captureAllowedCwdIdentity(task.cwd || input.cwd).resolved,
          requiresWorkspaceAccess: task.requiresWorkspaceAccess, inlineEvidence: task.inlineEvidence,
          maxEffortOverride: task.maxEffortOverride, timeoutMs: task.timeoutMs,
        },
        alternates: (plan.alternates || []).map((alt) => ({ kind: alt.kind, costClass: alt.costClass })),
      } : {
        ready: false,
        kind: choice?.kind || null,
        reason: choice?.reason || plan.guidance?.[0] || 'no ready provider for this task',
      });
    }
    if (controller.signal.aborted || res.destroyed) return;
    delegationSelection = selection;
    res.json(delegation.delegate({ ...input, actor: input.actor || req.get('X-RelayBridge-Client') || 'delegator' }));
  } catch (err) {
    const status = err.code === 'OWNERSHIP_CONFLICT' ? 409 : 400;
    if (!res.destroyed && !res.writableEnded) res.status(status).json({ error: err.message, code: err.code || null });
  } finally {
    delegationSelection = new Map();
  }
}));
app.get('/api/delegations', (req, res) => {
  try { res.json({ delegations: delegation.list({ status: req.query.status, limit: req.query.limit }), stats: delegation.stats() }); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
app.get('/api/delegations/:id', (req, res) => {
  try {
    const record = delegation.resume(req.params.id);
    res.json(record);
  } catch (err) { res.status(err.code === 'NOT_FOUND' ? 404 : 400).json({ error: err.message }); }
});
app.post('/api/delegations/:id/outcome', (req, res) => {
  const { taskRef, ...outcome } = req.body || {};
  if (!taskRef) return res.status(400).json({ error: 'taskRef required' });
  try { res.json(delegation.recordOutcome(req.params.id, taskRef, outcome)); }
  catch (err) { res.status(err.code === 'NOT_FOUND' ? 404 : 400).json({ error: err.message, code: err.code || null }); }
});
app.post('/api/delegations/:id/escalation', (req, res) => {
  const { taskRef, ...decision } = req.body || {};
  if (!taskRef) return res.status(400).json({ error: 'taskRef required' });
  try { res.json(delegation.decideEscalation(req.params.id, taskRef, decision)); }
  catch (err) {
    const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'HUMAN_GATE_REQUIRED' ? 403 : 400;
    res.status(status).json({ error: err.message, code: err.code || null });
  }
});

// ---- Codex -> Claude staged workflows -----------------------------------
// The controller owns phase dispatch; the pipeline owns durable artifacts and
// the single canonical-workspace writer lease.  Provider tasks stay in the
// existing queue so they survive client disconnects and retain normal receipt,
// quota, timeout, and filesystem-policy handling.
// Late-bound: the shared holder check needs continuity and unified runs, which
// are created after the pipeline. Until then lease acquisition fails closed.
let workflowWriterBusy = () => ({ holder: 'writer_holders_unavailable' });
const workflowPipeline = createWorkflowPipeline({ dataDir: DATA_DIR, executionOwners: ownedExecutionBackend.writerAuthority,
  externalWriterBusy: (cwd, options) => workflowWriterBusy(cwd, options) });
const { createRequestLedger } = require('./lib/request-ledger');
const requestLedger = createRequestLedger({ dataDir: path.join(DATA_DIR, 'requests') });
const workflowController = createWorkflowController({
  pipeline: workflowPipeline,
  taskQueue,
  loadConfig,
  incidents: incidentLog,
  requestLedger,
  ownedExecution: ownedExecutionBackend,
  log: (message) => console.log(message),
});
registerOwnedWorkflowRoutes({ app, pipeline: workflowPipeline, backend: ownedExecutionBackend.writerRecoveryBackend,
  assertActionIdentity(req) {
    if (!BRIDGE_BUILD_IDENTITY.ready || !RECEIPT_STORE_IDENTITY.ready
      || req.get('x-relaybridge-expected-build-id') !== BRIDGE_BUILD_ID
      || req.get('x-relaybridge-expected-receipt-store-id') !== RECEIPT_STORE_IDENTITY.id) {
      throw Object.assign(new Error('identity mismatch'), { code: 'BRIDGE_IDENTITY_MISMATCH' });
    }
  },
});

const WORKFLOW_NOT_FOUND_CODES = new Set(['WORKFLOW_NOT_FOUND', 'NOT_FOUND']);
const WORKFLOW_CONFLICT_CODES = new Set([
  'WORKFLOW_EXISTS', 'WORKFLOW_TERMINAL', 'INVALID_TRANSITION',
  'WRITER_CONFLICT', 'WRITER_LEASE_HELD_EXPIRED', 'WRITER_TASK_RUNNING', 'LEASE_MISMATCH', 'LEASE_MISSING',
  'LEASE_EXPIRED', 'LEASE_NOT_REQUIRED', 'REVISION_NOT_REQUESTED',
  'REVISION_REQUIRED', 'PROVIDER_TASK_ACTIVE', 'PROVIDER_TASK_MISMATCH',
  'PROVIDER_TASK_REUSED', 'PROVIDER_RETRY_MISMATCH', 'PROVIDER_RETRY_EXHAUSTED',
  'PROVIDER_RETRY_NOT_ALLOWED', 'FULL_PERMISSION_REQUIRED', 'PROVIDER_RESTRICTION', 'filesystem_contract_unsupported',
  'WRITER_EXECUTION_UNCERTAIN', 'EXECUTION_TERMINATION_REQUIRED',
]);

function sendWorkflowError(res, error) {
  const code = typeof error?.code === 'string' ? error.code : 'WORKFLOW_ERROR';
  const status = WORKFLOW_NOT_FOUND_CODES.has(code) ? 404
    : WORKFLOW_CONFLICT_CODES.has(code) ? 409
      : code === 'ARTIFACT_TOO_LARGE' ? 413
        : code === 'ARTIFACT_TRUNCATED' ? 409
      : code === 'PROVIDER_UNAVAILABLE' || code === 'OWNER_BACKEND_UNAVAILABLE' ? 503
        : code.startsWith('INVALID_') || code === 'invalid_write_contract' || code === 'PATH_ESCAPE' ? 400 : 500;
  return res.status(status).json({
    ok: false,
    code,
    error: status === 500 ? 'workflow operation failed' : error.message,
    ...(status !== 500 && error?.details ? { details: error.details } : {}),
  });
}

function workflowCreationInput(body) {
  const permissionMode = body.permissionMode == null ? 'safe' : body.permissionMode;
  const acknowledged = body.acknowledgeFilesystemWrites === true;
  if (permissionMode === 'full' && !acknowledged) {
    const error = new Error('permissionMode=full requires acknowledgeFilesystemWrites=true');
    error.code = 'INVALID_ARGUMENT';
    throw error;
  }
  if (permissionMode !== 'full' && acknowledged) {
    const error = new Error('acknowledgeFilesystemWrites is valid only with permissionMode=full');
    error.code = 'INVALID_ARGUMENT';
    throw error;
  }
  return {
    ...body,
    cwd: resolveAllowedCwd(body.cwd),
    permissionMode,
  };
}

const requestContract = require('./lib/request-contract');
function sendRequestError(res, error) {
  const message = String(error?.message || '');
  const notFound = ['request not found', 'requirement not found'].includes(message);
  const conflict = ['request already exists', 'conflicting eventId', 'workflow link capacity reached',
    'request ledger capacity reached; archive explicitly before adding requests',
    'event capacity reached; evidence history was preserved',
    'request ledger byte capacity reached; prior evidence was preserved'].includes(message);
  const invalid = error?.name === 'ZodError' || /^(?:invalid (?:requestId|actor|requirementId|summary|eventId|evidence ref|runId|taskId|incidentId|receiptId|invocationId|attemptId)|duplicate requirementId|confirmed milestones require evidence|rejected or missing evidence requires a reason)$/.test(message);
  if (!notFound && !conflict && !invalid) return sendWorkflowError(res, error);
  return res.status(notFound ? 404 : conflict ? 409 : 400).json({ ok: false,
    code: notFound ? 'REQUEST_NOT_FOUND' : conflict ? 'REQUEST_CONFLICT' : 'INVALID_REQUEST',
    error: error?.name === 'ZodError' ? 'invalid request shape or bounds' : message });
}
app.get('/api/requests', (req, res) => res.json({ requests: requestLedger.list(), assertionsOnly: true }));
app.post('/api/requests', (req, res) => {
  try { res.status(201).json({ request: workflowController.createRequest(requestContract.create.parse(req.body)), assertionsOnly: true }); }
  catch (error) { sendRequestError(res, error); }
});
app.get('/api/requests/:requestId', (req, res) => {
  try { res.json({ request: workflowController.getRequest(requestContract.id.parse(req.params.requestId), {
    revision: req.query.revision == null ? undefined : requestContract.revision.parse(req.query.revision),
  }), assertionsOnly: true }); }
  catch (error) { sendRequestError(res, error); }
});
app.post('/api/requests/:requestId/workflows', (req, res) => {
  try {
    const input = requestContract.link.parse(req.body);
    res.json({ link: workflowController.linkRequest(input.runId, { ...input, requestId: requestContract.id.parse(req.params.requestId) }), assertionsOnly: true });
  } catch (error) { sendRequestError(res, error); }
});
app.post('/api/requests/:requestId/evidence', (req, res) => {
  try { res.json({ event: workflowController.recordRequirementEvidence(requestContract.id.parse(req.params.requestId),
    requestContract.evidence.parse(req.body)), assertionsOnly: true }); }
  catch (error) { sendRequestError(res, error); }
});

app.post('/api/workflows', (req, res) => {
  try {
    const workflow = workflowController.create(workflowCreationInput(req.body || {}));
    res.status(201).json({ workflow, nextActions: workflowController.nextActions(workflow) });
  } catch (error) { sendWorkflowError(res, error); }
});

app.get('/api/workflows', (req, res) => {
  try {
    const limit = req.query.limit == null ? 50 : Number(req.query.limit);
    res.json({ workflows: workflowController.list({ phase: req.query.phase || undefined, limit }) });
  } catch (error) { sendWorkflowError(res, error); }
});

app.get('/api/workflows/:runId', (req, res) => {
  try {
    res.json(workflowController.view(req.params.runId, {
      includeArtifacts: req.query.includeArtifacts !== 'false',
    }));
  } catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/reconcile', (req, res) => {
  try {
    res.status(202).json(workflowController.reconcile(req.params.runId, {
      includeArtifacts: req.body?.includeArtifacts !== false,
    }));
  } catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/research', (req, res) => {
  try { res.status(202).json(workflowController.submitResearch(req.params.runId, req.body || {})); }
  catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/implementation/claim', (req, res) => {
  try { res.json(workflowController.startImplementation(req.params.runId, req.body || {})); }
  catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/implementation/start', (req, res) => {
  try {
    const body = req.body || {};
    validateWorkspaceWriteContract(body);
    res.status(202).json(workflowController.startManagedImplementation(req.params.runId, body));
  } catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/implementation/complete', (req, res) => {
  try { res.status(202).json(workflowController.completeImplementation(req.params.runId, req.body || {})); }
  catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/revision/start', (req, res) => {
  try { res.status(202).json(workflowController.startRevision(req.params.runId, req.body || {})); }
  catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/revision/claim', (req, res) => {
  try { res.json(workflowController.claimRevision(req.params.runId, req.body || {})); }
  catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/revision/complete', (req, res) => {
  try {
    const workflow = workflowController.completeRevision(req.params.runId, req.body || {});
    res.json({ workflow, nextActions: workflowController.nextActions(workflow) });
  } catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/final-review/start', (req, res) => {
  try { res.status(202).json(workflowController.startFinalReview(req.params.runId)); }
  catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/provider/retry', (req, res) => {
  try {
    res.status(202).json(workflowController.retryFailedProvider(req.params.runId, {
      actor: req.body?.actor || 'operator',
    }));
  } catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/lease/renew', (req, res) => {
  try { res.json(workflowController.renewWriterLease(req.params.runId, req.body || {})); }
  catch (error) { sendWorkflowError(res, error); }
});

app.post('/api/workflows/:runId/cancel', (req, res) => {
  try { res.json(workflowController.cancel(req.params.runId, req.body || {})); }
  catch (error) { sendWorkflowError(res, error); }
});

// ---- Usage ledger + fuel gauge (lib/usage-ledger.js) ---------------------
// Records every run's tokens, duration and shadow cost so the fleet drains
// evenly and "what would this cost on metered pricing" is answerable while on
// subscription plans.
const { createCooldownStore, parseRetryAfter } = require('./lib/provider-cooldown');
const { validCorrectionRequest, readCorrectionReceipts, authorizeContextCorrection } = require('./lib/cooldown-correction');
const resetRecovery = require('./lib/cooldown-reset-reconciliation');
const { checkGrounding, prepareGroundedPrompt, verifyReferencedPaths } = require('./lib/workspace-grounding');
const {
  classifyRunFailure,
  vendorEvidenceText,
  receiptFailureKind,
  classifyProviderHttpFailure,
  detectCopilotMonthlyQuota,
  isHostedApiKeyMissingError,
  HOSTED_API_KEY_MISSING_CODE,
} = require('./lib/provider-failure');
// Issue #17: readiness proves auth, not quota. A seat that returned 429 stays
// "ready" forever unless the 429 is remembered, so remember it durably and
// share it with every client.
const cooldowns = createCooldownStore({
  file: path.join(DATA_DIR, 'cooldowns.json'),
  log: (m) => console.log(m),
});

const {
  createUsageLedger, OPERATOR_QUOTA_PROVENANCE, MAX_OPERATOR_QUOTA_TTL_MS,
} = require('./lib/usage-ledger');
const { parseGrokQuota429, normalizeQualitativeQuotaExhaustion } = require('./lib/vendor-quota');
const {
  disconnectFailureClass,
  resolveCancellationTerminalState,
} = require('./lib/cancellation-state');
const {
  levelCandidates, suggestTierAdjustment, fleetBalance,
  applyCooldownsToDiagnostics, activeVendorQuotaExhaustion,
  applyVendorQuotaExhaustionToDiagnostics,
  levelRouteSelection,
} = require('./lib/load-leveller');

function loadUsageBudgets() {
  try {
    const fp = path.join(ROOT, 'config', 'usage-budgets.json');
    return fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : {};
  } catch { return {}; }
}
const usageBudgetsFile = loadUsageBudgets();
const quotaSeatRegistry = buildQuotaSeatGroups(loadConfig());
function quotaSeatForProvider(provider) {
  return quotaSeatRegistry.providerToQuotaSeat[provider] || provider;
}
function coolingQuotaStates() {
  const cfg = loadConfig();
  const seats = new Set([...Object.keys(cfg).filter(kind => isAiProviderEntry(kind, cfg[kind])), ...Object.keys(currentQuotaSeatGroups()), ...Object.keys(cooldowns.all())]);
  return [...seats].map((seat) => cooldowns.status(seat)).filter((state) => state.cooling).map((state) => {
    const quotaSeat = quotaSeatForProvider(state.seat);
    const accountScoped = state.scope !== 'model';
    return {
      ...state,
      quotaSeat,
      aliases: accountScoped
        ? (quotaSeatRegistry.groups[quotaSeat]?.providers || [state.seat])
        : [state.seat],
    };
  });
}
function filterCandidatesByQuotaCooldown(candidates = [], explicit = null, coolingStates = coolingQuotaStates()) {
  const byAlias = new Map();
  for (const state of coolingStates || []) {
    for (const alias of state.aliases || []) byAlias.set(alias, state);
  }
  const usable = [];
  const skipped = [];
  for (const candidate of candidates) {
    const seat = typeof candidate === 'string' ? candidate : candidate.seat;
    const state = byAlias.get(seat);
    const item = typeof candidate === 'string' ? { seat } : { ...candidate };
    if (state) skipped.push({ ...item, cooldown: state });
    else usable.push({ ...item, cooldown: state || null });
  }
  return { usable, skipped, allCooling: usable.length === 0 && skipped.length > 0 };
}
const subscriptionUsage = createSubscriptionUsage({ dataDir: path.join(DATA_DIR, 'usage') });
const creditPreferences = createCreditPreferences({ dataDir: path.join(DATA_DIR, 'allocated-credit') });
const fundingProfiles = createFundingProfiles({ dataDir: DATA_DIR });
// The only qualification authority. Its adapters come solely from the owner's
// RELAYBRIDGE_INCLUDED_CREDIT_OWNER_ATTESTED setting in the bridge environment,
// read once here (lib/owner-attested-credit.js). Unset, it has no adapters and
// included API credit is never admitted. Settings, HTTP and MCP cannot add an
// adapter or supply a qualification.
const OWNER_ATTESTED_PROVIDERS = ownerAttestedProviders(process.env);
const apiQualificationAuthority = createQualificationAuthority({ adapters: ownerAttestedAdapters(process.env) });
// The only prepaid authority: the owner's private permit at a fixed path in
// DATA_DIR, re-read on every resolve. Nothing here writes or renews it.
const prepaidAuthority = createPrepaidAuthority({ dataDir: DATA_DIR });
const promotionalAuthority = createPromotionalAuthority({ dataDir: DATA_DIR });
const apiAgentStore = createCheckpointStore({ dataDir: DATA_DIR });
const creditLedger = createCreditLedger({ dataDir: DATA_DIR });
// Exact provider-to-secret map. An unknown provider reads nothing and stays
// unbound; it never falls through to another provider's key.
const API_CREDENTIAL_NAMES = Object.freeze({ claude: CREDIT_SECRET_NAMES[0], openai: CREDIT_SECRET_NAMES[1] });
const readApiCredential = provider => Object.hasOwn(API_CREDENTIAL_NAMES, provider) ? process.env[API_CREDENTIAL_NAMES[provider]] || '' : '';
// Lazy: routing builds this for the profile's provider. The returned thunk is
// called only by a qualification adapter or, after a prepaid permit's file,
// scope and window check out, to compare its credential HMAC.
const apiCredentialSourceFor = provider => () => {
  const value = readApiCredential(provider);
  return value ? { value, fingerprint: apiAgentStore.fingerprint(value) } : null;
};
// Reconcile only checkpoints whose owner is proven dead; live or unverifiable
// owners are left alone. Nothing is created when no checkpoint store exists.
if (fs.existsSync(path.join(DATA_DIR, 'api-agent'))) {
  try {
    const reconciled = apiAgentStore.reconcile().filter(r => !['unchanged', 'skipped'].includes(r.action));
    if (reconciled.length) console.warn(`[api-agent] reconciled ${reconciled.length} checkpoint(s): ${reconciled.map(r => `${r.runId}=${r.action}`).join(', ')}`);
  } catch (error) { console.warn(`[api-agent] checkpoint reconciliation skipped: ${error.code || error.message}`); }
}
const usageLedger = createUsageLedger({
  nativeHeadroom: (seat, options) => subscriptionUsage.headroom(seat, options),
  dataDir: path.join(DATA_DIR, 'usage'),
  budgets: usageBudgetsFile.budgets || {},
  pricing: usageBudgetsFile.pricing || undefined,
  quotaSeats: quotaSeatRegistry.providerToQuotaSeat,
  log: (m) => console.log(m),
});

function continuityCandidate({ kind, cwd, modelTier, effort, model, accountId, workflowId }) {
  const cfg = loadConfig(), entry = cfg[kind];
  if (!entry || !['light', 'standard', 'heavy'].includes(modelTier) || !entry.oneshot_safe?.length) return null;
  if (workflowId) {
    const workflow = workflowPipeline.get(workflowId);
    if (!workflow || workflow.cwd !== cwd || workflow.phasePolicy?.implementation?.provider
      && workflow.phasePolicy.implementation.provider !== kind) return null;
    const allowed = workflow.providerPreferences?.implementation;
    if (allowed?.length && !allowed.includes(kind)) return null;
  }
  try {
    const intent = { kind, prompt: 'Read the project handoff and return a bounded read-only coordination plan.',
      cwd, dangerous: false, modelTier, effort, model, requiresWorkspaceAccess: true };
    const controls = validateProviderIntent(intent, cfg, captureAllowedCwdIdentity(cwd));
    if (controls.execution.model == null || !model && controls.execution.resolvedModelTier !== modelTier) return null;
    const account = resolveDispatchAccount(kind, entry, { model: controls.execution.model, requiredAccountId: accountId, ignoreNativeReserve: true });
    // Preserve unavailable/low source identity for checkpointing. Dispatch itself
    // independently enforces admission; unknown quota cannot qualify a successor.
    if (account.exhausted || !account.quotaSeat) return null;
    return { kind, modelTier: controls.execution.resolvedModelTier, effort, model: controls.execution.model,
      accountId: account.account?.id || providerAccounts.DEFAULT_ACCOUNT_ID, quotaSeat: account.quotaSeat, bucket: entry.native_usage_bucket || null };
  } catch { return null; }
}
const continuity = createContinuity({ dataDir: DATA_DIR, quota: subscriptionUsage, queue: taskQueue,
  resolveCandidate: continuityCandidate, activeControls: () => [...continuityControls.values(), ...writerReservations.values()] });

// ---- Shared writer holders (unified runs, workflows, coordinators) --------
// A corrupt or unreadable workflow lock holds every workspace.
function workflowLockHolder(cwd, { taskId = null, exceptRunId = null } = {}) {
  let locks;
  try { locks = workflowPipeline.listWriterLocks(); } catch { return { holder: 'workflow_writer_lock', id: null }; }
  for (const lock of locks) {
    if (!lock.corrupt && lock.runId && lock.runId === exceptRunId) continue;
    if (!lock.corrupt && !workspacesOverlap(cwd, lock.cwd)) continue;
    if (!lock.corrupt && taskId) {
      try { if (workflowPipeline.get(lock.runId)?.providerTask?.taskId === taskId) continue; } catch { /* unknown state holds */ }
    }
    return { holder: 'workflow_writer_lock', id: lock.runId || null };
  }
  return null;
}
function unifiedRunHolder(cwd, { taskId = null, exceptRunId = null } = {}) {
  const intent = taskId ? taskQueue.get(taskId)?.delivery?.intentHash || null : null;
  try { return unifiedRuns.holderFor(cwd, { taskId, intentHash: intent, exceptRunId }); }
  catch { return { holder: 'unified_run', id: null }; }
}
// Physical owner workspaces held by the private owner journal. An active or
// uncertain owner holds regardless of which workflow or run started it. The
// only exemption is the owner bound to this exact running task, reservation
// and owner id, for that task's own idempotent launch check.
function ownedWorkspaceHolder(cwd, { privateContext = null } = {}) {
  const own = privateContext?.requiresOwner === true && ownedExecutionBackend?.isExecutionContext(privateContext)
    ? taskQueue.get(privateContext.taskId)?.execution?.owner?.ownerId || null : null;
  return physicalOwnerHolder(ownedExecutionBackend, cwd, { overlap: workspacesOverlap,
    exempt: own ? { taskId: privateContext.taskId, reservationId: privateContext.reservationId, ownerId: own } : null });
}
// One-shot check: holders only. Other plain dangerous work is not a holder.
function plainWriterHolder(cwd, { privateContext = null, continuityId = null } = {}) {
  const taskId = privateContext?.taskId || null;
  return continuity.writerHeld(cwd, { except: { continuityId } })
    || unifiedRunHolder(cwd, { taskId }) || workflowLockHolder(cwd, { taskId })
    || ownedWorkspaceHolder(cwd, { privateContext });
}
// Holder acquisition (unified run segment, workflow lease) also excludes live,
// queued and unsettled dangerous work, and every physical owner.
function exclusiveWriterHolder(cwd, { unifiedRunId = null, workflowRunId = null } = {}) {
  return continuity.writerHeld(cwd, { includeLiveDangerous: true })
    || unifiedRunHolder(cwd, { exceptRunId: unifiedRunId })
    || workflowLockHolder(cwd, { exceptRunId: workflowRunId })
    || ownedWorkspaceHolder(cwd);
}
workflowWriterBusy = (cwd, { runId }) => exclusiveWriterHolder(cwd, { workflowRunId: runId });

function unifiedRunFailure(code, message, status = 409) { return Object.assign(new Error(message || code), { code, status }); }
// Journal-only access for unified-run API writer segments: settlement proof and
// effects recovery. It never sends a provider request or reads a credential.
const apiEffectsJournal = createApiAgentDispatcher({ store: apiAgentStore, registry: activeRuns,
  fetchImpl: async () => { throw unifiedRunFailure('api_dispatch_unavailable', 'Effects recovery never contacts a provider.'); },
  readCredential: () => { throw unifiedRunFailure('api_dispatch_unavailable', 'Effects recovery never reads a credential.'); },
  createTools: () => { throw unifiedRunFailure('api_dispatch_unavailable', 'Effects recovery runs no provider tools.'); } });
const unifiedRuns = createUnifiedRuns({
  dataDir: DATA_DIR, queue: taskQueue,
  resolveCwd: (cwd) => captureAllowedCwdIdentity(cwd).resolved,
  validateWriteContract: (input) => validateWorkspaceWriteContract({ ...input, dangerous: input.dangerous === true }),
  validateNativeEntry: (entry, { dangerous, cwd }) => {
    const cfg = loadConfig();
    if (!cfg[entry.kind] || entry.kind.startsWith('_')) throw unifiedRunFailure('unknown_provider', 'Provider is not configured.', 400);
    const controls = validateProviderIntent({ kind: entry.kind, cwd, dangerous, model: entry.model, effort: entry.effort,
      requiresWorkspaceAccess: true }, cfg, captureAllowedCwdIdentity(cwd));
    if (!controls.execution.model) throw unifiedRunFailure('invalid_unified_run', 'The listed model is unavailable for this transport.', 400);
  },
  // Exactly the listed account; resolution never substitutes another login.
  bindSegment: (entry) => {
    const providerEntry = loadConfig()[entry.kind];
    if (!providerEntry) throw unifiedRunFailure('unknown_provider', 'Provider is not configured.', 400);
    const account = resolveDispatchAccount(entry.kind, providerEntry, { model: entry.model, requiredAccountId: entry.accountId, ignoreNativeReserve: true });
    if (account.exhausted || !account.account || account.account.id !== entry.accountId || !account.quotaSeat) {
      throw unifiedRunFailure('account_binding_required', `Account ${entry.accountId} is not available for ${entry.kind}; no other account is substituted.`);
    }
    return { accountId: account.account.id, quotaSeat: account.quotaSeat };
  },
  headroom: (entry, binding) => subscriptionUsage.headroom(binding.quotaSeat, { model: entry.model, bucket: loadConfig()[entry.kind]?.native_usage_bucket }),
  reservePercent: () => subscriptionUsage.getSettings().reservePercent ?? 0,
  validateApiEntry: (entry) => {
    const profile = fundingProfiles.snapshot().profiles.find((p) => p.id === entry.fundingProfileId);
    if (!profile) throw unifiedRunFailure('funding_profile_missing', 'The listed funding profile does not exist.', 400);
    try { resolveApiModel(profile.provider, entry.model, entry.effort); }
    catch (error) { throw unifiedRunFailure(error.code || 'api_model_unmapped', error.message, 400); }
  },
  // Only an entry that explicitly opts into authorized_prepaid consults the
  // owner's prepaid permit; every other API entry resolves the grant exactly
  // as before.
  apiDecision: (entry) => (entry.fundingRoute === 'authorized_prepaid' || entry.fundingRoute === 'authorized_promotional')
    ? resolveFundingRoute({ envelope: { route: entry.fundingRoute, profileId: entry.fundingProfileId,
      expectedProfileRevision: entry.expectedProfileRevision, fallback: 'none' }, snapshot: fundingProfiles.snapshot(),
    kind: entry.kind, entry: loadConfig()[entry.kind], expectedAccountId: entry.accountId, preference: creditPreferences.get(),
    qualificationAuthority: apiQualificationAuthority, credentialSourceFor: apiCredentialSourceFor, prepaidAuthority, promotionalAuthority, now: Date.now() })
    : resolveFundingRoute({ envelope: { route: 'included_api_credit', profileId: entry.fundingProfileId,
    expectedProfileRevision: entry.expectedProfileRevision, fallback: 'none' }, snapshot: fundingProfiles.snapshot(),
  kind: entry.kind, entry: loadConfig()[entry.kind], expectedAccountId: entry.accountId, preference: creditPreferences.get(),
  qualificationAuthority: apiQualificationAuthority, credentialSourceFor: apiCredentialSourceFor, now: Date.now() }),
  nativeFunding: (entry) => {
    const decision = resolveFundingRoute({ envelope: { route: 'subscription', profileId: entry.fundingProfileId,
      expectedProfileRevision: entry.expectedProfileRevision, fallback: 'none' }, snapshot: fundingProfiles.snapshot(),
    kind: entry.kind, entry: loadConfig()[entry.kind], expectedAccountId: entry.accountId, preference: creditPreferences.get(), now: Date.now() });
    if (decision.actual !== 'subscription') throw unifiedRunFailure(decision.blockedReason || 'funding_decision_changed');
  },
  // The queue intent is admitted exactly like a queued /api/tasks submission.
  prepareQueueInput: (input) => {
    const cfg = loadConfig();
    const snapshot = captureAllowedCwdIdentity(input.cwd);
    const controls = validateProviderIntent({ ...input, requiresWorkspaceAccess: true }, cfg, snapshot);
    if (controls.promptEvidence?.truncated) throw unifiedRunFailure('invalid_unified_run', 'The handoff exceeds the provider prompt limit.');
    return { ...input, cwd: snapshot.resolved, requiresWorkspaceAccess: true, execution: controls.execution,
      expectedCwdIdentityHash: snapshot.cwdIdentityHash, expectedCwdPolicyId: CWD_POLICY_IDENTITY,
      expectedPromptHash: controls.promptEvidence.effectiveHash };
  },
  externalHolder: (cwd, { runId }) => exclusiveWriterHolder(cwd, { unifiedRunId: runId }),
  // Fail closed: a queue record alone proves physical settlement only when no
  // persisted continuity run record for it remains unsettled.
  physicallySettled: (task) => {
    const held = continuity.writerHeld(task.body?.cwd || '', { includeLiveDangerous: true });
    return !held || held.holder === 'continuity';
  },
  snapshot: (cwd) => captureWriterWorkspaceSnapshot(cwd),
  summarize: (before, after) => summarizeWriterWorkspaceDiff(before, after),
  apiJournalSettled: ({ checkpointRunId, expect }) => apiEffectsJournal.apiEffectsSettled({ runId: checkpointRunId, expect }),
  // The workspace must still be the one the checkpoint was bound to.
  apiReconcileEffects: ({ checkpointRunId, expect, cwd, allowedWritePaths, assertHeld }) => {
    let bound = null;
    try { bound = apiAgentStore.load(checkpointRunId).manifest?.binding?.cwdIdentityHash ?? null; } catch {}
    const revalidateCwd = () => {
      let current = null;
      try { current = captureAllowedCwdIdentity(cwd); } catch {}
      if (bound !== null && current?.cwdIdentityHash !== bound) {
        throw Object.assign(new Error('Workspace identity changed.'), { code: 'cwd_identity_changed' });
      }
    };
    return apiEffectsJournal.reconcileApiEffects({ runId: checkpointRunId, expect, cwd, allowedWritePaths,
      deniedPaths: [DATA_DIR, CONFIG_FILE, TOKEN_FILE], assertHeld, revalidateCwd });
  },
  log: (message) => console.log(`[RelayBridge] unified run: ${message}`),
});
const { createProjectWorkspace } = require('./lib/project-workspace');
const projectWorkspace = createProjectWorkspace({ dataDir: DATA_DIR, queue: taskQueue, quota: subscriptionUsage,
  workflows: workflowController, receiptsDir: RECEIPTS_DIR,
  validateCwd: (cwd) => ({ ...captureAllowedCwdIdentity(cwd), cwdPolicyId: CWD_POLICY_IDENTITY }),
  resolveIntent: (body, snapshot) => {
    const cfg = loadConfig();
    // Resolve controls first so the configured provider/task-tier budget is
    // pinned into this durable intent. Project tasks must use the same budget
    // resolution as direct and queued one-shots; a local literal here would
    // both bypass configured complex-work ceilings and make retries diverge.
    const preliminary = validateProviderIntent({ ...body, requiresWorkspaceAccess: true }, cfg, snapshot);
    const budgetTaskTier = body.budgetTaskTier || (body.modelTier === 'heavy' ? 'complex'
      : body.modelTier === 'light' ? 'utility' : preliminary.execution.resolvedTaskTier);
    const providerBudget = resolveAttemptTiming({
      entry: cfg[body.kind],
      globals: { ...(cfg._supervisor || {}), adaptive: subscriptionUsage.getSettings().dynamicSupervision },
      timeoutMs: body.timeoutMs,
      taskTier: budgetTaskTier,
    }).providerBudget;
    const controls = validateProviderIntent({ ...body, providerBudget, requiresWorkspaceAccess: true }, cfg, snapshot);
    if (controls.execution.resolvedModelTier !== body.modelTier || controls.execution.appliedEffort !== body.effort
      || !controls.execution.model || controls.promptEvidence?.truncated) {
      throw new Error('Requested model controls are unavailable. Check the configured provider tiers in Advanced tools.');
    }
    const account = resolveDispatchAccount(body.kind, cfg[body.kind], { model: controls.execution.model, ignoreNativeReserve: true });
    if (account.exhausted || !account.quotaSeat) throw new Error('Provider account is unavailable. Check its connection in Advanced tools.');
    return { ...body, providerBudget, budgetTaskTier, requiresWorkspaceAccess: true, execution: controls.execution,
      expectedAccountId: account.account?.id || providerAccounts.DEFAULT_ACCOUNT_ID, expectedQuotaSeat: account.quotaSeat,
      expectedCwdIdentityHash: snapshot.cwdIdentityHash, expectedCwdPolicyId: CWD_POLICY_IDENTITY,
      expectedPromptHash: controls.promptEvidence.effectiveHash };
  },
  activeRuns: () => [...activeRuns.values()].map((run) => ({ runId: run.runId, kind: run.kind,
    route: { request_id: run.route.request_id, requested_model: run.route.requested_model, applied_effort: run.route.applied_effort },
    ...run.supervisor.snapshot(Date.now()),
    nativeUsage: subscriptionUsage.headroom(run.route.quota_seat || quotaSeatForProvider(run.kind), { model: run.route.requested_model }) })),
  log: (message) => console.log(`[RelayBridge] project workspace: ${message}`),
});
app.get('/api/project-workspace/state', (req, res) => {
  try { res.setHeader('Cache-Control', 'no-store'); res.json(projectWorkspace.view(req.query)); }
  catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});
app.get('/api/project-workspace/tasks/:id', (req, res) => {
  try { res.setHeader('Cache-Control', 'no-store'); res.json(projectWorkspace.getTask(req.params.id)); }
  catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});
for (const [route, operation] of Object.entries({ projects: 'createProject', threads: 'createThread', messages: 'sendMessage', tasks: 'createTask', resume: 'resume', 'resume-task': 'resumeTask' })) {
  app.post(`/api/project-workspace/${route}`, (req, res) => {
    try {
      const result = projectWorkspace[operation](req.body || {});
      res.status(result.idempotent ? 200 : 202).json(result);
      setImmediate(() => { if (!admissionClosed) projectWorkspace.tick(); });
    } catch (error) { res.status(error.status || 400).json({ error: error.name === 'ZodError' ? 'Check the request fields and their length limits.' : error.message }); }
  });
}
// Attaching an existing call only records references and caller-supplied text;
// unlike the routes above it never schedules a coordinator tick or dispatch.
app.post('/api/project-workspace/attach-call', (req, res) => {
  try {
    const result = projectWorkspace.attachCall(req.body || {});
    res.status(result.idempotent ? 200 : 201).json(result);
  } catch (error) { res.status(error.status || 400).json({ error: error.name === 'ZodError' ? 'Check the request fields and their length limits.' : error.message }); }
});
app.get('/api/project-workspace/attached-calls/:id', (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(projectWorkspace.getAttachedCall({ projectId: String(req.query.projectId || ''), attachmentId: req.params.id }));
  } catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});
const progressAssessor = createProgressAssessor({ dataDir: DATA_DIR, queue: taskQueue, controls: continuityControls,
  getSettings: () => subscriptionUsage.getSettings(),
  hasCapacity: () => taskQueue.stats().active < taskQueue.stats().maxConcurrent && activeOneShotCount < MAX_ACTIVE_ONESHOTS,
  getContext: (run) => run.continuityId ? continuity.get(run.continuityId) : null,
  selectCandidate: (run, context) => (context?.allowedProviders || [run.kind])
    .map((kind) => continuityCandidate({ kind, cwd: run.cwd, modelTier: 'light', effort: 'low', workflowId: context?.workflowId }))
    .filter(Boolean).map((c) => ({ ...c, usage: subscriptionUsage.headroom(c.quotaSeat, c) }))
    .filter((c) => c.usage.freshness === 'fresh' && !c.usage.protected)
    .sort((a, b) => b.usage.percentRemaining - a.usage.percentRemaining)[0] || null });
let continuityTickBusy = false;
function observeRunContinuity(run) {
  const at = Date.now();
  if ((run.nativeLaunchIdentity?.required || isNativeClaudeEntry(loadConfig()[run.kind]))
    && (!run.nativeLaunchIdentity?.required || !sameClaudeLaunchIdentity(run.nativeLaunchIdentity))) {
    run.handoffPath = continuity.saveRun(run); run.stop?.('account_identity_changed'); return;
  }
  const usage = subscriptionUsage.verdict(run.route.quota_seat || quotaSeatForProvider(run.kind),
    { model: run.route.requested_model });
  if (run.quotaFingerprint && subscriptionUsage.fingerprint(run.route.quota_seat) !== run.quotaFingerprint) {
    run.handoffPath = continuity.saveRun(run); run.stop?.('account_identity_changed'); return;
  }
  run.reserve = usage;
  if (!run.lastCheckpointAt || at - run.lastCheckpointAt >= 10000) {
    run.handoffPath = continuity.saveRun(run); run.lastCheckpointAt = at;
  }
  // A unified-run reserve segment is supervised only by its private reserve
  // authority: once it cannot be re-proven the run stops, with no grace.
  if (run.reserveCheck) {
    if (!run.settled && !run.reserveCheck(usage)) { run.handoffPath = continuity.saveRun(run); run.stop?.('quota_reserve'); }
    progressAssessor.observe(run);
    return;
  }
  if (!usage.admit && !run.settled) {
    if (!run.reserveRequestedAt) {
      run.handoffPath = continuity.saveRun(run); run.reserveRequestedAt = at;
      run.finalize?.({ reason: 'quota_reserve', reserve: { percentRemaining: usage.percentRemaining } });
    }
    // The already-durable document is sufficient when a native transport cannot
    // accept a finalization message or no model budget remains.
    if (usage.floorReached || usage.freshness !== 'fresh' || !run.finalizeSupported || at - run.reserveRequestedAt >= 90000) run.stop?.('quota_reserve');
  }
  progressAssessor.observe(run);
}
async function tickContinuity() {
  if (continuityTickBusy || admissionClosed) return;
  continuityTickBusy = true;
  try {
    progressAssessor.tick();
    for (const run of continuityControls.values()) observeRunContinuity(run);
    continuity.tick();
    unifiedRuns.tick();
  } catch { /* preserve durable state; failure cannot authorize a replacement */ }
  finally {
    try { projectWorkspace.tick(); } catch { /* a workspace fault cannot stop continuity supervision */ }
    continuityTickBusy = false;
  }
}
setInterval(tickContinuity, 5000).unref();

function isNativeClaudeEntry(entry) {
  return entry?.npm_package === '@anthropic-ai/claude-code' || entry?.credential_env === 'CLAUDE_CONFIG_DIR';
}
function claudeGeneration(cfg, registry) {
  return crypto.createHash('sha256').update(JSON.stringify({ entries: Object.fromEntries(Object.entries(cfg)
    .filter(([, entry]) => isNativeClaudeEntry(entry))), registry })).digest('hex');
}
function claudeEntryGeneration(entry) {
  return crypto.createHash('sha256').update(JSON.stringify(entry)).digest('hex');
}
function captureClaudeLaunchIdentity(kind, accountId, actualEnv = null, dispatchSnapshot = null) {
  const unavailable = { required: true, identity: null };
  try {
    const cfg = loadConfig(), entry = cfg[kind];
    if (!(dispatchSnapshot ? dispatchSnapshot.required : isNativeClaudeEntry(entry))) return { required: false, identity: null };
    if (!isNativeClaudeEntry(entry) || (dispatchSnapshot
      && claudeEntryGeneration(entry) !== dispatchSnapshot.entryGeneration)) return unavailable;
    const registry = providerAccounts.loadRegistry(DATA_DIR, { strict: true });
    const account = providerAccounts.accountsFor(kind, entry, registry).find((a) => a.id === accountId);
    // Only the proven default layout is readable. No linked-account mkdir/probe.
    if (entry.enabled === false || !account?.enabled || !account.implicit
      || (dispatchSnapshot && account.quotaSeat !== dispatchSnapshot.quotaSeat)
      || !providerAccounts.accountIsProvisioned({ entry, account, dataDir: DATA_DIR, kind })
      || !providerAccounts.accountAuthAvailable({ entry, account, dataDir: DATA_DIR, kind })) return unavailable;
    const expectedEnv = buildEnv(normalizeEnvOverrides(entry.oneshot_env), entry.strip_env || []);
    const env = actualEnv || expectedEnv;
    for (const key of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR']) if (env[key] !== expectedEnv[key]) return unavailable;
    const generation = claudeGeneration(cfg, registry);
    const sample = readClaudeNativeUsage({ env, quotaSeat: account.quotaSeat });
    if (!sample.identity || generation !== claudeGeneration(loadConfig(), providerAccounts.loadRegistry(DATA_DIR, { strict: true }))) return unavailable;
    return { required: true, identity: Object.freeze({ kind, accountId, quotaSeat: account.quotaSeat,
      generation, ...sample.identity }), observation: sample.observation, cacheFetchedAt: sample.cacheFetchedAt };
  } catch { return unavailable; }
}
function sameClaudeLaunchIdentity(captured, actualEnv = null) {
  if (!captured?.required) return true;
  if (!captured.identity) return false;
  const current = captureClaudeLaunchIdentity(captured.identity.kind, captured.identity.accountId, actualEnv);
  return current.required && !!current.identity && JSON.stringify(current.identity) === JSON.stringify(captured.identity);
}
function observeClaudeNativeSnapshot(captured) {
  if (!captured.identity || !sameClaudeLaunchIdentity(captured)) return false;
  // Existing unbound active executions cannot inherit the newly learned login.
  for (const run of continuityControls.values()) if (run.route.quota_seat === captured.identity.quotaSeat
    && isNativeClaudeEntry(loadConfig()[run.kind]) && !run.nativeLaunchIdentity?.identity) {
    run.handoffPath = continuity.saveRun(run); run.stop?.('account_identity_changed');
  }
  if (!subscriptionUsage.bindIdentity(captured.identity.quotaSeat, captured.identity.accountFingerprint)) return false;
  return !!captured.observation && subscriptionUsage.observeNativeCache(captured.observation);
}
// reserveCheck, when present, is the private unified-run reserve authority and
// replaces the ordinary reserve verdict; it is never combined with stale admits.
function validateClaudeLaunchAdmission(captured, actualEnv = null, reserveCheck = null) {
  if (!captured?.required) return true;
  if (!sameClaudeLaunchIdentity(captured, actualEnv)) return false;
  const usage = subscriptionUsage.verdict(captured.identity.quotaSeat, { accountFingerprint: captured.identity.accountFingerprint });
  return usage.freshness === 'fresh' && (reserveCheck ? reserveCheck(usage) === true : usage.admit);
}
const claudeUsageProbes = new Map(), claudeUsageProbeFailures = new Map();
const CLAUDE_USAGE_PROBE_FAILURE_COOLDOWN_MS = 60000;
const claudeUsageProbeKey = identity => JSON.stringify([identity.quotaSeat, identity.profileHash,
  identity.accountFingerprint]);
// One stderr line per probe failure, reason code only: no config values, tokens, prompts or
// filesystem contents. quotaSeat/accountFingerprint are already-opaque identifiers used
// throughout the bridge's own logs and receipts.
function logClaudeNativeProbeFailure(identity, reason) {
  try { console.error(`[claude-native-probe] reason=${reason} quotaSeat=${identity?.quotaSeat || 'unknown'}`); } catch {}
}
async function probeClaudeNativeAdmission(captured, dispatchSnapshot = null) {
  const fail = (reason) => ({ ok: false, reason, identity: null });
  if (!captured?.identity) return fail('probe_identity_missing');
  if (!pty) return fail('probe_pty_unavailable');
  const key = claudeUsageProbeKey(captured.identity);
  if (Date.now() - (claudeUsageProbeFailures.get(key) || 0) < CLAUDE_USAGE_PROBE_FAILURE_COOLDOWN_MS) return fail('probe_cooldown');
  let task = claudeUsageProbes.get(key);
  if (!task) {
    task = (async () => {
      try {
        const cfg = loadConfig(), entry = cfg[captured.identity.kind], settings = entry?.native_usage_probe;
        if (!settings || settings.enabled !== true || !Array.isArray(settings.command)
          || typeof settings.command[0] !== 'string' || !settings.command[0]) return fail('probe_config_missing');
        const probeStat = fs.lstatSync(CLAUDE_USAGE_PROBE_DIR);
        if (!probeStat.isDirectory() || probeStat.isSymbolicLink()
          || path.resolve(fs.realpathSync(CLAUDE_USAGE_PROBE_DIR)) !== path.resolve(CLAUDE_USAGE_PROBE_DIR)) return fail('probe_dir_invalid');
        const env = buildEnv(normalizeEnvOverrides(entry.oneshot_env), entry.strip_env || []);
        const trusted = readClaudeNativeUsage({ env, quotaSeat: captured.identity.quotaSeat,
          projectCwd: CLAUDE_USAGE_PROBE_DIR });
        if (!trusted.identity || trusted.identity.accountFingerprint !== captured.identity.accountFingerprint
          || trusted.identity.profileHash !== captured.identity.profileHash || !trusted.projectTrustAccepted) return fail('identity_mismatch_pre');
        const command = resolveExecutable(settings.command[0], env), args = settings.command.slice(1).map(String);
        const timeoutMs = Number.isSafeInteger(settings.timeout_ms)
          ? Math.min(30000, Math.max(1000, settings.timeout_ms)) : 15000;
        const readSample = () => readClaudeNativeUsage({ env, quotaSeat: captured.identity.quotaSeat,
          projectCwd: CLAUDE_USAGE_PROBE_DIR });
        const result = await refreshClaudeUsageViaPty({ ptyImpl: pty, command, args, env, cwd: CLAUDE_USAGE_PROBE_DIR,
          readSample, expectedIdentity: captured.identity, baselineFetchedAt: captured.cacheFetchedAt, timeoutMs });
        if (!result.refreshed) return fail(`probe_not_refreshed:${result.reason || 'unknown'}`);
        return { ok: true, reason: null };
      } catch {
        return fail('probe_threw');
      }
    })().finally(() => claudeUsageProbes.delete(key));
    claudeUsageProbes.set(key, task);
  }
  const taskResult = await task;
  if (!taskResult.ok) {
    claudeUsageProbeFailures.set(key, Date.now());
    logClaudeNativeProbeFailure(captured.identity, taskResult.reason);
    return taskResult;
  }
  const current = captureClaudeLaunchIdentity(captured.identity.kind, captured.identity.accountId, null, dispatchSnapshot);
  // Compare only account + profile identity here, not `generation`: `generation` hashes the
  // whole native-Claude config plus registry, so an unrelated config edit racing the probe
  // (e.g. another provider's entry changing) must not turn a successful, correctly-attributed
  // usage refresh into a false quota_unknown. `generation` still gates admission through
  // sameClaudeLaunchIdentity()/validateClaudeLaunchAdmission() immediately after this returns,
  // so a config change that actually matters to this account is still caught there.
  const sameAccountProfile = !!current.identity
    && current.identity.accountFingerprint === captured.identity.accountFingerprint
    && current.identity.profileHash === captured.identity.profileHash
    && current.identity.quotaSeat === captured.identity.quotaSeat;
  if (!sameAccountProfile) {
    claudeUsageProbeFailures.set(key, Date.now());
    logClaudeNativeProbeFailure(captured.identity, 'identity_mismatch_post');
    return fail('identity_mismatch_post');
  }
  if (!current.observation || current.observation.observedAt <= (captured.cacheFetchedAt || 0)) {
    claudeUsageProbeFailures.set(key, Date.now());
    logClaudeNativeProbeFailure(captured.identity, 'observation_not_newer');
    return fail('observation_not_newer');
  }
  return { ok: true, reason: null, identity: current };
}
function refreshClaudeNativeUsage() {
  const cfg = loadConfig(), registry = providerAccounts.loadRegistry(DATA_DIR, { strict: true });
  const snapshots = [];
  for (const [kind, entry] of Object.entries(cfg)) {
    if (!isNativeClaudeEntry(entry) || entry.enabled === false) continue;
    for (const account of providerAccounts.accountsFor(kind, entry, registry).slice(0, 8)) {
      const sample = captureClaudeLaunchIdentity(kind, account.id);
      if (sample.identity) snapshots.push(sample);
    }
  }
  const identities = new Map(), conflicting = new Set(), seen = new Set();
  for (const { identity } of snapshots) {
    const key = JSON.stringify([identity.profileHash, identity.accountFingerprint]);
    if (identities.has(identity.quotaSeat) && identities.get(identity.quotaSeat) !== key) conflicting.add(identity.quotaSeat);
    identities.set(identity.quotaSeat, key);
  }
  let refreshed = 0;
  for (const sample of snapshots) {
    const i = sample.identity, key = JSON.stringify([i.quotaSeat, i.profileHash, i.accountFingerprint]);
    if (conflicting.has(i.quotaSeat) || seen.has(key)) continue;
    seen.add(key); if (observeClaudeNativeSnapshot(sample)) refreshed++;
  }
  return refreshed;
}
let nativeUsageProbe = null, lastNativeUsageProbeAt = 0;
async function refreshNativeUsage() {
  if (nativeUsageProbe) return nativeUsageProbe;
  if (Date.now() - lastNativeUsageProbeAt < 60000) return { refreshed: false, reason: 'probe_interval' };
  lastNativeUsageProbeAt = Date.now();
  nativeUsageProbe = (async () => {
    const cfg = loadConfig(), entry = cfg.codex;
    let refreshed = refreshClaudeNativeUsage();
    if (entry?.npm_package !== '@openai/codex') return { refreshed: refreshed > 0, accounts: refreshed };
    const generation = crypto.createHash('sha256').update(JSON.stringify({ entry,
      registry: providerAccounts.loadRegistry(DATA_DIR, { strict: true }) })).digest('hex');
    const registry = providerAccounts.loadRegistry(DATA_DIR, { strict: true });
    for (const account of providerAccounts.accountsFor('codex', entry, registry).slice(0, 8)) {
      if (!account.enabled || !providerAccounts.accountIsProvisioned({ entry, account, dataDir: DATA_DIR, kind: 'codex' })) continue;
      try {
        const env = { ...buildEnv({}, entry.strip_env || []), ...providerAccounts.envForAccount({ entry, account, dataDir: DATA_DIR, kind: 'codex' }) };
        const nativeCommand = entry.native_usage_command || [entry.oneshot_safe[0]];
        const payload = await readCodexRateLimits({ command: resolveExecutable(nativeCommand[0], env), args: nativeCommand.slice(1), env, cwd: ROOT,
          spawnImpl: (command, args, options) => {
            const launch = resolveWindowsLaunch({ file: command, args, env: options.env });
            if (launch.mode === 'unsupported') throw new Error('unsupported native usage launch');
            return spawn(launch.file, launch.args, { ...options, env: { ...options.env, ...launch.envPatch } });
          } });
        const current = crypto.createHash('sha256').update(JSON.stringify({ entry: loadConfig().codex,
          registry: providerAccounts.loadRegistry(DATA_DIR, { strict: true }) })).digest('hex');
        if (current !== generation) continue;
        const value = parseCodexRateLimits(payload, { quotaSeat: account.quotaSeat, observedAt: Date.now() });
        if (value && subscriptionUsage.observe(value)) refreshed++;
      } catch { /* unavailable stays unknown; no fallback to token estimates */ }
    }
    return { refreshed: refreshed > 0, accounts: refreshed };
  })().finally(() => { nativeUsageProbe = null; });
  return nativeUsageProbe;
}
setInterval(() => { if (!admissionClosed) refreshNativeUsage().catch(() => {}); }, 60000).unref();
setImmediate(() => refreshNativeUsage().catch(() => {}));

// References only: CRUD never loads keys, probes APIs, or changes billing.
app.get('/api/funding-profiles', (_req, res) => res.json(fundingProfiles.snapshot()));
function fundingMutation(res, action) {
  try { res.json(action()); }
  catch (error) { res.status(error.code === 'funding_store_revision_conflict' ? 409 : 400).json({ error: error.message, errorCode: error.code, model_invocation: false }); }
}
app.post('/api/funding-profiles', (req, res) => fundingMutation(res, () => fundingProfiles.set(req.body)));
app.put('/api/funding-profiles/:id', (req, res) => fundingMutation(res, () => {
  if (req.body?.profile?.id !== req.params.id) throw Object.assign(new Error('invalid_funding_profile'), { code: 'invalid_funding_profile' });
  return fundingProfiles.set(req.body);
}));
app.delete('/api/funding-profiles/:id', (req, res) => fundingMutation(res, () => fundingProfiles.remove({ ...req.body, profileId: req.params.id })));
app.put('/api/settings/funding-selection', (req, res) => fundingMutation(res, () => fundingProfiles.select(req.body)));
app.post('/api/funding-route/preview', (req, res) => {
  try {
    const body = req.body || {};
    if (Object.keys(body).some(k => !['kind', 'funding', 'expectedAccountId'].includes(k))) throw Object.assign(new Error('invalid_funding_envelope'), { code: 'invalid_funding_envelope' });
    const decision = resolveFundingRoute({ envelope: body.funding, snapshot: fundingProfiles.snapshot(), kind: body.kind,
      entry: loadConfig()[body.kind], expectedAccountId: body.expectedAccountId, preference: creditPreferences.get(),
      qualificationAuthority: apiQualificationAuthority, credentialSourceFor: apiCredentialSourceFor, prepaidAuthority, promotionalAuthority, now: Date.now() });
    res.json({ decision, model_invocation: false, physical_attempt_count: 0, subscriptionAdmissionChecked: false });
  } catch (error) { rejectFundingPreview(res, error); }
});

// Read-only permit summary: no HMAC, credential or fingerprint.
// A v2 permit also reports local ledger spend (no receipts, no authorization hash).
function withLedgerSpend(summary) {
  if (!summary?.ledger || !summary.authorizationId) return summary;
  try {
    const spend = creditLedger.summary({ authorizationId: summary.authorizationId });
    if (!spend) return { ...summary, ledgerSpend: { spentCents: 0, heldCents: 0, exhausted: false, turns: 0 } };
    const { spentCents, heldCents, exhausted, turns } = spend;
    return { ...summary, ledgerSpend: { spentCents, heldCents, exhausted, turns: turns.length } };
  } catch { return { ...summary, ledgerSpend: { state: 'unreadable' } }; }
}
function prepaidAuthorizationStatus(profiles) {
  try {
    return withLedgerSpend(summarizePrepaidAuthorization(prepaidAuthority.status({ profiles: profiles.profiles, credentialSourceFor: apiCredentialSourceFor, now: Date.now() })));
  } catch { return summarizePrepaidAuthorization(null); }
}
function promotionalAuthorizationStatus(profiles) {
  try {
    return withLedgerSpend(summarizePromotionalAuthorization(promotionalAuthority.status({ profiles: profiles.profiles, credentialSourceFor: apiCredentialSourceFor, now: Date.now() })));
  } catch { return summarizePromotionalAuthorization(null); }
}
function creditStatus(preference) {
  const profiles = fundingProfiles.snapshot();
  return allocatedCreditStatus(process.env, preference, profiles, prepaidAuthorizationStatus(profiles), promotionalAuthorizationStatus(profiles), OWNER_ATTESTED_PROVIDERS);
}
app.get('/api/allocated-credit', (_req, res) => res.json(creditStatus(creditPreferences.get())));
app.put('/api/settings/allocated-credit', (req, res) => {
  try { res.json(creditStatus(creditPreferences.set(req.body))); }
  catch (error) { res.status(error.code === 'invalid_credit_preference' ? 400 : 500).json({ error: error.message, errorCode: error.code }); }
});
app.get('/api/settings/continuity', (_req, res) => res.json({ settings: subscriptionUsage.getSettings() }));
app.put('/api/settings/continuity', (req, res) => {
  try {
    const settings = subscriptionUsage.setSettings(req.body);
    progressAssessor.syncSettings();
    res.json({ settings });
  }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.get('/api/usage/native', (_req, res) => res.json({ observations: subscriptionUsage.list(),
  probePending: !!nativeUsageProbe, lastProbeAt: lastNativeUsageProbeAt || null }));
app.post('/api/usage/native/refresh', trackedHandler(async (_req, res) => {
  try { res.json(await refreshNativeUsage()); } catch { res.status(503).json({ error: 'native usage probe unavailable' }); }
}));
app.post('/api/usage/native', (req, res) => {
  try {
    const input = req.body;
    if (!input || Object.keys(input).some((k) => !['kind', 'accountId', 'rate_limits'].includes(k)) || input.kind !== 'claude') throw new Error('only Claude statusline quota fields are accepted');
    const entry = loadConfig().claude;
    const registry = providerAccounts.loadRegistry(DATA_DIR, { strict: true });
    const account = providerAccounts.accountsFor('claude', entry, registry).find((a) => a.id === (input.accountId || providerAccounts.DEFAULT_ACCOUNT_ID));
    if (!account) throw new Error('configured Claude account required');
    const observation = parseClaudeStatuslineUsage(input, { quotaSeat: account.quotaSeat });
    if (!observation) throw new Error('no valid subscription quota windows in statusline payload');
    res.json({ observed: subscriptionUsage.observe(observation), usage: subscriptionUsage.headroom(account.quotaSeat) });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.get('/api/continuity', (_req, res) => res.json({ coordinators: continuity.list() }));
app.post('/api/continuity', (req, res) => {
  try {
    const input = { ...req.body, cwd: resolveAllowedCwd(req.body?.cwd) };
    if (input.workflowId) {
      const workflow = workflowPipeline.get(input.workflowId);
      if (!workflow || workflow.cwd !== input.cwd || input.allowedProviders?.some((kind) =>
        workflow.phasePolicy?.implementation?.provider && kind !== workflow.phasePolicy.implementation.provider
        || workflow.providerPreferences?.implementation?.length && !workflow.providerPreferences.implementation.includes(kind))) throw new Error('coordinator must preserve workflow provider restrictions');
    }
    res.status(201).json(continuity.register(input));
  } catch (error) { res.status(409).json({ error: error.message }); }
});
app.get('/api/continuity/:id', (req, res) => {
  try { const value = continuity.get(req.params.id); res.status(value ? 200 : 404).json(value || { error: 'continuity id not found' }); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.get('/api/continuity/:id/handoff', (req, res) => {
  try { res.type('text/markdown').send(continuity.handoff(req.params.id)); } catch (error) { res.status(404).json({ error: error.message }); }
});
app.post('/api/continuity/:id/checkpoint', (req, res) => {
  try { res.json(continuity.checkpoint(req.params.id, req.body)); } catch (error) { res.status(409).json({ error: error.message }); }
});
app.post('/api/continuity/:id/yield', (req, res) => {
  try {
    // Save the complete checkpoint before an unfinished external writer releases.
    continuity.validateYield(req.params.id, req.body);
    const value = continuity.checkpoint(req.params.id, req.body);
    if (value.workflowId) {
      const workflow = workflowPipeline.get(value.workflowId);
      if (workflow?.writerLease) workflowPipeline.checkpointAndRelease(value.workflowId, {
        actor: workflow.writerLease.actor, leaseToken: req.body.writerLeaseToken,
        markdown: continuity.handoff(value.id) });
    }
    res.json(continuity.yieldOwner(req.params.id, req.body));
  } catch (error) { res.status(409).json({ error: error.message }); }
});
app.post('/api/continuity/:id/resume', (req, res) => {
  try { res.json(continuity.resume(req.params.id, req.body)); } catch (error) { res.status(409).json({ error: error.message }); }
});
app.post('/api/continuity/:id/cancel', (req, res) => {
  try { res.json(continuity.cancel(req.params.id)); } catch (error) { res.status(409).json({ error: error.message }); }
});

// ---- Unified runs (lib/unified-run.js) -----------------------------------
// One objective across listed native (and read-only API) segments. Every
// response states that the file scope is advisory and not enforced.
function sendUnifiedRunError(res, error) {
  const code = error.code || 'invalid_unified_run';
  const status = error.status || (code === 'filesystem_contract_unsupported' ? 409
    : ['invalid_write_contract', 'validation', 'invalid_funding_envelope', 'funding_envelope_unsupported', 'funding_alias_unsupported',
      'api_model_unmapped', 'api_effort_unsupported', 'unknown_provider', 'invalid_control', 'invalid_model', 'handoff_banned_content'].includes(code) ? 400 : 409);
  return res.status(status).json({ ok: false, error: error.validation?.reason || error.message, errorCode: code,
    ...(error.holder ? { holder: error.holder } : {}), ...(error.runId ? { runId: error.runId } : {}),
    ...(error.publication ? { publication: error.publication } : {}), writeBoundary: 'advisory_unenforced', model_invocation: false });
}
app.post('/api/unified-runs', (req, res) => {
  if (admissionClosed) return res.status(503).json({ ok: false, error: 'bridge shutting down', errorCode: 'bridge_shutting_down' });
  try { res.status(202).json(unifiedRuns.create(req.body || {})); }
  catch (error) { sendUnifiedRunError(res, error); }
});
app.get('/api/unified-runs/:id', (req, res) => {
  try { res.setHeader('Cache-Control', 'no-store'); res.json(unifiedRuns.status(req.params.id)); }
  catch (error) { sendUnifiedRunError(res, error); }
});
for (const action of ['resume', 'link', 'cancel']) {
  app.post(`/api/unified-runs/:id/${action}`, (req, res) => {
    if (admissionClosed) return res.status(503).json({ ok: false, error: 'bridge shutting down', errorCode: 'bridge_shutting_down' });
    try { res.json(unifiedRuns[action](req.params.id, req.body || {})); }
    catch (error) { sendUnifiedRunError(res, error); }
  });
}

// Which account should this dispatch run on, and what env makes the CLI use it?
//
// Returns the implicit single-account shape for every seat the operator has not
// added a second plan to, so this is a no-op for an ordinary install: no env is
// injected and the quotaSeat is exactly the one configured in cli-config.json.
function resolveDispatchAccount(kind, entry, { unavailableAccountIds = new Set(), model = entry.model, requiredAccountId = null, ignoreNativeReserve = false } = {}) {
  try {
    // Dispatch is an authority boundary: a malformed or unreadable registry
    // must not be treated as "no accounts configured", which would silently
    // fall back to the operator's default credentials.
    const registry = providerAccounts.loadRegistry(DATA_DIR, { strict: true });
    const accounts = providerAccounts.accountsFor(kind, entry, registry);
    const hasExplicitAccounts = accounts.some((account) => !account.implicit);
    const providerManaged = Object.prototype.hasOwnProperty.call(registry.providers, kind);
    const enabledLinkedAccounts = accounts.some((candidate) => !candidate.implicit && candidate.enabled);
    const relocationMissing = providerManaged
      && !providerAccounts.credentialEnvFor(entry)
      && enabledLinkedAccounts;
    if (relocationMissing) {
      return {
        account: null, env: {}, quotaSeat: null, exhausted: true,
        hasExplicitAccounts, providerManaged, resolutionError: false,
        reason: 'credential_relocation_unavailable', retryAt: null,
      };
    }
    const isolationUnsupported = providerManaged && enabledLinkedAccounts
      && !providerAccounts.supportsLinkedAccounts(entry);
    if (isolationUnsupported) {
      return {
        account: null, env: {}, quotaSeat: null, exhausted: true,
        hasExplicitAccounts, providerManaged, resolutionError: false,
        reason: 'linked_account_isolation_unsupported', retryAt: null,
      };
    }
    const cooling = new Set(coolingQuotaStates()
      .filter((state) => state.scope !== 'model')
      .map((state) => state.quotaSeat).filter(Boolean));
    let gauges = {};
    try {
      // Keyed by seat; re-key by quotaSeat so a per-account gauge can be found.
      for (const [gaugeSeat, gauge] of Object.entries(usageLedger.gaugeAll(seatCostClasses()) || {})) {
        if (gaugeSeat !== kind && !gaugeSeat.startsWith(`${kind}#`)) continue;
        if (gauge && gauge.quotaSeat) gauges[gauge.quotaSeat] = gauge;
      }
    } catch { gauges = {}; }
    const account = providerAccounts.selectAccount({
      kind, entry, registry, dataDir: DATA_DIR, gauges, coolingQuotaSeats: cooling,
      unavailableAccountIds: new Set([...unavailableAccountIds, ...accounts.filter((a) =>
        (requiredAccountId && a.id !== requiredAccountId || !ignoreNativeReserve && !subscriptionUsage.verdict(a.quotaSeat, { model, bucket: entry.native_usage_bucket }).admit)).map((a) => a.id)]),
      allowCoolingFallback: true,
    });
    if (!account) {
      const usable = accounts.filter((candidate) => candidate.enabled
        && !unavailableAccountIds.has(candidate.id)
        && providerAccounts.accountIsProvisioned({ entry, account: candidate, dataDir: DATA_DIR, kind })
        && providerAccounts.accountAuthAvailable({ entry, account: candidate, dataDir: DATA_DIR, kind }));
      const vendorBlocks = usable.map((candidate) => ({
        account: candidate,
        block: activeVendorQuotaExhaustion(gauges[candidate.quotaSeat]),
      })).filter((item) => item.block);
      const vendorExhausted = usable.length > 0 && vendorBlocks.length === usable.length;
      return {
        account: null, env: {}, quotaSeat: null, exhausted: true,
        hasExplicitAccounts, providerManaged, resolutionError: false,
        reason: usable.length && usable.every((a) => !subscriptionUsage.verdict(a.quotaSeat, { model, bucket: entry.native_usage_bucket }).admit)
          ? 'quota_reserve' : vendorExhausted ? 'vendor_exhausted' : 'auth_unavailable',
        retryAt: vendorExhausted
          ? vendorBlocks.map((item) => item.block.reset?.expiresAt).filter(Boolean).sort()[0] || null
          : null,
      };
    }
    return {
      account,
      env: providerAccounts.envForAccount({ entry, account, dataDir: DATA_DIR, kind }),
      quotaSeat: account.quotaSeat,
      exhausted: false,
      hasExplicitAccounts,
      providerManaged,
      resolutionError: false,
      reason: null,
      retryAt: null,
    };
  } catch (err) {
    // Never run on a different login than the receipt will attribute.
    console.log('[RelayBridge] account resolution failed: ' + err.message);
    return {
      account: null, env: {}, quotaSeat: null, exhausted: true,
      hasExplicitAccounts: false, providerManaged: false, resolutionError: true,
      reason: 'registry_invalid', retryAt: null,
    };
  }
}

function seatCostClasses() {
  const cfg = loadConfig();
  const groups = currentQuotaSeatGroups();
  const out = {};
  for (const [seat, entry] of Object.entries(cfg)) {
    if (seat.startsWith('_')) continue;
    const base = {
      costClass: costClassFor(entry, seat),
      model: entry.model || null,
      quotaSeat: quotaSeatForProvider(seat),
      aliases: groups[quotaSeatForProvider(seat)]?.providers || [seat],
    };
    out[seat] = base;
    // One gauge per linked account. gauge() already filters ledger rows by
    // quotaSeat and looks its budget up by quotaSeat first, so emitting an
    // extra seat config per account is all that separate allowances need —
    // without this, three plans drain one bar and the operator cannot see
    // which of them is nearly empty. Keyed 'seat#account' so it never collides
    // with the seat's own entry, which stays exactly as it was.
    try {
      for (const account of providerAccounts.accountsFor(seat, entry, accountRegistry())) {
        if (account.implicit) continue;
        out[`${seat}#${account.id}`] = {
          ...base,
          quotaSeat: account.quotaSeat,
          aliases: groups[account.quotaSeat]?.providers || [seat],
        };
      }
    } catch { /* a malformed registry must not break fleet accounting */ }
  }
  return out;
}

// Cached per call-site rather than per seat: seatCostClasses() runs on the
// routing path and re-reading the registry once per provider would put 14 file
// reads on it.
let _accountRegistryCache = { at: 0, value: { providers: {} } };
function accountRegistry() {
  const now = Date.now();
  if (now - _accountRegistryCache.at < 2000) return _accountRegistryCache.value;
  _accountRegistryCache = { at: now, value: providerAccounts.loadRegistry(DATA_DIR) };
  return _accountRegistryCache.value;
}

function invalidateAccountRegistry({ healthOnly = false } = {}) {
  authGeneration += 1;
  if (!healthOnly) answerHealthEpoch += 1;
  _accountRegistryCache = { at: 0, value: { providers: {} } };
}

function currentQuotaSeatGroups() {
  const groups = Object.fromEntries(Object.entries(quotaSeatRegistry.groups).map(([quotaSeat, group]) => [
    quotaSeat,
    { ...group, providers: [...group.providers] },
  ]));
  const cfg = loadConfig();
  const registry = accountRegistry();
  for (const [kind, entry] of Object.entries(cfg)) {
    if (kind.startsWith('_') || !entry || typeof entry !== 'object') continue;
    for (const account of providerAccounts.accountsFor(kind, entry, registry)) {
      if (account.implicit) continue;
      const group = groups[account.quotaSeat] || (groups[account.quotaSeat] = {
        quotaSeat: account.quotaSeat,
        providers: [],
        transport: entry.transport || null,
        explicitlyGrouped: true,
        account: { id: account.id, providers: [] },
      });
      if (!group.providers.includes(kind)) group.providers.push(kind);
      group.providers.sort();
      if (group.transport !== (entry.transport || null)) group.transport = null;
      if (!group.account || group.account.id !== account.id) {
        throw new Error(`linked account quota-seat collision at ${account.quotaSeat}`);
      }
      group.account.providers = [...group.providers];
    }
  }
  return groups;
}

function providerGaugeMap(kind, gauges) {
  const byQuotaSeat = {};
  for (const [gaugeSeat, gauge] of Object.entries(gauges || {})) {
    if (gaugeSeat !== kind && !gaugeSeat.startsWith(`${kind}#`)) continue;
    if (gauge?.quotaSeat) byQuotaSeat[gauge.quotaSeat] = gauge;
  }
  return byQuotaSeat;
}

// Project account-level capacity onto provider-level routing without pretending
// that one drained/default account exhausts every linked subscription. The
// router still consumes provider keys; this picks the gauge and cooldown state
// of an actually selectable account for each key.
function accountAwareRoutingInputs(config, diagnostics, gauges, coolingStates) {
  const adjustedDiagnostics = Object.fromEntries(Object.entries(diagnostics || {}).map(([kind, info]) => [
    kind,
    info && typeof info === 'object' ? { ...info } : info,
  ]));
  const routeGauges = {};
  const routeCooling = [];
  const accountSelection = {};
  const coolingKeys = new Set();
  const addCooling = (kind, state) => {
    if (!state) return;
    const key = `${kind}\u0000${state.seat}\u0000${state.scope}`;
    if (coolingKeys.has(key)) return;
    coolingKeys.add(key);
    routeCooling.push({ ...state, aliases: [kind] });
  };
  const projectGauge = (kind, gauge) => gauge ? { ...gauge, aliases: [kind] } : gauge;
  let registry = { providers: {} };
  let registryError = null;
  try {
    registry = providerAccounts.loadRegistry(DATA_DIR, { strict: true });
  } catch (err) {
    registryError = err;
  }

  for (const [kind, entry] of Object.entries(config || {})) {
    if (kind.startsWith('_') || !entry || typeof entry !== 'object') continue;
    const byQuotaSeat = providerGaugeMap(kind, gauges);
    routeGauges[kind] = projectGauge(
      kind, byQuotaSeat[quotaSeatForProvider(kind)] || gauges?.[kind],
    );
    const aliasedStates = (coolingStates || []).filter((state) =>
      (state.aliases || [state.seat]).map(String).includes(kind));
    const providerManaged = !registryError
      && Object.prototype.hasOwnProperty.call(registry.providers, kind);
    if (registryError) {
      const prior = adjustedDiagnostics[kind] && typeof adjustedDiagnostics[kind] === 'object'
        ? adjustedDiagnostics[kind] : {};
      adjustedDiagnostics[kind] = {
        ...prior,
        ready: false,
        accountUnavailable: true,
        accountUnavailableReason: 'registry_invalid',
        detail: 'linked-account registry is invalid; dispatch is disabled until it is repaired',
      };
      accountSelection[kind] = { available: false, reason: 'registry_invalid' };
      continue;
    }
    if (!providerAccounts.credentialEnvFor(entry) && !providerManaged) {
      for (const state of aliasedStates) addCooling(kind, state);
      continue;
    }

    let accounts;
    let linkedAccountsSupported;
    try {
      accounts = providerAccounts.accountsFor(kind, entry, registry);
      linkedAccountsSupported = providerAccounts.supportsLinkedAccounts(entry);
    } catch (err) {
      const prior = adjustedDiagnostics[kind] && typeof adjustedDiagnostics[kind] === 'object'
        ? adjustedDiagnostics[kind] : {};
      adjustedDiagnostics[kind] = {
        ...prior,
        ready: false,
        accountUnavailable: true,
        accountUnavailableReason: 'registry_invalid',
        detail: `linked-account configuration is invalid for ${kind}`,
      };
      accountSelection[kind] = { available: false, reason: 'registry_invalid' };
      continue;
    }
    const enabledLinkedAccounts = accounts.some((account) => !account.implicit && account.enabled);
    if (providerManaged && enabledLinkedAccounts
      && entry.linked_accounts_supported === false && !linkedAccountsSupported) {
      const prior = adjustedDiagnostics[kind] && typeof adjustedDiagnostics[kind] === 'object'
        ? adjustedDiagnostics[kind] : {};
      adjustedDiagnostics[kind] = {
        ...prior,
        ready: false,
        accountUnavailable: true,
        accountUnavailableReason: 'linked_account_isolation_unsupported',
        detail: entry.linked_accounts_unavailable_reason
          || 'linked accounts are disabled because this provider cannot isolate authentication safely',
      };
      accountSelection[kind] = {
        available: false,
        reason: 'linked_account_isolation_unsupported',
      };
      continue;
    }
    const relocationMissing = providerManaged
      && !providerAccounts.credentialEnvFor(entry)
      && enabledLinkedAccounts;
    if (relocationMissing) {
      const prior = adjustedDiagnostics[kind] && typeof adjustedDiagnostics[kind] === 'object'
        ? adjustedDiagnostics[kind] : {};
      adjustedDiagnostics[kind] = {
        ...prior,
        ready: false,
        accountUnavailable: true,
        accountUnavailableReason: 'credential_relocation_unavailable',
        detail: 'managed linked accounts exist but credential_env is missing or invalid',
      };
      accountSelection[kind] = {
        available: false,
        reason: 'credential_relocation_unavailable',
      };
      continue;
    }
    const readiness = adjustedDiagnostics[kind];
    const defaultSignedOut = !!(readiness && readiness.found && readiness.ready === false
      && !readiness.transientProbeFailure
      && readiness.authFailed === true && readiness.authAuthoritative === true
      && Array.isArray(entry.login_command));
    const unavailableAccountIds = defaultSignedOut
      ? new Set([providerAccounts.DEFAULT_ACCOUNT_ID]) : new Set();
    const eligible = accounts.filter((account) => account.enabled
      && !unavailableAccountIds.has(account.id)
      && providerAccounts.accountIsProvisioned({ entry, account, dataDir: DATA_DIR, kind })
      && providerAccounts.accountAuthAvailable({ entry, account, dataDir: DATA_DIR, kind }));
    const accountCooldowns = new Map((coolingStates || [])
      .filter((state) => state.scope !== 'model')
      .map((state) => [state.quotaSeat, state]));
    const ownCoolingSeats = new Set(accountCooldowns.keys());
    const vendorBlockFor = (account) => activeVendorQuotaExhaustion(byQuotaSeat[account.quotaSeat]);
    const nonExhausted = eligible.filter((account) => !vendorBlockFor(account));
    const selected = providerAccounts.selectAccount({
      kind,
      entry,
      registry,
      dataDir: DATA_DIR,
      gauges: byQuotaSeat,
      coolingQuotaSeats: ownCoolingSeats,
      unavailableAccountIds,
      // Retain one concrete cooled account in the projection. The cooldown
      // layer below still hides it from normal routing, while an explicitly
      // requested provider can exercise the established one-shot retry path.
      allowCoolingFallback: true,
    });

    if (selected) {
      const selectedCooldown = accountCooldowns.get(selected.quotaSeat) || null;
      routeGauges[kind] = projectGauge(
        kind, byQuotaSeat[selected.quotaSeat] || routeGauges[kind],
      );
      accountSelection[kind] = selectedCooldown ? {
        available: false,
        reason: 'cooling',
        account: selected.implicit ? null : selected.id,
        quotaSeat: selected.quotaSeat,
        retryAt: selectedCooldown.until || null,
      } : {
        available: true,
        account: selected.implicit ? null : selected.id,
        quotaSeat: selected.quotaSeat,
      };
      if (defaultSignedOut && !selected.implicit) {
        adjustedDiagnostics[kind] = {
          ...readiness,
          ready: true,
          linkedAccountReady: true,
          selectedAccount: selected.id,
          detail: `default sign-in unavailable; linked account '${selected.id}' is provisioned`,
        };
      }
      if (selectedCooldown) addCooling(kind, selectedCooldown);
      // Model-scoped cooldowns apply to the provider/model regardless of which
      // account holds the credential directory. Account-scoped cooldowns do not.
      for (const state of aliasedStates.filter((item) => item.scope === 'model')) addCooling(kind, state);
      continue;
    }

    if (!eligible.length) {
      const prior = adjustedDiagnostics[kind] && typeof adjustedDiagnostics[kind] === 'object'
        ? adjustedDiagnostics[kind] : {};
      adjustedDiagnostics[kind] = {
        ...prior,
        ready: false,
        accountUnavailable: true,
        accountUnavailableReason: 'auth_unavailable',
        detail: 'no enabled and provisioned linked account is available',
      };
      accountSelection[kind] = { available: false, reason: 'auth_unavailable' };
      continue;
    }
    if (!nonExhausted.length) {
      // Hard vendor evidence cannot be bypassed, even for an explicitly named
      // provider. Project one exhausted account gauge onto the provider key so
      // the existing typed reset guidance remains intact.
      routeGauges[kind] = projectGauge(
        kind, byQuotaSeat[eligible[0].quotaSeat] || routeGauges[kind],
      );
      accountSelection[kind] = { available: false, reason: 'vendor_exhausted' };
      continue;
    }

    // Every non-exhausted account is cooling. Normal routing blocks the
    // provider, including an explicitly selected provider.
    const cooled = nonExhausted[0];
    routeGauges[kind] = projectGauge(
      kind, byQuotaSeat[cooled.quotaSeat] || routeGauges[kind],
    );
    addCooling(kind, accountCooldowns.get(cooled.quotaSeat));
    accountSelection[kind] = {
      available: false,
      reason: 'cooling',
      retryAt: accountCooldowns.get(cooled.quotaSeat)?.until || null,
    };
  }

  return { diagnostics: adjustedDiagnostics, gauges: routeGauges, cooling: routeCooling, accountSelection };
}

function seatCostClassMap() {
  const entries = seatCostClasses();
  return Object.fromEntries(Object.entries(entries).map(([seat, value]) => [seat, value.costClass]));
}

function vendorQuotaFleet(gauges) {
  const out = {};
  for (const [seat, gauge] of Object.entries(gauges)) {
    if (!gauge?.vendorQuota) continue;
    const accountScoped = gauge.vendorQuota.scope === 'account';
    const key = accountScoped ? (gauge.quotaSeat || seat) : seat;
    if (!out[key]) out[key] = {
      ...gauge.vendorQuota,
      quotaSeat: gauge.quotaSeat || seat,
      aliases: accountScoped ? gauge.aliases : [seat],
    };
  }
  return out;
}

function operatorQuotaFleet(gauges) {
  const out = {};
  for (const gauge of Object.values(gauges)) {
    if (!gauge?.operatorQuota || out[gauge.quotaSeat]) continue;
    out[gauge.quotaSeat] = { ...gauge.operatorQuota, aliases: gauge.aliases };
  }
  return out;
}

function recordRunUsage({ kind, route, usage, model, startedAt, ok, failureKind, taskId }) {
  try {
    const classes = seatCostClasses();
    usageLedger.record({
      seat: kind,
      // Per-account attribution: three plans on one provider are three
      // allowances, and pooling them back into one gauge would hide the fact
      // that one of them is nearly drained.
      quotaSeat: route?.quota_seat || null,
      // route.resolved_model is only ever assigned by the two API adapters, so
      // every CLI seat (claude, codex, gemini, copilot, cursor, grok,
      // perplexity) recorded model:null — which prices an Opus run at the
      // $1/$5 _default rate instead of $15/$75 and, because usage-ledger gates
      // its per-model tally on `if (r.model)`, left gauge().models permanently
      // empty. The caller passes what the provider actually reported.
      model: model || route?.resolved_model || route?.resolved_model_identity
        || route?.requested_model || route?.model || null,
      costClass: classes[kind]?.costClass || 'metered',
      inputTokens: usage?.input_tokens ?? usage?.prompt_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? usage?.completion_tokens ?? 0,
      // Claude reports single-digit input_tokens against tens of thousands of
      // cache-read tokens on a resumed session, so input+output alone books a
      // tiny fraction of the real draw for the seat with the largest budget.
      // normalizeClaudeJsonUsage already computes all four counts, an
      // authoritative total and the provider's own cost, and they were dropped
      // here. Forwarded so the ledger can book the real draw and prefer the
      // provider's cost over the list-rate estimate; lib/usage-ledger.js's
      // record() still recomputes totalTokens = input + output and ignores
      // these until it is taught to read them.
      cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
      cacheCreationTokens: usage?.cache_creation_input_tokens ?? 0,
      totalTokens: nonnegativeUsageNumber(usage?.total_tokens),
      providerCostUsd: nonnegativeCostNumber(usage?.cost_usd),
      elapsedMs: startedAt ? Date.now() - startedAt : 0,
      ok, failureKind: failureKind || null, taskId: taskId || null,
    });
  } catch (err) { console.log('[RelayBridge] usage record failed: ' + err.message); }
}

// ---- Multiple accounts per provider ----
//
// Link several subscriptions to one seat: each account gets its own credential
// directory and its own quotaSeat, so the ledger, the cooldown store and the
// load leveller treat them as separate allowances that the router drains in
// turn. Three Claude plans behave as three seats to spend, not one.
app.get('/api/accounts', (req, res) => {
  const cfg = loadConfig();
  let registry;
  try {
    registry = providerAccounts.loadRegistry(DATA_DIR, { strict: true });
  } catch (err) {
    return res.status(500).json({
      error: 'account registry is invalid; dispatch is disabled until it is repaired',
      detail: err.message,
    });
  }
  const cooling = new Set(coolingQuotaStates().map((s) => s.quotaSeat).filter(Boolean));
  let gauges = {};
  try {
    for (const g of Object.values(usageLedger.gaugeAll(seatCostClasses()) || {})) {
      if (g && g.quotaSeat) gauges[g.quotaSeat] = g;
    }
  } catch { gauges = {}; }
  const out = {};
  for (const [kind, entry] of Object.entries(cfg)) {
    if (kind.startsWith('_') || !entry || typeof entry !== 'object') continue;
    const credentialEnv = providerAccounts.credentialEnvFor(entry);
    let supportsMultipleAccounts = false;
    try { supportsMultipleAccounts = providerAccounts.supportsLinkedAccounts(entry); }
    catch { supportsMultipleAccounts = false; }
    const accounts = providerAccounts.accountsFor(kind, entry, registry).map((a) => {
      const runtimeAuthUnavailable = a.implicit
        && !lastDiagnostics?.results?.[kind]?.transientProbeFailure
        && lastDiagnostics?.results?.[kind]?.ready === false
        && lastDiagnostics?.results?.[kind]?.authFailed === true
        && lastDiagnostics?.results?.[kind]?.authAuthoritative === true;
      const authUnavailable = runtimeAuthUnavailable || !providerAccounts.accountAuthAvailable({
        entry, account: a, dataDir: DATA_DIR, kind,
      });
      return {
        id: a.id,
        label: a.label,
        quotaSeat: a.quotaSeat,
        enabled: a.enabled,
        implicit: a.implicit,
        provisioned: providerAccounts.accountIsProvisioned({ entry, account: a, dataDir: DATA_DIR, kind }),
        authUnavailable,
        authFailedAt: a.authFailedAt ? new Date(a.authFailedAt).toISOString() : null,
        authRetry: authUnavailable ? {
          method: 'POST',
          path: `/api/accounts/${encodeURIComponent(kind)}/${encodeURIComponent(a.id)}/auth/retry`,
          body: { retry: true },
          note: 'Use only after signing in again. The next live dispatch revalidates the credentials and quarantines them again if authentication still fails.',
        } : null,
        cooling: cooling.has(a.quotaSeat),
        percentRemaining: typeof gauges[a.quotaSeat]?.percentRemaining === 'number'
          && Number.isFinite(gauges[a.quotaSeat].percentRemaining)
          ? gauges[a.quotaSeat].percentRemaining : null,
      };
    });
    // Only report seats that can actually hold more than one account, so the
    // dashboard does not offer to link a second plan to a seat whose CLI has
    // no way to relocate its credentials.
    out[kind] = {
      label: entry.label || kind,
      credentialEnv,
      supportsMultipleAccounts,
      linkedAccountsUnavailableReason: supportsMultipleAccounts
        ? null : (entry.linked_accounts_unavailable_reason || null),
      accounts,
    };
  }
  res.json({ providers: out, dataDir: path.join(DATA_DIR, 'accounts') });
});

app.post('/api/accounts/:kind', accountMutationLimit, (req, res) => {
  const kind = String(req.params.kind);
  const entry = loadConfig()[kind];
  if (!entry || kind.startsWith('_')) return res.status(404).json({ error: `unknown provider '${kind}'` });
  let supportsMultipleAccounts = false;
  try { supportsMultipleAccounts = providerAccounts.supportsLinkedAccounts(entry); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  if (!supportsMultipleAccounts) {
    return res.status(400).json({
      error: entry.linked_accounts_supported === false
        ? `${kind} does not support attribution-safe linked accounts`
        : `${kind} does not declare credential_env, so its credentials cannot be separated per account`,
      hint: entry.linked_accounts_unavailable_reason
        || 'add "credential_env": "<ENV_VAR>" to this provider in cli-config.json',
    });
  }
  try {
    providerAccounts.addAccount(DATA_DIR, kind, { id: req.body?.id, label: req.body?.label });
    invalidateAccountRegistry();
  } catch (err) { return res.status(400).json({ error: err.message }); }
  const dir = providerAccounts.accountDir(DATA_DIR, kind, String(req.body.id));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const login = Array.isArray(entry.login_command) ? entry.login_command : null;
  const credentialEnv = providerAccounts.credentialEnvFor(entry);
  const signInEnvironment = providerAccounts.credentialEnvironmentFor(entry, dir);
  res.json({
    ok: true, kind, id: String(req.body.id), credentialDir: dir,
    // The bridge cannot complete an interactive OAuth flow on the operator's
    // behalf, so hand back the exact command that signs THIS account in.
    signIn: { environment: signInEnvironment, argv: login },
    signInCommand: providerAccounts.formatSignInCommand({
      envName: credentialEnv,
      credentialDir: dir,
      environment: signInEnvironment,
      argv: login,
    }),
    note: 'Run that command in a terminal, complete the sign-in, then this account becomes selectable.',
  });
});

app.post('/api/accounts/:kind/:id/enabled', accountMutationLimit, (req, res) => {
  const kind = String(req.params.kind);
  const entry = loadConfig()[kind];
  if (!entry || kind.startsWith('_')) return res.status(404).json({ error: `unknown provider '${kind}'` });
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== 1 || typeof body.enabled !== 'boolean') {
    return res.status(400).json({ error: 'body must contain only enabled as a boolean' });
  }
  try {
    providerAccounts.setAccountEnabled(DATA_DIR, kind, String(req.params.id), body.enabled);
    invalidateAccountRegistry();
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// Some CLIs (notably Copilot) expose a version probe but no non-interactive
// authentication-status command. A live auth failure must still quarantine the
// default account, yet a successful re-login cannot be inferred from that
// version-only probe. Give the operator one explicit, typed way to arm a single
// retry. If the credentials are still bad, normal dispatch accounting writes
// the quarantine marker straight back.
app.post('/api/accounts/:kind/:id/auth/retry', accountMutationLimit, (req, res) => {
  const kind = String(req.params.kind);
  const id = String(req.params.id);
  const entry = loadConfig()[kind];
  if (!entry || kind.startsWith('_')) return res.status(404).json({ error: `unknown provider '${kind}'` });
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).length !== 1 || body.retry !== true) {
    return res.status(400).json({ error: 'body must contain only retry: true' });
  }
  try {
    const registry = providerAccounts.loadRegistry(DATA_DIR, { strict: true });
    const account = providerAccounts.accountsFor(kind, entry, registry)
      .find((candidate) => candidate.id === id);
    if (!account) return res.status(404).json({ error: `unknown account '${id}' for ${kind}` });
    const cleared = providerAccounts.clearAccountAuthFailure(DATA_DIR, kind, id);
    if (id === providerAccounts.DEFAULT_ACCOUNT_ID) {
      armDefaultAccountRuntimeAuthRetry(kind);
    }
    invalidateAccountRegistry();
    return res.json({
      ok: true,
      kind,
      id,
      authRetryArmed: true,
      priorAuthFailureCleared: !!cleared,
      note: 'The next live dispatch will validate this account and quarantine it again if authentication still fails.',
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.delete('/api/accounts/:kind/:id', accountMutationLimit, (req, res) => {
  const kind = String(req.params.kind);
  const id = String(req.params.id);
  const entry = loadConfig()[kind];
  if (!entry || kind.startsWith('_')) return res.status(404).json({ error: `unknown provider '${kind}'` });
  // Validate and persist the registry change before deleting credentials. A
  // malformed registry or unknown account must leave its recoverable token
  // directory untouched rather than deleting first and failing afterward.
  try {
    providerAccounts.removeAccount(DATA_DIR, kind, id);
    invalidateAccountRegistry();
  } catch (err) {
    return res.status(400).json({ error: err.message, accountRemoved: false, credentialsRemoved: false });
  }
  const implicitDefault = id === providerAccounts.DEFAULT_ACCOUNT_ID;
  const removeManagedCredentials = req.query.keepCredentials !== '1' && !implicitDefault;
  if (removeManagedCredentials) {
    try {
      providerAccounts.forgetAccountCredentials(DATA_DIR, kind, id);
    } catch (err) {
      return res.json({
        ok: false,
        accountRemoved: true,
        credentialsRemoved: false,
        credentialCleanupRequired: true,
        credentialDir: providerAccounts.accountDir(DATA_DIR, kind, id),
        error: `account was removed, but its credential directory could not be deleted: ${err.message}`,
      });
    }
  }
  return res.json({
    ok: true,
    accountRemoved: true,
    credentialsRemoved: removeManagedCredentials,
    ...(implicitDefault ? {
      requiresProviderLogout: true,
      note: 'The default account uses the provider CLI home; run the provider logout command to revoke that session.',
    } : {}),
  });
});

app.get('/api/usage/gauges', (req, res) => {
  try {
    const windowMs = Number(req.query.windowMs) || 86400000;
    const gauges = usageLedger.gaugeAll(seatCostClasses(), windowMs);
    const runtimeVersions = Object.fromEntries(Object.entries(lastDiagnostics?.results || {})
      .map(([kind, result]) => [kind, result.runtimeVersion || '']));
    res.json({
      gauges,
      balance: fleetBalance(gauges),
      quotaSeats: currentQuotaSeatGroups(),
      operatorQuota: operatorQuotaFleet(gauges),
      providerUsageCapabilities: providerUsageCapabilities(loadConfig(), runtimeVersions),
      totals: usageLedger.totals(windowMs),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// The fuel gauge: capacity this bridge can actually observe.  Assembled from
// the queue, the admission counters, the usage ledger, and recognized vendor
// signals — with everything outside that scope reported as unknown rather than
// silently omitted.  It never claims account-wide real-time quota.
app.get('/api/fuel', (req, res) => {
  try {
    const windowMs = Number(req.query.windowMs) || 86400000;
    const gauges = usageLedger.gaugeAll(seatCostClasses(), windowMs);
    const runtimeVersions = Object.fromEntries(Object.entries(lastDiagnostics?.results || {})
      .map(([kind, result]) => [kind, result.runtimeVersion || '']));
    res.json(buildFuelGauge({
      windowMs,
      queueStats: taskQueue.stats(),
      activeByProvider: activeOneShots,
      concurrency: {
        maxActiveOneShots: MAX_ACTIVE_ONESHOTS,
        maxActivePerProvider: MAX_ACTIVE_PER_PROVIDER,
      },
      gauges,
      providerUsageCapabilities: providerUsageCapabilities(loadConfig(), runtimeVersions),
      cooldowns: coolingQuotaStates(),
      delegations: delegation.stats(),
      incidents: incidentLog.stats(),
    }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/usage/operator-quota', (req, res) => {
  res.json({
    observations: usageLedger.operatorQuotaObservations(),
    quotaSeats: currentQuotaSeatGroups(),
    provenanceOptions: OPERATOR_QUOTA_PROVENANCE,
    maxTtlMs: MAX_OPERATOR_QUOTA_TTL_MS,
  });
});
app.put('/api/usage/operator-quota', (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'JSON object required' });
  }
  const allowed = new Set(['quotaSeat', 'percentRemaining', 'provenance', 'observedAt', 'expiresAt']);
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length) {
    return res.status(400).json({ error: `unsupported fields: ${unknown.join(', ')}; credentials and free-form notes are never stored` });
  }
  const quotaSeat = typeof body.quotaSeat === 'string' ? body.quotaSeat.trim() : '';
  if (!currentQuotaSeatGroups()[quotaSeat]) return res.status(400).json({ error: 'quotaSeat must name a configured quota seat' });
  if (!Number.isInteger(body.percentRemaining) || body.percentRemaining < 0 || body.percentRemaining > 100) {
    return res.status(400).json({ error: 'percentRemaining must be an integer from 0 to 100' });
  }
  if (!OPERATOR_QUOTA_PROVENANCE.includes(body.provenance)) {
    return res.status(400).json({ error: `provenance must be one of: ${OPERATOR_QUOTA_PROVENANCE.join(', ')}` });
  }
  const observation = usageLedger.observeOperatorQuota({
    quotaSeat,
    percentRemaining: body.percentRemaining,
    provenance: body.provenance,
    observedAt: body.observedAt,
    expiresAt: body.expiresAt,
    source: 'operator_reported',
  });
  if (!observation) {
    return res.status(400).json({ error: `observedAt/expiresAt are invalid; expiry must be future, after observation, and within ${MAX_OPERATOR_QUOTA_TTL_MS}ms` });
  }
  return res.json({ ok: true, observation });
});
app.delete('/api/usage/operator-quota', (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some((key) => key !== 'quotaSeat')) {
    return res.status(400).json({ error: 'body must contain only quotaSeat' });
  }
  const quotaSeat = typeof body.quotaSeat === 'string' ? body.quotaSeat.trim() : '';
  if (!currentQuotaSeatGroups()[quotaSeat]) return res.status(400).json({ error: 'quotaSeat must name a configured quota seat' });
  if (!usageLedger.clearOperatorQuota(quotaSeat)) return res.status(500).json({ error: 'operator quota clear could not be persisted' });
  return res.json({ ok: true, quotaSeat, cleared: true });
});
app.get('/api/cooldowns', (req, res) => {
  res.json({ cooldowns: cooldowns.all(), cooling: coolingQuotaStates(), quotaSeats: currentQuotaSeatGroups() });
});

// Administrative maintenance only. A closed request can recover one exact local
// account backoff; it cannot choose a prompt, model, tool, command or directory.
const resetRecoveryFlights = new Map();
async function runClaudeResetAnswer(captured, signal) {
  const entry = loadConfig()[captured.identity.kind];
  const env = buildEnv(normalizeEnvOverrides(entry.oneshot_env), entry.strip_env || []);
  const command = resetRecovery.fixedResetCommand(resolveSlot(entry.safe));
  if (!command) return { ok: false, code: 'probe_command_unsupported' };
  const { binary, prefix } = command;
  if (!sameClaudeLaunchIdentity(captured, env)) return { ok: false, code: 'account_identity_changed' };
  const args = [...prefix, '-p', 'Reply with exactly READY. Do not use tools.', '--model', 'sonnet',
    '--max-turns', '1', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence',
    '--permission-mode', 'dontAsk', '--output-format', 'stream-json', '--verbose'];
  const launch = qualifiedProviderLaunch(resolveExecutable(binary, env), args, env);
  const release = acquireOneShot(captured.identity.kind);
  if (!release) return { ok: false, code: 'probe_admission_busy' };
  const startedAt = Date.now();
  try {
    const response = await runPhysicalProbe(launch, 30000, signal, CLAUDE_USAGE_PROBE_DIR);
    const parsed = parseConfiguredOneShotOutput({ oneshot_output_parser: 'claude_json' }, response.stdout,
      { stderr: response.stderr, exitCode: response.exitCode });
    let events = [];
    try { events = response.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch {}
    const results = events.filter(e => e.type === 'result');
    const rateEvents = events.filter(e => e.type === 'rate_limit_event');
    const allowed = rateEvents.length > 0 && rateEvents.every(e => ['allowed', 'allowed_warning'].includes(e.rate_limit_info?.status));
    const model = events.find(e => e.type === 'system' && typeof e.model === 'string')?.model
      || Object.keys(results[0]?.modelUsage || {})[0] || null;
    const ok = response.exitCode === 0 && !response.timedOut && !response.outputTruncated && !response.aborted && !signal.aborted
      && results.length === 1 && results[0].subtype === 'success' && results[0].is_error === false
      && results[0].num_turns === 1 && allowed && model
      && !parsed.parseError && !parsed.isError && !parsed.partialResult && !parsed.apiErrorStatus
      && !parsed.errorCount && !parsed.permissionDenials?.count && !parsed.permissionDenials?.invalid
      && parsed.output.trim() === 'READY'
      && !events.some(e => e.type === 'assistant' && e.message?.content?.some(c => c.type === 'tool_use'));
    recordRunUsage({ kind: captured.identity.kind, route: { quota_seat: captured.identity.quotaSeat },
      usage: parsed.usage, model, startedAt, ok: !!ok, failureKind: ok ? null : 'reset_probe_failed' });
    return { ok: !!ok, code: ok ? null : 'reset_probe_failed', events: rateEvents, startedAt,
      proof: { model, exitCode: response.exitCode, timedOut: response.timedOut, aborted: response.aborted,
        outputHash: resetRecovery.hash(response.stdout), status: results[0]?.subtype || null,
        quotaStatuses: rateEvents.map(e => e.rate_limit_info?.status),
        rateEvents: rateEvents.slice(-8).map(resetRecovery.sanitizeRateEvent), usage: parsed.usage || null } };
  } finally { release(); }
}
async function reconcileClaudeReset(body, signal) {
  const { quotaSeat: seat } = body, expected = resetRecovery.expectedObservation(body), requestHash = resetRecovery.requestDigest(body);
  const fail = code => ({ ok: false, code });
  const stateCheck = cooldowns.resetState(seat, expected, requestHash);
  if (!stateCheck.ok || stateCheck.replayed) return stateCheck;
  const identity = captureClaudeLaunchIdentity(body.kind, body.accountId);
  if (!identity.identity || identity.identity.quotaSeat !== seat
    || subscriptionUsage.fingerprint(seat) !== identity.identity.accountFingerprint) return fail('account_identity_unavailable');
  const blockedElsewhere = () => {
    const scoped = cooldowns.status(body.kind);
    return scoped.authority === 'unknown' || scoped.cooling && scoped.scope === 'model'
      || !!usageLedger.activeVendorQuota(body.kind, null, seat);
  };
  if (blockedElsewhere()) return fail('independent_quota_hold');
  const rows = readCorrectionReceipts(RECEIPTS_DIR);
  const source = resetRecovery.authorizeResetSource({ rows, receiptStoreId: RECEIPT_STORE_IDENTITY.id,
    seat, current: cooldowns.status(seat) });
  if (!source.ok) return source;
  if (signal.aborted || admissionClosed) return fail('reconciliation_cancelled');
  const reservation = cooldowns.beginResetAttempt(seat, expected, requestHash);
  if (!reservation.ok || reservation.replayed) return reservation;
  // Both the durable row reservation and fsynced journal must exist before a probe.
  appendBridgeReceiptRecord({ ...reservation.attempt, receiptStoreId: RECEIPT_STORE_IDENTITY.id, bridgeBuildId: BRIDGE_BUILD_ID });
  const probe = await probeClaudeNativeAdmission(identity);
  if (!probe.ok) return fail(probe.reason || 'native_probe_failed');
  const fresh = probe.identity;
  if (signal.aborted || admissionClosed || !sameClaudeLaunchIdentity(identity)
    || !sameClaudeLaunchIdentity(fresh)) return fail('account_identity_changed_or_cancelled');
  const capacity = resetRecovery.validateResetCapacity({ observation: fresh.observation, fingerprint: identity.identity.accountFingerprint,
    seat, lastOffenceAt: expected.lastOffenceAt, reservePercent: subscriptionUsage.getSettings().reservePercent });
  if (!capacity.ok) return capacity;
  if (!observeClaudeNativeSnapshot(fresh)) return fail('native_capacity_not_accepted');
  const prior = subscriptionUsage.headroom(seat, { accountFingerprint: identity.identity.accountFingerprint });
  if (prior.freshness !== 'fresh' || prior.protectionWindow || !['headroom_available', 'vendor_usage_denied'].includes(prior.reason)) return fail('native_capacity_not_available');
  const priorPermission = subscriptionUsage.permissionState(seat);
  if (!priorPermission || priorPermission.evidenceHash !== capacity.proof.evidenceHash) return fail('native_observation_changed');
  const preAnswerCheck = cooldowns.resetState(seat, expected, requestHash);
  if (!preAnswerCheck.ok || preAnswerCheck.replayed || blockedElsewhere()) return fail('observation_changed');
  const answer = await runClaudeResetAnswer(fresh, signal);
  appendBridgeReceiptRecord({ receiptId: `rcpt_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
    timestamp: new Date().toISOString(), event: 'cooldown_reset_probe_result', seat, requestHash,
    attemptReceiptId: reservation.attempt.receiptId, receiptStoreId: RECEIPT_STORE_IDENTITY.id,
    bridgeBuildId: BRIDGE_BUILD_ID, ok: answer.ok, code: answer.code, evidence: answer.proof || null });
  const event = answer.events?.[answer.events.length - 1];
  const stream = resetRecovery.sanitizeRateEvent(event);
  const finish = (result, stage) => {
    const committed = stage === 'cooldown_reconciliation' && result.ok === true;
    try { appendBridgeReceiptRecord({ receiptId: `rcpt_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: new Date().toISOString(), event: 'cooldown_reset_release_result', seat,
      attemptReceiptId: reservation.attempt.receiptId, requestHash, receiptStoreId: RECEIPT_STORE_IDENTITY.id,
      bridgeBuildId: BRIDGE_BUILD_ID, ok: result.ok === true, code: result.code || null, stage,
      capacityEvidenceHash: priorPermission.evidenceHash,
      anchorBoundaryMs: { five_hour: prior.windows.find(w => w.id === 'five_hour')?.resetBoundaryMs ?? null,
        seven_day: prior.windows.find(w => w.id === 'seven_day')?.resetBoundaryMs ?? null },
      stream, priorDenial: { observedAt: priorPermission.denialObservedAt, evidenceHash: priorPermission.denialEvidenceHash } });
    } catch (error) {
      // The atomic cooldown record already contains its reconciliation audit.
      // A missing supplemental journal entry cannot undo committed recovery.
      if (committed) return { ...result, releaseAuditPersisted: false };
      throw error;
    }
    return committed ? { ...result, releaseAuditPersisted: true } : result;
  };
  if (!answer.ok) return finish(answer, 'answer');
  if (signal.aborted || admissionClosed || !sameClaudeLaunchIdentity(identity) || !sameClaudeLaunchIdentity(fresh)) {
    return finish(fail('account_identity_changed_or_cancelled'), 'identity');
  }
  const current = cooldowns.resetState(seat, expected, requestHash);
  if (!current.ok || current.replayed || blockedElsewhere()) return finish(fail('observation_changed'), 'cooldown');
  // Permission-only evidence never refreshes capacity or replaces native anchors.
  // Its synchronous exact snapshot guard also detects denials whose capacity hash
  // and timestamp did not change. No await occurs between this guard and CAS.
  const observation = parseClaudeStreamRateLimit(event, { quotaSeat: seat,
    accountFingerprint: identity.identity.accountFingerprint, observedAt: answer.startedAt });
  let permissionAccepted;
  try {
    permissionAccepted = subscriptionUsage.observePermission(observation, priorPermission,
      { status: stream.status, answerOutputHash: answer.proof.outputHash });
  } catch { return finish(fail('latch_not_released'), 'permission_persistence'); }
  if (!permissionAccepted) return finish(fail('latch_not_released'), 'permission_observation');
  const verdict = subscriptionUsage.verdict(seat, { accountFingerprint: identity.identity.accountFingerprint });
  if (verdict.freshness !== 'fresh' || !verdict.admit || verdict.vendorBlocked || verdict.protected) {
    return finish(fail('latch_not_released'), 'permission_verdict');
  }
  const result = cooldowns.reconcileObservation(seat, expected, requestHash, reservation.attempt.receiptId, { ok: true,
    proof: { authority: 'server_owned_native_probe', identity: fresh.identity,
      sourceReceiptHash: source.sourceReceiptHash, capacity: capacity.proof, answer: answer.proof,
      permission: { observedAt: observation.observedAt, evidenceHash: observation.evidenceHash },
      evidenceHash: verdict.evidenceHash, attemptReceiptId: reservation.attempt.receiptId } });
  return finish(result, 'cooldown_reconciliation');
}
app.post('/api/cooldowns/reset-reconciliations', trackedHandler(async (req, res) => {
  if (!BRIDGE_BUILD_IDENTITY.ready || !RECEIPT_STORE_IDENTITY.ready
    || req.get('x-relaybridge-expected-build-id') !== BRIDGE_BUILD_ID
    || req.get('x-relaybridge-expected-receipt-store-id') !== RECEIPT_STORE_IDENTITY.id) {
    return res.status(409).json({ ok: false, code: 'bridge_identity_mismatch' });
  }
  if (!resetRecovery.validResetRequest(req.body)) return res.status(400).json({ ok: false, code: 'invalid_reset_request' });
  if (admissionClosed) return res.status(503).json({ ok: false, code: 'bridge_shutting_down' });
  const key = req.body.quotaSeat, requestHash = resetRecovery.requestDigest(req.body);
  const existing = resetRecoveryFlights.get(key);
  if (existing && existing.requestHash !== requestHash) return res.status(409).json({ ok: false, code: 'reset_in_progress' });
  const controller = new AbortController();
  const onClose = () => { if (!res.writableEnded) controller.abort(); };
  // A concurrent observer cannot abort the original owner's probe.
  if (!existing) res.once('close', onClose);
  let flight = existing;
  if (!flight) {
    flight = { requestHash, promise: null };
    flight.promise = reconcileClaudeReset(req.body, controller.signal).finally(() => resetRecoveryFlights.delete(key));
    resetRecoveryFlights.set(key, flight);
  }
  try {
    const result = await flight.promise;
    if (!result.ok) return res.status(409).json({ ok: false, code: result.code });
    let journalMirrored = true;
    if (!result.replayed && !existing) try { appendBridgeReceiptRecord({ ...result.reconciliation,
      receiptStoreId: RECEIPT_STORE_IDENTITY.id, bridgeBuildId: BRIDGE_BUILD_ID, after: result.after }); }
    catch { journalMirrored = false; }
    return res.json({ ...result, auditPersisted: true, journalMirrored });
  } catch { return res.status(503).json({ ok: false, code: 'reset_authority_unavailable' }); }
  finally { res.removeListener('close', onClose); }
}));

app.post('/api/cooldowns/corrections', (req, res) => {
  if (!validCorrectionRequest(req.body)) return res.status(400).json({ error: 'Exact cooldown identity required; unsupported or invalid fields.' });
  const { quotaSeat, ...expected } = req.body;
  if (!currentQuotaSeatGroups()[quotaSeat]) return res.status(400).json({ error: 'Unknown configured quota seat.' });
  try {
    // Load bounded immutable evidence before taking the mutation lock. Exact
    // row CAS inside the lock still rejects every intervening observation.
    const rows = readCorrectionReceipts(RECEIPTS_DIR);
    const result = cooldowns.correctObservation(quotaSeat, expected, (current) => authorizeContextCorrection({
      rows, receiptStoreId: RECEIPT_STORE_IDENTITY.id, seat: quotaSeat, current,
    }));
    if (!result.ok) return res.status(409).json(result);
    let journalMirrored = true;
    try { appendBridgeReceiptRecord({ ...result.correction, receiptStoreId: RECEIPT_STORE_IDENTITY.id,
      bridgeBuildId: BRIDGE_BUILD_ID, after: result.after }); } catch { journalMirrored = false; }
    return res.json({ ...result, auditPersisted: true, journalMirrored });
  } catch (error) {
    return res.status(503).json({ ok: false, code: 'correction_authority_unavailable' });
  }
});

app.get('/api/usage/totals', (req, res) => {
  try { res.json(usageLedger.totals(Number(req.query.windowMs) || 86400000)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/usage/advise', usageAdviceLimit, (req, res) => {
  try {
    const filesystemAuthority = planningFilesystemAuthority(req.body || {});
    const { tier = 'standard', candidates = [], highStakes = false, explicitProvider = false } = req.body || {};
    if (!Array.isArray(candidates) || candidates.length > 64 || candidates.some((item) => {
      const seat = typeof item === 'string' ? item : item?.seat;
      return !providerAccounts.validProviderKey(seat);
    })) {
      return res.status(400).json({ error: 'candidates must contain at most 64 valid provider entries',
        validation: { code: 'invalid_candidates', field: 'candidates', reason: 'expected at most 64 valid provider entries' } });
    }
    const gauges = usageLedger.gaugeAll(seatCostClasses());
    const cfg = loadConfig();
    const filesystemUsable = [];
    const filesystemSkipped = [];
    for (const raw of candidates) {
      const item = typeof raw === 'string' ? { seat: raw } : { ...raw };
      const eligibility = providerFilesystemEligibility(runtimeFilesystemPolicyEntry(cfg[item.seat] || {}), filesystemAuthority);
      const annotated = { ...item, safeFilesystem: eligibility };
      if (eligibility.eligible) filesystemUsable.push(annotated);
      else filesystemSkipped.push({ ...annotated, blocked: true, reason: eligibility.blockedReason });
    }
    const candidateDiagnostics = Object.fromEntries(filesystemUsable.map((item) => [item.seat, {
      found: true, ready: true,
    }]));
    // Advice is a routing surface too. Project the healthiest selectable linked
    // account onto each provider key before applying quota gates; otherwise a
    // cooling/exhausted default account hides a healthy second subscription.
    const routingInputs = accountAwareRoutingInputs(
      cfg, candidateDiagnostics, gauges, coolingQuotaStates(),
    );
    const accountUnavailableKinds = new Set(Object.entries(routingInputs.accountSelection)
      .filter(([, state]) => state?.available === false
        && (state.reason === 'auth_unavailable' || state.reason === 'registry_invalid'
          || state.reason === 'credential_relocation_unavailable'))
      .map(([kind]) => kind));
    const accountUnavailableSkipped = filesystemUsable
      .filter((item) => accountUnavailableKinds.has(item.seat))
      .map((item) => ({
        ...item,
        blocked: true,
        reason: routingInputs.accountSelection[item.seat].reason,
      }));
    const accountUsable = filesystemUsable.filter((item) => !accountUnavailableKinds.has(item.seat));
    const vendorQuotaInput = applyVendorQuotaExhaustionToDiagnostics(
      routingInputs.diagnostics, routingInputs.gauges,
    );
    const vendorQuotaKinds = new Set(vendorQuotaInput.skipped.map((item) => item.kind));
    const quotaUsable = accountUsable.filter((item) => !vendorQuotaKinds.has(item.seat));
    const vendorQuotaSkipped = vendorQuotaInput.skipped.filter((item) => candidateDiagnostics[item.kind]);
    // Quota state first: a cooling seat cannot do the work at any rank.
    const { usable, skipped, allCooling } = filterCandidatesByQuotaCooldown(
      quotaUsable,
      explicitProvider ? (req.body?.explicitSeat || null) : null,
      routingInputs.cooling,
    );
    const ranked = levelCandidates(usable, routingInputs.gauges);
    const top = ranked[0] ? routingInputs.gauges[ranked[0].seat] : null;
    res.json({
      ranked, skipped, allCooling,
      allAccountsUnavailable: accountUsable.length === 0 && accountUnavailableSkipped.length > 0,
      accountUnavailableSkipped,
      accountSelection: routingInputs.accountSelection,
      allVendorQuotaExhausted: quotaUsable.length === 0 && vendorQuotaSkipped.length > 0,
      vendorQuotaSkipped, filesystemSkipped, filesystemAuthority,
      tierAdjustment: suggestTierAdjustment({ tier, gauge: top, highStakes, explicitProvider }),
      balance: fleetBalance(gauges),
      vendorQuota: vendorQuotaFleet(gauges),
      operatorQuota: operatorQuotaFleet(gauges),
    });
  } catch (err) { res.status(400).json({ error: err.message }); }
});


// ---- GitHub integration (lib/github-tracker.js) --------------------------
// Fire-and-forget middleware on the run-completion path. Activates only for
// runs whose cwd sits inside an enrolled repo (data/github-repos.json by
// default, or RELAYBRIDGE_GITHUB_REPOS when explicitly configured);
// strict no-op otherwise. It commits/documents/labels as side effects of a
// run — the provider response is never delayed or failed by tracking.
const githubTracker = require('./lib/github-tracker');
const githubOnboard = require('./lib/github-onboard');
if (path.resolve(githubTracker.REGISTRY_FILE) !== GITHUB_REGISTRY_FILE) {
  throw new Error('GitHub registry path resolution drifted between server and tracker');
}
const githubRegistryMigration = githubTracker.migrateLegacyRegistry();
// Validate eagerly. A malformed authority file must stop startup instead of
// letting the bridge look healthy while every completed run silently fails to
// checkpoint.
githubTracker.loadRegistry();
if (githubRegistryMigration.status === 'migrated') {
  console.log(`[RelayBridge] migrated legacy GitHub enrollment to ${githubRegistryMigration.runtimeFile}`);
}
githubTracker.setActivityFile(path.join(DATA_DIR, 'github-activity.jsonl'));

function trackRunAfterResponse(meta) {
  // setImmediate so the one-shot response is already on the wire.
  // Reserve before scheduling: accepted checkpoint work can outlive its HTTP
  // response and must settle before a normal shutdown is accepted.
  activeBackgroundTasks++;
  setImmediate(() => {
    Promise.resolve().then(() => githubTracker.trackRun(meta)).catch((err) => {
      githubTracker.logActivity({ action: 'track_run', runId: meta.runId, tracked: false, reason: 'unhandled tracker error', detail: err.message });
    }).finally(() => { activeBackgroundTasks--; });
  });
}

app.get('/api/github/activity', (req, res) => {
  res.json({ activity: githubTracker.recentActivity(Number(req.query.limit) || 50) });
});

app.get('/api/github/repos', (req, res) => {
  try { res.json(githubTracker.loadRegistry()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/github/versions', trackedHandler(async (req, res) => {
  try { res.json({ repo: String(req.query.repo || ''), versions: await githubTracker.listVersions(String(req.query.repo || '')) }); }
  catch (err) { res.status(400).json({ error: err.message }); }
}));

app.get('/api/github/versions/show', trackedHandler(async (req, res) => {
  try { res.json(await githubTracker.showVersion(String(req.query.repo || ''), String(req.query.tag || ''))); }
  catch (err) { res.status(400).json({ error: err.message }); }
}));

// Rollback convenience: NEW branch from a tag — never a force-reset.
app.post('/api/github/checkout-version', trackedHandler(async (req, res) => {
  try { res.json(await githubTracker.checkoutVersion(String(req.body?.repo || ''), String(req.body?.tag || ''))); }
  catch (err) { res.status(400).json({ error: err.message }); }
}));

// Manual tracking trigger for a working directory (dashboard button / MCP).
app.post('/api/github/track', trackedHandler(async (req, res) => {
  const { runId, kind, user, prompt, cwd, intent } = req.body || {};
  try {
    res.json(await githubTracker.trackRun({
      runId: runId || `manual_${Date.now().toString(36)}`,
      kind: kind || 'manual', user: user || null,
      prompt: prompt || intent || '', cwd, intent,
    }));
  } catch (err) { res.status(400).json({ error: err.message }); }
}));

// Provision the full automation stack into a repo in one action (draft PR).
app.post('/api/github/onboard', trackedHandler(async (req, res) => {
  try { res.json(await githubOnboard.onboardRepo({ name: req.body?.name, path: req.body?.path })); }
  catch (err) { res.status(400).json({ error: err.message, errorCode: err.code || null, cleanupFailure: err.cleanupFailure || null }); }
}));

app.post('/api/github/upgrade-repos', trackedHandler(async (req, res) => {
  try { res.json(await githubOnboard.upgradeRepos()); }
  catch (err) { res.status(500).json({ error: err.message }); }
}));


// ---- Agent registry (AI providers with routing tags) -------------------
app.get('/api/agents', (req, res) => {
  const cfg = loadConfig();
  const agents = Object.entries(cfg)
    .filter(([kind, entry]) => isAiProviderEntry(kind, entry))
    .map(([kind, entry]) => agentSummary(kind, entry));
  res.json({ agents, readinessCheckedAt: lastDiagnostics ? new Date(lastDiagnostics.at).toISOString() : null });
});

app.post('/api/agents/:id/tags', (req, res) => {
  const kind = String(req.params.id || '');
  const cfg = loadConfig();
  const entry = cfg[kind];
  if (!entry || typeof entry !== 'object' || (!isAiProviderEntry(kind, entry) && kind !== 'powershell')) {
    return res.status(404).json({ error: 'unknown provider: ' + kind });
  }
  let tags;
  try {
    tags = normalizeProviderTags((req.body || {}).tags);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  try {
    entry.tags = tags;
    saveConfig(cfg);
  } catch (err) {
    return res.status(500).json({ error: 'could not persist tags: ' + err.message });
  }
  res.json({ ok: true, id: kind, tags });
});

// ---- Broadcast: one prompt, many providers ------------------------------
// Fans the same prompt through executeOneShot for every resolved target, so
// admission caps, per-provider limits, receipts, and output cleaning behave
// exactly like /api/oneshot. Members that hit the global concurrency cap are
// queued (bounded retry on admission_limit) instead of failing.
app.post('/api/broadcast', trackedHandler(async (req, res) => {
  const {
    prompt, tag, providers, all, dangerous, timeoutMs = TIMEOUT_POLICY.oneShotDefaultMs, cwd,
    providerBudget, effort, maxEffortOverride, model, execution, taskTier, modelTier,
    requiresWorkspaceAccess, inlineEvidence, outputProfile,
  } = req.body || {};
  const effectiveTimeoutMs = TIMEOUT_POLICY.normalizeOneShotTimeoutMs(timeoutMs);
  if (typeof prompt !== 'string' || !prompt.trim()) {
    return res.status(400).json({ error: 'non-empty prompt required' });
  }
  let validatedProviderBudget;
  try {
    validatedProviderBudget = validateProviderBudget(providerBudget);
  } catch (err) {
    return rejectInvalidIntent(res, req.body || {}, err);
  }
  const { classifyTask } = await ROUTER_MODULE_PROMISE;
  const cfg = loadConfig();
  let targets;
  try {
    targets = resolveBroadcastTargets(cfg, { providers, tag, all, dangerous: dangerous === true });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!targets.length) {
    return res.status(400).json({
      error: 'no matching broadcast targets; pass providers, a tag that AI providers carry, or all:true (opt-in autoRoute:false seats must be named explicitly)',
      tag: typeof tag === 'string' ? tag : null,
    });
  }
  const resolvedTaskTier = taskTier !== undefined ? taskTier : execution != null ? undefined : classifyTask(prompt).tier;
  const resolvedModelTier = modelTier !== undefined ? modelTier : execution != null ? undefined : modelTierForTaskTier(resolvedTaskTier);
  const intents = new Map();
  try {
    // Validate every member before the first provider can consume quota. A
    // planned tuple is provider-bound and cannot be broadcast to other seats.
    for (const kind of targets) intents.set(kind, validateProviderIntent({
      kind, prompt, cwd, requiresWorkspaceAccess, inlineEvidence, outputProfile, providerBudget: validatedProviderBudget, model, execution,
      taskTier: resolvedTaskTier, modelTier: resolvedModelTier, effort, maxEffortOverride,
      dangerous: dangerous === true,
    }, cfg).execution);
  } catch (err) { return rejectInvalidIntent(res, req.body || {}, err); }
  const startedAt = Date.now();
  const budgetTaskTier = classifyTask(prompt).tier;
  // effectiveTimeoutMs is null when the caller gave no timeoutMs and
  // oneShotDefaultMs is unset: that means no deadline, not an immediate one.
  // The queue-wait ceiling (broadcastQueueWaitMs) is likewise no longer
  // enforced, so admission-limited members retry until deadlineAt (or
  // forever, if there is none) rather than being cut off by a separate,
  // shorter queue deadline.
  const deadlineAt = effectiveTimeoutMs === null ? null : startedAt + effectiveTimeoutMs;
  const activeCaptured = new Set();
  let clientGone = false;
  // A caller disconnect detaches rather than cancels (Refs #133): member
  // runs keep going to natural completion (each persists its own terminal
  // receipt via executeOneShot's persistAfterDisconnect path) instead of
  // being force-cancelled here. clientGone only stops this handler's own
  // admission-retry loop and HTTP write; it no longer reaches into
  // activeCaptured to cancel members. An explicit cancel of a member run
  // goes through POST /api/runs/:runId/cancel like any other run.
  res.once('close', () => {
    if (res.writableEnded) return;
    clientGone = true;
  });
  let run = writeBroadcastRun({
    mode: 'broadcast',
    status: 'running',
    promptHash: crypto.createHash('sha256').update(prompt).digest('hex'),
    promptChars: prompt.length,
    selection: { tag: typeof tag === 'string' ? tag : null, all: all === true, explicitProviders: Array.isArray(providers) ? providers : [] },
    targets,
    members: [],
    deadlineAt: deadlineAt === null ? null : new Date(deadlineAt).toISOString(),
    timeoutMs: effectiveTimeoutMs,
  });
  const callOnce = async (kind) => {
    if (clientGone || res.destroyed) {
      return { statusCode: 499, body: { error: 'broadcast client disconnected', dropped_out: true, cancelled: true } };
    }
    const remainingMs = deadlineAt === null ? null : deadlineAt - Date.now();
    if (remainingMs !== null && remainingMs < TIMEOUT_POLICY.minimumMs) {
      return { statusCode: 408, body: { error: 'broadcast deadline exceeded', dropped_out: true, timed_out: true } };
    }
    const captured = new CapturedOneShotResponse();
    activeCaptured.add(captured);
    executeOneShot({
      kind, prompt, timeoutMs: remainingMs, cwd, dangerous: dangerous === true,
      requiresWorkspaceAccess, inlineEvidence, outputProfile,
      providerBudget: validatedProviderBudget, budgetTaskTier,
      taskTier: resolvedTaskTier, modelTier: resolvedModelTier, model, execution: intents.get(kind),
      effort, maxEffortOverride,
    }, captured)
      .catch((err) => captured.status(500).json({ error: err.message, dropped_out: true }));
    try { return await captured.done; }
    finally { activeCaptured.delete(captured); }
  };
  const results = await Promise.all(targets.map(async (kind) => {
    const memberStartedAt = Date.now();
    let response = await callOnce(kind);
    while (
      response.statusCode === 429 &&
      response.body?.failureClass === 'admission_limit' &&
      (deadlineAt === null || Date.now() < deadlineAt) &&
      !clientGone &&
      !res.destroyed
    ) {
      await new Promise((resolve) => setTimeout(resolve, 400 + Math.floor(Math.random() * 400)));
      response = await callOnce(kind);
    }
    const body = response.body || {};
    const ok = response.statusCode === 200 && body.exitCode === 0 && !body.dropped_out;
    return {
      provider: kind,
      label: cfg[kind]?.label || kind,
      ok,
      output: String(body.stdout || ''),
      error: ok ? null : String(body.error || body.stderr || (body.timed_out ? 'timed out' : '') || `provider dropped out (HTTP ${response.statusCode})`).slice(0, 4000),
      durationMs: Date.now() - memberStartedAt,
      exitCode: body.exitCode ?? null,
      timedOut: !!body.timed_out,
      receiptId: body.receiptId || null,
    };
  }));
  run = writeBroadcastRun({
    ...run,
    status: clientGone ? 'cancelled'
      : results.every((member) => member.ok) ? 'completed'
        : results.some((member) => member.ok) ? 'partial'
          : results.some((member) => member.timedOut) ? 'timed_out' : 'failed',
    members: results.map((member) => ({ kind: member.provider, role: 'broadcast', exitCode: member.exitCode, droppedOut: !member.ok, durationMs: member.durationMs, receiptId: member.receiptId })),
    durationMs: Date.now() - startedAt,
  });
  if (res.writableEnded || res.destroyed) return;
  res.json({
    targets,
    results,
    runId: run.runId,
    status: run.status,
    timeoutMs: effectiveTimeoutMs,
    deadlineAt: deadlineAt === null ? null : new Date(deadlineAt).toISOString(),
  });
}));


// Install one CLI by its kind. Providers may use npm, Python/pip, or an exact
// vendor-supplied command (Antigravity). Nothing runs until the user confirms
// the Install dialog in the local UI.
app.post('/api/install', installRequestLimit, (req, res) => {
  const { kind } = req.body || {};
  if (!kind) return res.status(400).json({ error: 'kind required' });
  const cfg = loadConfig();
  const entry = cfg[kind];
  if (!entry) return res.status(400).json({ error: 'unknown kind: ' + kind });
  let slot;
  let pkg = entry.npm_package || entry.pip_package || null;
  if (Array.isArray(entry.install_command) && entry.install_command.length) {
    slot = resolveSlot(entry.install_command);
  } else if (entry.npm_package) {
    slot = ['npm', 'install', '-g', entry.npm_package];
  } else if (entry.pip_package) {
    let python = process.platform === 'win32' ? resolveExecutable('py.exe') : resolveExecutable('python3');
    if (process.platform === 'win32' && python === 'py.exe') python = resolveExecutable('python.exe');
    slot = [python, '-m', 'pip', 'install', '--user', '--upgrade', entry.pip_package];
  } else {
    return res.status(400).json({ error: 'no installer configured for ' + kind, skipped: true });
  }
  const env = buildEnv();
  const [configuredBinary, ...configuredArgs] = slot;
  const resolvedBinary = resolveExecutable(configuredBinary, env);
  let launch;
  try { launch = qualifiedProviderLaunch(resolvedBinary, configuredArgs, env); }
  catch (err) {
    return res.status(400).json({ kind, success: false, error: err.message,
      errorCode: err.code || null, validation: err.validation || null,
      model_invocation: false, physical_attempt_count: 0, token_usage_source: 'not_invoked' });
  }
  let installCwd;
  try { installCwd = defaultAllowedCwd(); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  let release;
  try { release = installSlots.acquire(); }
  catch (error) { return rejectOperationAdmission(res, error); }
  let proc;
  try {
    proc = trackChild(spawn(launch.file, launch.args, {
      cwd: installCwd, env: launch.env, windowsHide: true,
      // Installers fan out; cancellation targets the owned process group.
      detached: process.platform !== 'win32',
    }));
  } catch (err) {
    release();
    return res.status(400).json({ kind, success: false, error: 'installer spawn failed',
      model_invocation: false, physical_attempt_count: 0, token_usage_source: 'not_invoked' });
  }
  proc.once('close', release);
  proc.once('error', () => { if (!proc.pid) release(); });
  let stdout = '';
  let stderr = '';
  let truncated = false;
  let settled = false;
  const t = setTimeout(() => killProcessTree(proc), 300000); // 5 min cap
  res.on('close', () => { if (!res.writableEnded) killProcessTree(proc); });
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', (d) => { if (stdout.length + d.length > EXEC_OUTPUT_MAX) truncated = true; stdout = (stdout + d).slice(0, EXEC_OUTPUT_MAX); });
  proc.stderr.on('data', (d) => { if (stderr.length + d.length > EXEC_OUTPUT_MAX) truncated = true; stderr = (stderr + d).slice(0, EXEC_OUTPUT_MAX); });
  proc.on('error', (err) => {
    if (settled || res.destroyed) return;
    settled = true;
    clearTimeout(t);
    res.json({ kind, package: pkg, installer: entry.install_display, success: false, exitCode: -1, stdout, stderr: stderr + '\n' + err.message, truncated });
  });
  proc.on('close', (code) => {
    clearTimeout(t);
    // An install is the one event that makes a PATH lookup stale on purpose:
    // the seat the caller just installed must not stay "not installed" for the
    // rest of the memo's TTL.
    executableCache.clear();
    if (settled || res.destroyed) return;
    settled = true;
    res.json({ kind, package: pkg, installer: entry.install_display, success: code === 0, exitCode: code, stdout, stderr, truncated });
  });
});


// Open a URL in the user's default browser. Used by the Collab pane's
// "Ask Perplexity (browser)" button â€” lets you use your existing Perplexity
// session/Pro subscription without spending API credits. The browser tab
// shows the answer; you copy it into the Collab's Shared Context box.
// Localhost-only server, only http(s) URLs allowed.
app.post('/api/open-url', (req, res) => {
  const { browser = 'default' } = req.body || {};
  let url;
  try { url = validateBrowserUrl(req.body?.url); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const plat = platform.detectPlatform();
  // Openers to try, in order. A spawn ENOENT is an ASYNC 'error' event, not a
  // throw, so the try/catch below cannot see it — an unhandled 'error' on a
  // ChildProcess takes the whole bridge down. Every candidate gets a handler
  // and we fall through to the next one instead.
  //
  // On WSL a Linux-side xdg-open cannot reach the user's Windows browser even
  // when xdg-utils is installed, so interop openers come first there.
  let openers;
  try { openers = browserOpeners(browser, plat, url); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  let replied = false;
  const reply = (fn) => { if (replied) return; replied = true; fn(); };

  const tryOpener = (i) => {
    if (admissionClosed) return reply(() => rejectShutdownAdmission(res));
    if (i >= openers.length) {
      return reply(() => res.status(501).json({
        error: `no ${browser} browser opener available on ${plat.label} (tried: ${openers.map((entry) => entry.bin).join(', ')})`,
        hint: plat.isWSL
          ? 'install wslu for wslview, or open the URL manually'
          : 'install xdg-utils, or open the URL manually',
        url,
      }));
    }
    const { bin, args } = openers[i];
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true, detached: true, stdio: 'ignore' });
    } catch (err) {
      return tryOpener(i + 1); // synchronous failure (e.g. EACCES on the path)
    }
    child.on('error', () => { tryOpener(i + 1); });
    child.on('spawn', () => {
      child.unref();
      reply(() => res.json({ ok: true, url, browser, opener: bin }));
    });
  };
  tryOpener(0);
});


// ---- Collab persistence endpoints ----
app.get('/api/collabs', (req, res) => {
  res.json({ collabs: listCollabs() });
});
app.post('/api/collabs', (req, res) => {
  const { name, project, participants } = req.body || {};
  const id = newCollabId();
  const data = writeCollab(id, {
    name: name || '',
    project: project || '',
    participants: Array.isArray(participants) ? participants : [],
    transcript: [],
    sharedContext: '',
    dropped: [],
  });
  res.json(data);
});
app.get('/api/collabs/:id', (req, res) => {
  try {
    const data = readCollab(req.params.id);
    if (!data) return res.status(404).json({ error: 'not found' });
    res.json(data);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});
app.put('/api/collabs/:id', (req, res) => {
  try {
    const existing = readCollab(req.params.id);
    if (!existing) return res.status(404).json({ error: 'not found' });
    const merged = { ...existing, ...(req.body || {}) };
    const data = writeCollab(req.params.id, merged);
    res.json({ ok: true, updatedAt: data.updatedAt });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});
app.delete('/api/collabs/:id', (req, res) => {
  try {
    deleteCollab(req.params.id);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});
app.get('/api/projects', (req, res) => {
  res.json({ projects: listProjects() });
});
app.get('/api/activity', (req, res) => {
  try { res.json(listAgentActivity(req.query.limit)); }
  catch (error) { res.status(500).json({ error: error.message }); }
});
app.post('/api/projects', (req, res) => {
  const name = (req.body && req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  res.json({ projects: addProject(name) });
});

// MCP adapters are separate processes, so they can request a graceful stop,
// wait for the singleton bridge to release its port, and start the new build.
// The capability-token middleware protects this destructive endpoint.
app.post('/api/admin/shutdown', (req, res) => {
  const queue = taskQueue.stats(), probes = probePool.snapshot();
  // These are overlapping busy reasons, never a unique task/execution count.
  const busy = { requests:activeRequestBodies, handlers:activeRequestHandlers,
    background:activeBackgroundTasks,
    oneShots:activeOneShotCount, runs:activeRuns.size, children:activeChildren.size, sessions:sessions.size,
    hostExec:hostExecSlots.snapshot().active, installs:installSlots.snapshot().active,
    probes:probes.active + probes.queued, discovery:discoveryInFlight ? 1 : 0,
    queueActive:queue.active, queueQueued:queue.queued };
  if (Object.values(busy).some(value => value > 0) && req.body?.force !== true) {
    return res.status(409).json({ ok:false, code:'BRIDGE_BUSY', busy });
  }
  admissionClosed = true;
  taskQueue.shutdown();
  res.json({ ok: true, stopping: true, pid: process.pid, instanceId: INSTANCE_ID });
  setTimeout(shutdown, 100);
});

// The legacy Windows helper force-stops a PID and lacks a retained-process
// handshake. Keep this automatic endpoint unavailable until that cutover is
// qualified; an acknowledgement must not imply a safe replacement was started.
app.post('/api/admin/restart', (req, res) => {
  return res.status(501).json({ ok:false, restarting:false, code:'RESTART_REQUIRES_COORDINATED_CUTOVER',
    error:'Automatic restart is unavailable. Let active work finish, then use a coordinated stop/start.',
    platform:process.platform });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  if (admissionClosed) { ws.close(1001, 'bridge shutting down'); return; }
  // Same DNS-rebinding guard as the HTTP middleware, applied before the URL
  // parse: a rebound page's socket really is loopback and only its Host names
  // the attacker. Parsing an arbitrary Host into the base URL also throws for a
  // malformed value, and a throw in this event handler costs the whole bridge.
  const host = String(req.headers.host || '').toLowerCase();
  if (host && !ALLOWED_HOSTS.has(host)) {
    ws.close(1008, 'unauthorized');
    return;
  }
  const url = new URL(req.url, `http://${host || `${HOST}:${PORT}`}`);
  const origin = req.headers.origin;
  const token = url.searchParams.get('token');
  if ((origin && !ALLOWED_ORIGINS.has(origin)) || !tokenMatches(token)) {
    ws.send(JSON.stringify({ type: 'error', error: 'bridge capability token required' }));
    ws.close(1008, 'unauthorized');
    return;
  }
  const id = url.searchParams.get('session');
  const session = sessions.get(id);
  if (!session) {
    ws.send(JSON.stringify({ type: 'error', error: 'session not found' }));
    ws.close();
    return;
  }
  session.attach(ws);
  ws.on('message', (raw) => {
    if (admissionClosed) { ws.close(1001, 'bridge shutting down'); return; }
    try {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'input') {
        const result = session.write(msg.data ?? '', msg.mode || 'keystrokes');
        session._sendTo(ws, JSON.stringify({ type: 'input_status', ...result }));
      }
      else if (msg.type === 'resize') session.resize(msg.cols || 120, msg.rows || 30);
    } catch {}
  });
  ws.on('close', () => session.detach(ws));
});

// ---- Remote MCP endpoint (connector transport) --------------------------
// Off unless RELAYBRIDGE_REMOTE_MCP=1. Reuses the stdio adapter's buildServer()
// so both transports always expose the same tools, minus the terminal/exec
// tools which are never remotely reachable. See docs/CONNECTOR.md.
// mcp/server.mjs is ESM. Its import starts with the other repo-local runtime
// modules near the top of this file, then startup awaits that cached promise
// before the final identity check. The route still mounts after this terminal
// error handler, so it keeps its own bounded try/catch.
const { mountRemoteMcp } = require('./lib/remote-mcp');
let remoteMcpStatus = { enabled: false, reason: 'initializing' };
function configureRemoteMcp(mcpModule) {
  try {
    remoteMcpStatus = mountRemoteMcp(app, {
      token: CAPABILITY_TOKEN,
      wrapHandler: trackedHandler,
      wrapCallback: trackedMcpCallback,
      buildServer: () => mcpModule.buildServer(),
      log: (m) => console.log(m),
    });
  } catch (err) {
    remoteMcpStatus = { enabled: false, reason: err.message };
  }
}
app.get('/api/remote-mcp/status', (req, res) => res.json(remoteMcpStatus));

// Terminal error handler. Without one, Express's finalhandler answers with
// err.stack whenever NODE_ENV is unset — and express.json() runs ahead of the
// /api token gate, so an UNAUTHENTICATED malformed body returned the absolute
// checkout path, the Node version and the whole dependency layout in an HTML
// 400. Log the stack locally, and answer with the message only when the error
// marks itself safe to expose (body-parser's 400s do; a thrown handler bug
// does not). Registered last because Express only reaches an error handler
// that sits after the layer that failed; the remote-MCP route is mounted
// asynchronously after this point and carries its own try/catch. The unused
// 4th parameter is load-bearing: arity is how Express recognizes this as an
// error handler rather than ordinary middleware.
app.use((err, req, res, next) => {
  console.error('[RelayBridge] request failed: ' + (err && err.stack ? err.stack : err));
  if (res.headersSent) return next(err);
  const status = Number(err && (err.status || err.statusCode)) || 500;
  res.status(status >= 400 && status <= 599 ? status : 500)
    .json({ error: err && err.expose && err.message ? err.message : 'request failed' });
});

function startupIdentityMatches(initial, current) {
  return initial.version === current.version
    && initial.buildId === current.buildId
    && initial.ready === current.ready
    && initial.source === current.source
    && initial.reason === current.reason;
}

async function startBridgeListener() {
  const ownership = ownedExecutionBackend.status();
  if (ownership.active) {
    await ownedExecutionBackend.initialize(await qualifyOwnedHost({ dataDir: DATA_DIR }));
  } else await ownedExecutionBackend.restoreAndRollForward();
  // Await every repo-local ESM module that a REST handler or the remote MCP
  // surface can use. All CJS requires above have already run synchronously.
  // After the check below, request handling may read runtime configuration and
  // static assets, but it must not invoke another local module loader.
  const [, mcpModule] = await Promise.all([
    ROUTER_MODULE_PROMISE,
    MCP_SERVER_MODULE_PROMISE,
  ]);
  configureRemoteMcp(mcpModule);

  const currentIdentity = loadBuildIdentity(ROOT);
  const launchIdentityMatches = !LAUNCH_EXPECTED_BUILD_ID
    || (currentIdentity.ready && currentIdentity.buildId === LAUNCH_EXPECTED_BUILD_ID);
  if (!startupIdentityMatches(BRIDGE_BUILD_IDENTITY, currentIdentity)
      || (BRIDGE_BUILD_IDENTITY.ready
        && (!currentIdentity.ready || currentIdentity.buildId !== BRIDGE_BUILD_ID))
      || !launchIdentityMatches) {
    throw new Error('RelayBridge source changed while runtime modules were loading; refusing to listen');
  }

  taskQueue.resume();
  server.listen(PORT, HOST, () => {
  console.log(`[RelayBridge] listening on http://${HOST}:${PORT}`);
  console.log(`[RelayBridge] open the URL above in Chrome.`);
  console.log(`[RelayBridge] full permissions: ${state.fullPermissions ? 'ON' : 'off'} (toggle in UI)`);
  // Model discovery runs after listen and never blocks it.
  loadCachedRegistry();
  const modelGlobals = loadConfig()._models || {};
  if (modelGlobals.discoverOnBoot !== false) {
    const maxAge = Number(modelGlobals.discoveryMaxAgeMs) > 0 ? Number(modelGlobals.discoveryMaxAgeMs) : 86400000;
    const cachedAge = modelRegistry?.generatedAt ? Date.now() - Date.parse(modelRegistry.generatedAt) : Infinity;
    if (!(cachedAge < maxAge)) {
      discoverModels().catch((err) => console.warn('[RelayBridge] model discovery failed: ' + err.message));
    } else {
      console.log(`[RelayBridge] model registry loaded from cache (${Math.round(cachedAge / 3600000)}h old)`);
    }
  }
  // Optional readiness warm-up, OFF by default.
  //
  // Why it exists: the router penalises a seat it knows is down by -10000, but
  // readinessFor() yields null when nothing has been probed yet, and null is
  // neutral — so on a bridge nobody has opened the dashboard against, a dead
  // seat is fully selectable. That is the normal case for a headless / MCP-only
  // deployment, which is exactly where a silent route to a dead provider is
  // hardest to notice.
  //
  // Why it is not the default: a readiness sweep spawns one process per
  // provider (the same reason /api/auth/status only probes on demand), and
  // those probes occupy one-shot admission slots, so a bridge that warms on
  // boot reports a non-zero activeOneShotCount for its first seconds — the
  // metric operators watch as the canary for slot leaks. Opt in on headless
  // deployments; leave it off where a dashboard will populate readiness anyway.
  if (String(process.env.RELAYBRIDGE_WARM_DIAG || '') === '1') {
    setTimeout(() => {
      const req = http.request({
        host: HOST, port: PORT, path: '/api/diag', method: 'GET',
        headers: { 'X-RelayBridge-Token': CAPABILITY_TOKEN },
      }, (resp) => {
        resp.resume();
        resp.on('end', () => {
          const n = lastDiagnostics?.results
            ? Object.values(lastDiagnostics.results).filter((r) => r && r.ready).length
            : 0;
          if (lastDiagnostics) console.log(`[RelayBridge] readiness warmed — ${n} seat(s) ready`);
        });
      });
      req.on('error', (err) => console.warn('[RelayBridge] readiness warm-up skipped: ' + err.message));
      req.end();
    }, 250).unref();
  }
  });
}

startBridgeListener().catch((err) => {
  console.error(`[RelayBridge] startup failed before listen: ${err.message}`);
  process.exitCode = 1;
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  admissionClosed = true;
  shuttingDown = true;
  // Stop dispatch and heartbeats before terminating any worker process.
  try { taskQueue.shutdown(); } catch (error) { console.error('[RelayBridge] queue shutdown failed:', error.message); }
  try { workflowController.shutdown(); } catch (error) { console.error('[RelayBridge] workflow shutdown failed:', error.message); }
  try { ownedExecutionBackend.stopAll(); } catch (error) { console.error('[RelayBridge] owned stop remains unconfirmed:', error.code); }
  console.log('\n[RelayBridge] shutting downâ€¦');
  for (const s of sessions.values()) s.kill();
  for (const proc of activeChildren) killProcessTree(proc);
  for (const client of wss.clients) {
    try { client.close(1001, 'bridge restarting'); } catch {}
  }
  try { wss.close(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Last-resort backstop. This bridge holds every live PTY session, every
// in-flight provider run and the background task queue in one process, so a
// stray throw from an EventEmitter callback — where Express cannot catch it —
// costs far more than the bad request that triggered it. Three such paths were
// found and fixed above (/api/exec, /api/open-url, pipe-mode stdin); this
// catches the fourth nobody has found yet.
//
// Deliberately NOT a silent swallow: it logs the full stack so the defect stays
// visible and reportable, and it does not re-enter shutdown().
process.on('uncaughtException', (err) => {
  console.error('[RelayBridge] uncaught exception — staying up:', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[RelayBridge] unhandled rejection — staying up:', reason && reason.stack ? reason.stack : reason);
});
