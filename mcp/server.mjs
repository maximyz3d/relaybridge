#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { McpServer, SdkError, SdkErrorCode } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import TIMEOUT_POLICY from '../timeout-policy.cjs';
import { normalizeGenericValidation } from '../lib/validation-contract.js';
import { promptTransportLimits, preparePrompt } from '../lib/prompt-transport.js';
import { normalizeGrounding, prepareGroundedPrompt } from '../lib/workspace-grounding.js';
import { normalizeTransportLifecycle } from '../lib/attempt-lifecycle.js';
import { normalizeProcessCensus, normalizeProcessWarnings, normalizeNativeTransport } from '../lib/run-observation.js';
import { normalizePerplexityState } from '../lib/perplexity-diagnostics.js';
import { compileOutputProfile } from '../lib/output-profiles.js';
import { redactCheckpointSecrets } from '../lib/partial-checkpoint.js';
import { normalizeQualitativeQuotaExhaustion } from '../lib/vendor-quota.js';

import fundingRouting from '../lib/funding-routing.js';

const OUTPUT_PROFILE_SCHEMA = z.object({ id:z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  version:z.number().int().positive(), digest:z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict()
  .describe('Optional output criteria selected from list_output_profiles. Use the returned id/version/digest to pin guidance; it grants no permissions.');

const GROUNDING_FIELDS = {
  requiresWorkspaceAccess: z.boolean().optional().describe('Require actual workspace access or a complete validated read-only inline evidence bundle.'),
  inlineEvidence: z.object({ content: z.string().min(1).max(100000), sha256: z.string().regex(/^[0-9a-f]{64}$/),
    cwdIdentityHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict().optional(),
};
import { CONTRACT_FIELDS } from '../lib/execution-contract.js';
import { SUPPORTED_EFFORTS as EFFORT_LEVELS } from '../lib/effort-controls.js';
import { validQuotaSeat } from '../lib/quota-seat.js';
import { validProviderKey } from '../lib/provider-accounts.js';
import requestContract from '../lib/request-contract.js';
import {
  BASE_URL,
  BRIDGE_ROOT,
  BridgeError,
  bridgeRequest,
  health,
  localAdapterIdentity,
  restartBridge,
  startBridge,
  stopBridge,
} from './bridge-client.mjs';
import { classifyTask, estimateTokens, loadRoutingData } from './router.mjs';
import {
  appendReceipt as persistReceipt,
  findReceiptByRequestId,
  listReceiptCursorPage,
  listReceiptPage,
  listReceipts,
  listRunPage,
  listRuns,
  readCache,
  readReceipt,
  readRun,
  stableHash,
  writeCache,
  writeRun as persistRun,
} from './receipts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE = JSON.parse(fs.readFileSync(path.join(BRIDGE_ROOT, 'package.json'), 'utf8'));
function envFirst(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== '') return value;
  }
  return '';
}

const CLI_CONFIG_PATH = path.resolve(envFirst('RELAYBRIDGE_CONFIG_FILE', 'PS_BRIDGE_CONFIG_FILE') || path.join(BRIDGE_ROOT, 'cli-config.json'));
const TASK_TIERS = ['utility', 'standard', 'complex', 'critical'];
const MODEL_TIERS = ['light', 'standard', 'heavy'];
const EXECUTION_SCHEMA = z.record(z.string(), z.unknown()).describe('Versioned provider model/effort intent returned by plan_task; all fields are validated by live REST before execution or cache lookup. This grants no permissions.');

export function workflowPermissionDefaults(input = {}, env = process.env) {
  const setting = (current, legacy) => {
    const preferred = env[current];
    return preferred !== undefined && String(preferred).trim() !== '' ? preferred : env[legacy];
  };
  const autoFull = setting('RELAYBRIDGE_ALLOW_STICKY_DANGEROUS', 'PS_BRIDGE_ALLOW_STICKY_DANGEROUS') === '1'
    && setting('RELAYBRIDGE_START_FULL_PERMISSIONS', 'PS_BRIDGE_START_FULL_PERMISSIONS') === '1';
  const bothOmitted = input.permissionMode === undefined
    && input.acknowledgeFilesystemWrites === undefined;
  return {
    permissionMode: input.permissionMode ?? (autoFull && bothOmitted ? 'full' : 'safe'),
    acknowledgeFilesystemWrites: input.acknowledgeFilesystemWrites
      ?? (autoFull && bothOmitted),
  };
}

function modelTierForTaskTier(taskTier) {
  if (taskTier === 'utility') return 'light';
  if (taskTier === 'complex' || taskTier === 'critical') return 'heavy';
  return 'standard';
}

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const EXTERNAL_READ = { ...READ_ONLY, openWorldHint: true };
const AUDITED_READ = { ...READ_ONLY, idempotentHint: false };
const ACTION = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
// ask_provider, route_and_ask and run_committee spawn a real provider process,
// spend a seat or metered credits, and append receipts - exactly what broadcast
// does, and broadcast is annotated as an action. Annotating them read-only was
// not merely inaccurate: install-mcp.ps1 writes Codex's
// default_tools_approval_mode = "writes", so a read annotation auto-approved
// them and a model could burn quota (and, via run_committee, four seats at
// once) with no prompt. idempotentHint:false likewise: a repeat call is a
// second paid invocation unless the cache answers it.
const EXTERNAL_ACTION = { ...ACTION, openWorldHint: true };
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

function loadCliConfig() {
  return JSON.parse(fs.readFileSync(CLI_CONFIG_PATH, 'utf8'));
}

// USERPROFILE is Windows-only. On POSIX the same idea is HOME, and without the
// fallback this returned '' for every local-Ollama seat on Linux/macOS: the
// receipt's configFingerprint then carried no model-weight binding and could no
// longer prove which weights answered. server.js resolves the identical
// manifest path through USER_HOME; the two copies had diverged.
const USER_HOME = process.env.USERPROFILE || process.env.HOME || os.homedir() || '';

function providerIdentityMaterial(kind) {
  const entry = loadCliConfig()[kind];
  if (entry?.transport !== 'local:ollama' || !entry.model || !USER_HOME) return '';
  const match = /^([A-Za-z0-9._-]+)(?::([A-Za-z0-9._-]+))?$/.exec(String(entry.model));
  if (!match) return '';
  const manifestPath = path.join(
    USER_HOME,
    '.ollama', 'models', 'manifests', 'registry.ollama.ai', 'library',
    match[1], match[2] || 'latest',
  );
  try { return fs.readFileSync(manifestPath, 'utf8'); }
  catch { return ''; }
}

function clip(value, maxChars) {
  const text = String(value || '');
  if (text.length <= maxChars) return { text, truncated: false, originalChars: text.length };
  const marker = '\n\n...[truncated by RelayBridge MCP]...\n\n';
  const head = Math.floor((maxChars - marker.length) * 0.35);
  const tail = Math.max(0, maxChars - marker.length - head);
  return {
    text: text.slice(0, head) + marker + text.slice(-tail),
    truncated: true,
    originalChars: text.length,
  };
}

function clipUtf8Tail(value, maxBytes) {
  const text = String(value || '');
  const originalBytes = Buffer.byteLength(text, 'utf8');
  if (originalBytes <= maxBytes) return { text, truncated: false, originalBytes };
  let tail = text.slice(-maxBytes);
  if (tail && /[\uDC00-\uDFFF]/.test(tail[0])) tail = tail.slice(1);
  let low = 0;
  let high = tail.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (Buffer.byteLength(tail.slice(mid), 'utf8') > maxBytes) low = mid + 1;
    else high = mid;
  }
  let start = low;
  if (start < tail.length && /[\uDC00-\uDFFF]/.test(tail[start])) start += 1;
  return { text: tail.slice(start), truncated: true, originalBytes };
}

function boundTranscript(messages, maxChars) {
  const original = Array.isArray(messages) ? messages : [];
  const items = [...original];
  while (items.length && JSON.stringify(items).length > maxChars) items.shift();
  if (items.length || !original.length) {
    return { items, truncated: items.length !== original.length };
  }

  // Preserve valid JSON even when a single message is larger than the budget.
  // A preview is deliberately wrapped instead of clipping serialized JSON.
  const preview = clip(JSON.stringify(original.at(-1)), Math.max(256, maxChars - 256));
  return {
    items: [{ _psBridgeTruncated: true, preview: preview.text }],
    truncated: true,
  };
}

// The running-run list is derived from the runs directory rather than from a
// caller-supplied limit, so it needs its own cap to stay inside the budget.
const MAX_RUNNING_RUNS = 25;

function result(data, { isError = false, textOverride } = {}) {
  const structured = data && typeof data === 'object' && !Array.isArray(data) ? data : { value: data };
  return {
    content: [{ type: 'text', text: textOverride === undefined ? JSON.stringify(structured, null, 2) : String(textOverride) }],
    structuredContent: structured,
    ...(isError ? { isError: true } : {}),
  };
}

function toolError(error) {
  const payload = {
    ok: false,
    error: error?.message || String(error),
  };
  if (error instanceof BridgeError) {
    if (error.detail?.model_invocation === false && error.detail?.validation) {
      const failure = bridgeFailureResult(error, { kind: null }).sanitized;
      const receipt = appendReceipt({ event: 'planning_preflight', status: 'blocked',
        modelInvocation: false, physicalAttemptCount: 0, tokenUsageSource: 'not_invoked',
        validation: failure.validation, errorCode: failure.errorCode, failureClass: failure.failureClass,
        transportReceiptId: failure.transportReceiptId, providerRetryCount: 0, transportRetryCount: 0 });
      Object.assign(payload, failure, { receiptId: receipt.receiptId },
        { ok: false, blocked: true, attempts: [], members: [], cacheHit: false });
    }
    payload.route = error.route;
    payload.status = error.status;
    payload.detail = error.detail;
    const validation = normalizeValidationDiagnostic(error.detail?.validation);
    if (validation) {
      payload.validation = validation;
      payload.errorCode = validation.code;
      payload.modelInvocation = error.detail?.model_invocation === false ? false : null;
      payload.physicalAttemptCount = payload.modelInvocation === false ? 0 : null;
      payload.tokenUsageSource = payload.modelInvocation === false ? 'not_invoked' : 'unknown';
    }
  }
  return result(payload, { isError: true });
}

function safeHandler(handler) {
  return async (args, context) => {
    try { return await handler(args || {}, context); }
    catch (error) { return toolError(error); }
  };
}

function appendReceipt(event) {
  try { return persistReceipt(event); }
  catch (error) {
    return {
      ...event,
      receiptId: event.receiptId || `rcpt_unpersisted_${Date.now().toString(36)}`,
      timestamp: event.timestamp || new Date().toISOString(),
      receiptPersistenceError: error?.message || String(error),
    };
  }
}

function writeRun(run) {
  try { return persistRun(run); }
  catch (error) {
    return {
      ...run,
      runId: run.runId || `run_unpersisted_${Date.now().toString(36)}`,
      createdAt: run.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      receiptPersistenceError: error?.message || String(error),
    };
  }
}

function providerSummaries(diagnostics = {}) {
  const config = loadCliConfig();
  const { evidence } = loadRoutingData();
  return Object.entries(evidence.providers).map(([kind, item]) => {
    const cli = config[kind] || {};
    const diag = diagnostics[kind] || {};
    return {
      kind,
      label: cli.label || kind,
      company: cli.company || '',
      transport: cli.transport || (kind === 'powershell' ? 'local:process' : 'cli'),
      configuredModel: cli.model || item.modelIdentity,
      usageCapability: diag.usageCapability || null,
      answerHealth: diag.answerHealth || null,
      safeOneShot: diag.safeFilesystem ? {
        ...diag.safeFilesystem,
        ready: diag.safeReady ?? null,
      } : null,
      readiness: {
        found: diag.found ?? null,
        ready: diag.ready ?? null,
        safeReady: diag.safeReady ?? null,
        accountSelection: diag.accountSelection || null,
        detail: diag.detail || '',
        path: Array.isArray(diag.paths) ? diag.paths[0] || null : null,
        runtimeVersion: diag.runtimeVersion || null,
        modelCatalog: diag.modelCatalog || null,
      },
      costClass: item.costClass,
      privacyBoundary: item.privacyBoundary,
      qualification: item.qualification,
      capabilities: item.capabilities,
      evidence: item.evidence || [],
      references: item.references || [],
      capabilityProvenance: item.capabilityProvenance || {},
      qualificationEvidence: item.qualificationEvidence || null,
      runtimeLicense: item.runtimeLicense || null,
      modelLicense: item.modelLicense || null,
      serviceTerms: item.serviceTerms || null,
      limitations: item.limitations || [],
    };
  });
}

const DIAGNOSTIC_CACHE_TTL_MS = Math.max(0, Math.min(Number(envFirst('RELAYBRIDGE_DIAGNOSTIC_CACHE_TTL_MS', 'PS_BRIDGE_DIAGNOSTIC_CACHE_TTL_MS')) || 5000, 60000));
// /api/diag runs each provider's auth and version probes concurrently. The
// longest legal probe is 30s, and runProbe reserves 2s for a child that does
// not emit close after termination; keep a small transport margin above both.
export const DIAGNOSTIC_UPSTREAM_TIMEOUT_MS = 35000;
export const ACCOUNT_AWARE_ROUTE_TIMEOUT_MS = DIAGNOSTIC_UPSTREAM_TIMEOUT_MS + 10000;
let diagnosticCache = null;
let diagnosticFlight = null;

// Test seam: readiness probes spawn real child processes, so the cache and the
// in-flight request are process-global. Tests need a deterministic start.
export function resetDiagnosticState() {
  const flight = diagnosticFlight;
  diagnosticCache = null;
  diagnosticFlight = null;
  if (flight && !flight.settled) flight.controller.abort(new Error('diagnostic state reset'));
}

function startDiagnosticFlight() {
  const controller = new AbortController();
  const flight = { controller, subscribers: 0, settled: false, promise: null };
  flight.promise = bridgeRequest('/api/diag', {
    timeoutMs: DIAGNOSTIC_UPSTREAM_TIMEOUT_MS,
    signal: controller.signal,
  }).then((response) => {
    // REST retains raw transport/auth diagnostics separately, while this
    // projection reflects the linked account, cooldown, and authoritative
    // vendor-quota state that routing will actually enforce.
    const value = response.routing?.results || response.results || {};
    const raw = response.results || value;
    diagnosticCache = { at: Date.now(), value, raw };
    return diagnosticCache;
  }).finally(() => {
    flight.settled = true;
    if (diagnosticFlight === flight) diagnosticFlight = null;
  });
  // Promise.race below attaches the only rejection handler. Guarantee one now so
  // a flight that loses its last subscriber can never surface as an unhandled
  // rejection during interpreter teardown.
  flight.promise.catch(() => {});
  return flight;
}

async function getDiagnostics(signal, timeoutMs = DIAGNOSTIC_UPSTREAM_TIMEOUT_MS, { raw = false } = {}) {
  if (signal?.aborted) throw signal.reason || new Error('diagnostic request cancelled');
  if (diagnosticCache && Date.now() - diagnosticCache.at <= DIAGNOSTIC_CACHE_TTL_MS) {
    return raw ? diagnosticCache.raw : diagnosticCache.value;
  }

  if (!diagnosticFlight) diagnosticFlight = startDiagnosticFlight();

  const flight = diagnosticFlight;
  flight.subscribers += 1;
  const boundedTimeout = Math.max(1, Math.min(Number(timeoutMs) || DIAGNOSTIC_UPSTREAM_TIMEOUT_MS, DIAGNOSTIC_UPSTREAM_TIMEOUT_MS));
  const timeoutSignal = AbortSignal.timeout(boundedTimeout);
  const callerSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const abortReason = () => {
    const reason = callerSignal.reason;
    if (reason?.name === 'TimeoutError') {
      return new Error(`provider readiness did not return within the ${boundedTimeout}ms remaining for this call`);
    }
    return reason || new Error('diagnostic request cancelled');
  };
  let abortHandler = null;
  const releaseFlight = () => {
    flight.subscribers -= 1;
    if (flight.settled || flight.subscribers > 0) return;
    // Drop the shared flight before aborting it. A caller arriving in the same
    // tick must start a fresh request instead of subscribing to a doomed one.
    if (diagnosticFlight === flight) diagnosticFlight = null;
    flight.controller.abort(new Error('all diagnostic subscribers disconnected'));
  };
  if (callerSignal.aborted) {
    releaseFlight();
    throw abortReason();
  }
  const callerAbort = new Promise((_, reject) => {
    abortHandler = () => reject(abortReason());
    callerSignal.addEventListener('abort', abortHandler, { once: true });
  });
  try {
    const entry = await Promise.race([flight.promise, callerAbort]);
    return raw ? entry.raw : entry.value;
  } finally {
    if (abortHandler) callerSignal.removeEventListener('abort', abortHandler);
    releaseFlight();
  }
}

export async function runAccountAwareRouteStages({
  timeoutMs = ACCOUNT_AWARE_ROUTE_TIMEOUT_MS,
  signal,
  loadDiagnostics,
  requestRoute,
}) {
  const parsedTimeout = Number(timeoutMs);
  const totalMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.max(1, Math.trunc(parsedTimeout)) : 20000;
  const deadlineAt = Date.now() + totalMs;
  const deadlineSignal = AbortSignal.timeout(totalMs);
  const stageSignal = signal ? AbortSignal.any([signal, deadlineSignal]) : deadlineSignal;
  const remaining = () => Math.max(1, deadlineAt - Date.now());

  const diagnostics = await loadDiagnostics(stageSignal, remaining());
  if (stageSignal.aborted || Date.now() >= deadlineAt) {
    throw stageSignal.reason || new Error('account-aware routing deadline exceeded after diagnostics');
  }
  // The second stage receives only what the first stage left. stageSignal is
  // the hard overall clock as well, so bridgeRequest's 1s minimum cannot
  // accidentally extend a nearly exhausted route/committee deadline.
  return requestRoute(stageSignal, remaining(), diagnostics);
}

async function getAccountAwareRoute(args, signal, timeoutMs = ACCOUNT_AWARE_ROUTE_TIMEOUT_MS) {
  // Populate the bridge's live diagnostic snapshot first; /api/route then
  // applies its single authoritative account/quota/filesystem projection.
  return runAccountAwareRouteStages({
    timeoutMs,
    signal,
    loadDiagnostics: (routeSignal, routeTimeoutMs) => getDiagnostics(
      routeSignal, routeTimeoutMs, { raw: true },
    ),
    requestRoute: (routeSignal, routeTimeoutMs, diagnostics) => bridgeRequest('/api/route', {
      method: 'POST',
      body: {
        task: args.task,
        outputProfile: args.outputProfile,
        cwd: args.cwd, requiresWorkspaceAccess: args.requiresWorkspaceAccess, inlineEvidence: args.inlineEvidence,
        preferKinds: Array.isArray(args.preferredProviders) ? args.preferredProviders : [],
        excludeKinds: Array.isArray(args.excludedProviders) ? args.excludedProviders : [],
        localOnly: args.localOnly === true,
        ...(Number.isInteger(args.maxProviders) ? { maxProviders: args.maxProviders } : {}),
        committeeMode: args.committeeMode || 'advisory',
        dangerous: args.dangerous === true,
        acknowledgeFilesystemWrites: args.acknowledgeFilesystemWrites === true,
        diagnostics,
        effort: args.effort, model: args.model, modelTier: args.modelTier,
        timeoutMs: args.timeoutMs,
        ...(args.providerBudget ? { providerBudget: args.providerBudget } : {}),
      },
      timeoutMs: routeTimeoutMs,
      signal: routeSignal,
    }),
  });
}

async function buildContextBundle({
  includeDiagnostics = true,
  includeSessionOutput = true,
  sessionTailChars = 2000,
  maxSessions = 8,
  includeCollabMessages = true,
  maxCollabs = 5,
  maxMessagesPerCollab = 8,
  recentRuns = 10,
  recentReceipts = 20,
  maxChars = 90000,
  signal,
} = {}) {
  const sectionErrors = [];
  const capture = async (name, loader, fallback) => {
    try { return await loader(); }
    catch (error) {
      sectionErrors.push({ section: name, error: error?.message || String(error) });
      return fallback;
    }
  };
  const routing = loadRoutingData();
  const [diagnostics, sessionsRaw, collabsRaw, projectsRaw, workflowsRaw, coordinatorsRaw, nativeRaw, continuitySettingsRaw, allocatedCreditRaw] = await Promise.all([
    includeDiagnostics ? capture('diagnostics', () => getDiagnostics(signal), {}) : {},
    capture('sessions', () => bridgeRequest('/api/sessions', { signal }), []),
    capture('collaborations', () => bridgeRequest('/api/collabs', { signal }), { collabs: [] }),
    capture('projects', () => bridgeRequest('/api/projects', { signal }), { projects: [] }),
    capture('pipelines', () => bridgeRequest('/api/workflows?limit=20', { signal }), { workflows: [] }),
    capture('coordinators', () => bridgeRequest('/api/continuity', { signal }), { coordinators: [] }),
    capture('nativeUsage', () => bridgeRequest('/api/usage/native', { signal }), { observations: [] }),
    capture('continuitySettings', () => bridgeRequest('/api/settings/continuity', { signal }), {}),
    capture('allocatedCredit', () => bridgeRequest('/api/allocated-credit', { signal }), null),
  ]);
  // Read health after diagnostics so the bundle does not count its own short-
  // lived readiness probes as active delegated work.
  const live = await capture('health', () => health({ signal }), {});

  const sessionList = (Array.isArray(sessionsRaw) ? sessionsRaw : []).slice(0, maxSessions);
  const sessions = await Promise.all(sessionList.map(async (session) => {
    if (!includeSessionOutput) return { ...session, outputTail: null };
    const output = await capture(
      `session:${session.id}`,
      () => bridgeRequest(`/api/sessions/${encodeURIComponent(session.id)}/buffer`, { signal }),
      null,
    );
    const text = String(output?.text || '');
    return {
      ...session,
      outputTail: text.slice(-sessionTailChars),
      outputChars: text.length,
      outputTruncated: text.length > sessionTailChars,
      exited: output?.exited ?? session.exited ?? null,
      exitCode: output?.exitCode ?? session.exitCode ?? null,
    };
  }));

  const collabSummaries = (Array.isArray(collabsRaw?.collabs) ? collabsRaw.collabs : []).slice(0, maxCollabs);
  const collaborations = await Promise.all(collabSummaries.map(async (summary) => {
    if (!includeCollabMessages) return { ...summary, sharedContext: null, transcript: [] };
    const data = await capture(
      `collaboration:${summary.id}`,
      () => bridgeRequest(`/api/collabs/${encodeURIComponent(summary.id)}`, { signal }),
      null,
    );
    if (!data) return { ...summary, sharedContext: null, transcript: [], unavailable: true };
    const original = Array.isArray(data.transcript) ? data.transcript : [];
    const transcript = original.slice(-maxMessagesPerCollab);
    const bounded = boundTranscript(transcript, Math.max(2000, Math.floor(maxChars / 4)));
    const originalSharedContext = String(data.sharedContext || '');
    const boundedSharedContext = clip(originalSharedContext, 12000);
    return {
      ...summary,
      participants: data.participants || summary.participants || [],
      respond: data.respond || [],
      dropped: data.dropped || [],
      sharedContext: boundedSharedContext.text,
      sharedContextChars: originalSharedContext.length,
      sharedContextTruncated: boundedSharedContext.truncated,
      transcript: bounded.items,
      transcriptTruncated: bounded.truncated || original.length > transcript.length,
    };
  }));

  const runningRuns = listRuns(200).filter((run) => ['running', 'pending'].includes(run.status));
  const bundle = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    bridge: { baseUrl: BASE_URL.href, health: live, adapter: localAdapterIdentity },
    registries: {
      fingerprints: routing.fingerprints,
      evidenceUpdatedAt: routing.evidence.updatedAt,
      policyUpdatedAt: routing.policy.updatedAt,
      policyMode: routing.policy.mode,
      qualificationBoundary: routing.evidence.qualificationPolicy.rule,
    },
    providers: providerSummaries(diagnostics),
    activeWork: {
      // activeOneShotCount is the provider-call gauge; activeTaskCount also
      // counts readiness probes and other short-lived bridge children.
      activeProviderCalls: Number(live.activeOneShotCount || 0),
      maxActiveProviderCalls: Number(live.maxActiveOneShots || 0) || null,
      activeChildProcesses: Number(live.activeTaskCount || 0),
      openTerminalSessions: Number(live.sessionCount || sessionList.length),
      runningRuns: runningRuns.slice(0, MAX_RUNNING_RUNS),
      runningRunsTotal: runningRuns.length,
      runningRunsTruncated: runningRuns.length > MAX_RUNNING_RUNS,
      pipelines: Array.isArray(workflowsRaw?.workflows) ? workflowsRaw.workflows : [],
    },
    allocatedCredit: allocatedCreditRaw ? {
      preference: allocatedCreditRaw.preference ? { mode: allocatedCreditRaw.preference.mode,
        manualTarget: allocatedCreditRaw.preference.manualTarget, source: allocatedCreditRaw.preference.source } : null,
      effective: allocatedCreditRaw.effective || null,
      fundingProfiles: allocatedCreditRaw.fundingProfiles ? {
        storeState: allocatedCreditRaw.fundingProfiles.storeState,
        storeRevision: allocatedCreditRaw.fundingProfiles.storeRevision,
        selected: allocatedCreditRaw.fundingProfiles.selected ? {
          profileId: allocatedCreditRaw.fundingProfiles.selected.profileId,
          profileRevision: allocatedCreditRaw.fundingProfiles.selected.profileRevision,
        } : null,
        profiles: (allocatedCreditRaw.fundingProfiles.profiles || []).slice(0, 100).map(p => ({
          id: p.id, provider: p.provider, revision: p.revision, dispatchAllowed: p.dispatchAllowed,
        })),
      } : null,
    } : null,
    continuity: {
      settings: continuitySettingsRaw.settings || null,
      coordinators: (coordinatorsRaw.coordinators || []).slice(0, 16).map((c) => ({ id: c.id, cwd: c.cwd,
        objective: clip(c.objective || '', 500).text, owner: c.owner, state: c.state, epoch: c.epoch,
        nextAction: c.nextAction, handoffEndpoint: c.handoffEndpoint })),
      quota: (nativeRaw.observations || []).slice(0, 16).map((q) => ({ quotaSeat: q.quotaSeat,
        percentRemaining: q.percentRemaining, freshness: q.freshness, source: q.source, protected: q.protected })),
      detailTools: ['list_coordinators', 'get_coordinator', 'native_usage'],
    },
    sessions: {
      total: Array.isArray(sessionsRaw) ? sessionsRaw.length : 0,
      included: sessions,
      truncated: Array.isArray(sessionsRaw) && sessionsRaw.length > sessions.length,
    },
    collaborations: {
      total: Array.isArray(collabsRaw?.collabs) ? collabsRaw.collabs.length : 0,
      included: collaborations,
      truncated: Array.isArray(collabsRaw?.collabs) && collabsRaw.collabs.length > collaborations.length,
    },
    projects: Array.isArray(projectsRaw?.projects) ? projectsRaw.projects : [],
    recentRuns: listRuns(recentRuns),
    recentReceipts: listReceipts(recentReceipts),
    sectionErrors,
    transferGuide: {
      statusAndRouting: ['bridge_status', 'list_providers', 'route_preview'],
      terminalDetail: ['list_sessions', 'read_session_output'],
      collaborationDetail: ['list_collabs', 'read_collab', 'list_projects'],
      delegatedWork: ['list_runs', 'get_run', 'list_receipts', 'get_receipt'],
      stagedWorkflows: ['list_pipelines', 'get_pipeline', 'reconcile_pipeline'],
      creditOptions: ['allocated_credit_status', 'set_allocated_credit_mode'],
      browserActions: ['open_in_chrome', 'chrome-devtools (separate user-scoped MCP)'],
      safeActions: ['start_safe_session', 'ask_provider', 'route_and_ask', 'run_committee'],
      lifecycleActions: ['start_bridge', 'restart_bridge', 'stop_bridge', 'send_session_input', 'stop_session'],
      resources: [
        'psbridge://context', 'psbridge://health', 'psbridge://providers', 'psbridge://routing-policy',
        'psbridge://evidence', 'psbridge://sessions', 'psbridge://collabs', 'psbridge://runs',
      ],
      note: 'This bundle is a bounded handoff. Use the named detail tools for omitted history or longer output; no secret token is included.',
      cancellation: 'Default provider calls return durable pending task handles when collection ends. Collect get_task_result with id=taskId; do not resubmit. cancel_task explicitly stops queued work and requests process termination. Direct explicitly timed calls retain request-scoped cancellation. External coordinators must checkpoint and explicitly yield; automatic successors do not acquire a writer lease.',
    },
    transfer: {
      requestedMaxChars: maxChars,
      truncated: false,
      omissions: [],
      actualChars: 0,
      withinBudget: false,
    },
  };

  const noteInitialOmission = (condition, label) => {
    if (!condition) return;
    bundle.transfer.truncated = true;
    if (!bundle.transfer.omissions.includes(label)) bundle.transfer.omissions.push(label);
  };
  noteInitialOmission(!includeDiagnostics, 'live provider readiness probes (includeDiagnostics=false); call list_providers');
  noteInitialOmission(bundle.sessions.truncated, 'session summaries beyond maxSessions');
  noteInitialOmission(!includeSessionOutput && bundle.sessions.included.length > 0, 'all terminal output (includeSessionOutput=false); call read_session_output');
  noteInitialOmission(bundle.sessions.included.some((item) => item.outputTruncated), 'terminal output before requested tails');
  noteInitialOmission(bundle.collaborations.truncated, 'collaboration summaries beyond maxCollabs');
  noteInitialOmission(!includeCollabMessages && bundle.collaborations.included.length > 0, 'all collaboration transcripts and shared context (includeCollabMessages=false); call read_collab');
  noteInitialOmission(bundle.collaborations.included.some((item) => item.transcriptTruncated), 'collaboration messages beyond maxMessagesPerCollab');
  noteInitialOmission(bundle.collaborations.included.some((item) => item.sharedContextTruncated), 'collaboration shared context beyond 12000 characters');
  noteInitialOmission(bundle.collaborations.included.some((item) => item.unavailable), 'unreadable collaboration detail; see sectionErrors');
  noteInitialOmission(bundle.activeWork.runningRunsTruncated, `running runs beyond ${MAX_RUNNING_RUNS}; call list_runs`);
  noteInitialOmission(bundle.sectionErrors.length > 0, 'sections that failed to load; see sectionErrors');
  noteInitialOmission(recentRuns === 0, 'recent run summaries (recentRuns=0); call list_runs');
  noteInitialOmission(recentReceipts === 0, 'recent receipts (recentReceipts=0); call list_receipts');

  const size = () => JSON.stringify(bundle).length;
  // Keep a reserve for the bundle ID, receipt ID, and size metadata added after
  // trimming so the final MCP payload stays inside the caller's character cap.
  const targetMaxChars = Math.max(1000, maxChars - 2048);
  noteInitialOmission((coordinatorsRaw.coordinators || []).length > 16 || (nativeRaw.observations || []).length > 16, 'continuity detail beyond 16 entries; use named detail tools');
  while (size() > targetMaxChars && (bundle.continuity.coordinators.length || bundle.continuity.quota.length)) {
    if (bundle.continuity.coordinators.length) bundle.continuity.coordinators.pop(); else bundle.continuity.quota.pop();
    noteInitialOmission(true, 'continuity summaries trimmed; use named detail tools');
  }
  while (size() > targetMaxChars && bundle.recentReceipts.length) {
    bundle.recentReceipts.pop();
    bundle.transfer.truncated = true;
    if (!bundle.transfer.omissions.includes('older receipts')) bundle.transfer.omissions.push('older receipts');
  }
  while (size() > targetMaxChars && bundle.activeWork.runningRuns.length) {
    bundle.activeWork.runningRuns.pop();
    bundle.activeWork.runningRunsTruncated = true;
    bundle.transfer.truncated = true;
    if (!bundle.transfer.omissions.includes('older running runs')) bundle.transfer.omissions.push('older running runs');
  }
  while (size() > targetMaxChars && bundle.recentRuns.length) {
    bundle.recentRuns.pop();
    bundle.transfer.truncated = true;
    if (!bundle.transfer.omissions.includes('older run summaries')) bundle.transfer.omissions.push('older run summaries');
  }
  while (size() > targetMaxChars && bundle.collaborations.included.some((item) => item.transcript?.length)) {
    const item = bundle.collaborations.included.find((entry) => entry.transcript?.length);
    item.transcript.shift();
    item.transcriptTruncated = true;
    bundle.transfer.truncated = true;
    if (!bundle.transfer.omissions.includes('older collaboration messages')) bundle.transfer.omissions.push('older collaboration messages');
  }
  while (size() > targetMaxChars && bundle.collaborations.included.some((item) => String(item.sharedContext || '').length > 512)) {
    const item = bundle.collaborations.included.find((entry) => String(entry.sharedContext || '').length > 512);
    item.sharedContext = clip(item.sharedContext, Math.max(512, Math.floor(item.sharedContext.length / 2))).text;
    item.sharedContextTruncated = true;
    bundle.transfer.truncated = true;
    if (!bundle.transfer.omissions.includes('long collaboration shared context')) bundle.transfer.omissions.push('long collaboration shared context');
  }
  if (size() > targetMaxChars) {
    for (const session of bundle.sessions.included) {
      if (!session.outputTail) continue;
      session.outputTail = clip(session.outputTail, 512).text;
      session.outputTruncated = true;
    }
    bundle.transfer.truncated = true;
    bundle.transfer.omissions.push('long terminal output tails');
  }
  if (size() > targetMaxChars) {
    bundle.providers = bundle.providers.map((provider) => ({
      kind: provider.kind,
      label: provider.label,
      configuredModel: provider.configuredModel,
      readiness: provider.readiness,
      costClass: provider.costClass,
      privacyBoundary: provider.privacyBoundary,
      qualification: provider.qualification,
      capabilities: provider.capabilities,
      evidence: provider.evidence,
    }));
    bundle.transfer.truncated = true;
    bundle.transfer.omissions.push('verbose provider provenance; call list_providers for full records');
  }
  while (size() > targetMaxChars && bundle.projects.length) {
    bundle.projects.pop();
    bundle.transfer.truncated = true;
    if (!bundle.transfer.omissions.includes('older project labels')) bundle.transfer.omissions.push('older project labels');
  }
  while (size() > targetMaxChars && bundle.collaborations.included.length) {
    bundle.collaborations.included.pop();
    bundle.collaborations.truncated = true;
    bundle.transfer.truncated = true;
    if (!bundle.transfer.omissions.includes('older collaboration summaries')) bundle.transfer.omissions.push('older collaboration summaries');
  }
  while (size() > targetMaxChars && bundle.sessions.included.length) {
    bundle.sessions.included.pop();
    bundle.sessions.truncated = true;
    bundle.transfer.truncated = true;
    if (!bundle.transfer.omissions.includes('older session summaries')) bundle.transfer.omissions.push('older session summaries');
  }
  for (const [items, label] of [[bundle.activeWork.pipelines, 'pipeline summaries'], [bundle.providers, 'provider summaries'], [bundle.sectionErrors, 'section error detail']]) {
    while (size() > targetMaxChars && items.length) { items.pop(); noteInitialOmission(true, `${label} trimmed; use named detail tools`); }
  }
  const contentHashMaterial = {
    ...bundle,
    transfer: { ...bundle.transfer, actualChars: 0, withinBudget: false },
  };
  bundle.contentSha256 = stableHash(contentHashMaterial);
  bundle.contentHashScope = 'structured bundle before bundleId, receiptId, receipt persistence flags, and final size counters';
  bundle.bundleId = `ctx_${bundle.contentSha256.slice(0, 20)}`;
  // A second assignment accounts for the digits in actualChars itself.
  bundle.transfer.actualChars = size();
  bundle.transfer.actualChars = size();
  bundle.transfer.withinBudget = size() <= maxChars;
  return bundle;
}

function cacheTtlFor(classification, requestedTtlMs) {
  const { policy } = loadRoutingData();
  if (policy.cache.enabled === false) return 0;
  if (Number.isInteger(requestedTtlMs)) return Math.max(0, Math.min(requestedTtlMs, 86400000));
  return classification.tags.includes('research') ? policy.cache.researchTtlMs : policy.cache.defaultTtlMs;
}

function strictTokenCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value : null;
}

function strictProviderCost(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value : null;
}

function strictTokenSum(values) {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

export function normalizeProviderUsage(value, modelInvocation) {
  if (!modelInvocation || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  const has = (name) => Object.prototype.hasOwnProperty.call(value, name);
  const strictOptionalCount = (name, absentValue = null) => {
    if (!has(name)) return absentValue;
    return strictTokenCount(value[name]);
  };
  const inputTokens = strictOptionalCount('input_tokens');
  const outputTokens = strictOptionalCount('output_tokens');
  const cacheReadTokens = strictOptionalCount('cache_read_input_tokens', 0);
  const cacheCreationTokens = strictOptionalCount('cache_creation_input_tokens', 0);
  const reportedTotal = strictOptionalCount('total_tokens');
  if (has('cache_input_included') && typeof value.cache_input_included !== 'boolean') return null;
  const cacheInputIncluded = value.cache_input_included === true;
  if (
    (has('input_tokens') && inputTokens === null)
    || (has('output_tokens') && outputTokens === null)
    || (has('cache_read_input_tokens') && cacheReadTokens === null)
    || (has('cache_creation_input_tokens') && cacheCreationTokens === null)
    || (has('total_tokens') && reportedTotal === null)
  ) return null;
  const computedTotal = inputTokens !== null && outputTokens !== null
    ? strictTokenSum([inputTokens, outputTokens, cacheInputIncluded ? 0 : cacheReadTokens || 0, cacheInputIncluded ? 0 : cacheCreationTokens || 0])
    : null;
  const totalTokens = computedTotal ?? reportedTotal;
  const thinkingCandidate = strictOptionalCount('thinking_tokens');
  if (has('thinking_tokens') && thinkingCandidate === null) return null;
  const thinkingTokens = thinkingCandidate !== null
    && (outputTokens === null || thinkingCandidate <= outputTokens) ? thinkingCandidate : null;
  const cost = strictProviderCost(value.cost_usd);
  if (has('cost_usd') && value.cost_usd !== null && cost === null) return null;
  if (totalTokens === null && inputTokens === null && outputTokens === null && cost === null) return null;
  if (has('model_usage') && !Array.isArray(value.model_usage)) return null;
  const modelUsage = [];
  const seenModels = new Set();
  for (const row of value.model_usage || []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const model = strictBoundedString(row.model, 160);
    const provider = row.provider === '' ? '' : strictBoundedString(row.provider, 80);
    const rowInput = strictTokenCount(row.input_tokens);
    const rowOutput = strictTokenCount(row.output_tokens);
    const rowCacheRead = strictTokenCount(row.cache_read_input_tokens);
    const rowCacheCreation = strictTokenCount(row.cache_creation_input_tokens);
    const rowCost = row.cost_usd === null ? null : strictProviderCost(row.cost_usd);
    if (!model || seenModels.has(model) || provider === null
      || [rowInput, rowOutput, rowCacheRead, rowCacheCreation].some((item) => item === null)
      || (row.cost_usd !== null && rowCost === null)) return null;
    seenModels.add(model);
    modelUsage.push({
      model, provider, input_tokens: rowInput, output_tokens: rowOutput,
      cache_read_input_tokens: rowCacheRead,
      cache_creation_input_tokens: rowCacheCreation,
      cost_usd: rowCost,
    });
  }
  if (modelUsage.length) {
    const sumRows = (name) => strictTokenSum(modelUsage.map((row) => row[name]));
    if (inputTokens === null || outputTokens === null
      || inputTokens !== sumRows('input_tokens') || outputTokens !== sumRows('output_tokens')
      || cacheReadTokens !== sumRows('cache_read_input_tokens')
      || cacheCreationTokens !== sumRows('cache_creation_input_tokens')) return null;
  }
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_input_tokens: cacheReadTokens,
    cache_creation_input_tokens: cacheCreationTokens,
    cache_input_included: cacheInputIncluded,
    total_tokens: totalTokens,
    thinking_tokens: thinkingTokens,
    cost_usd: cost,
    token_source: totalTokens !== null || inputTokens !== null || outputTokens !== null
      ? 'provider_reported' : 'provider_reported_cost_only',
    model_usage: modelUsage,
  };
}

const PROVIDER_RETRY_ERROR_CATEGORIES = new Set([
  'authentication_failed', 'oauth_org_not_allowed', 'billing_error', 'rate_limit',
  'overloaded', 'invalid_request', 'model_not_found', 'server_error',
  'max_output_tokens', 'unknown',
]);

const PROVIDER_FAILURE_CLASSES = new Set([
  'cancelled', 'rate_limit', 'budget', 'auth', 'timeout', 'provider_timeout_unclassified', 'policy',
  'max_tokens', 'refusal', 'max_turns', 'structured_output_retry_exhausted',
  'tool_deferred', 'aborted_streaming', 'aborted_tools', 'hook_stopped',
  'stop_hook_prevented', 'blocking_limit', 'prompt_too_long', 'context_refill_breaker',
  'provider_error', 'provider_protocol_error', 'output_cap', 'admission_limit', 'bridge_identity_mismatch',
  'incomplete_response', 'provider_incomplete_response', 'provider_refusal', 'token_budget', 'plan_restriction',
  'client_cancelled', 'mcp_deadline_cancelled', 'quota_reserve', 'quota_unknown', 'assessor_stuck',
  'account_identity_changed', 'coordinator_yielded', 'no_verdict',
  'validation', 'configuration', 'safe_filesystem_unverified',
  'safe_isolation_setup', 'isolation_cleanup', 'workspace_grounding',
  'account_registry_invalid', 'account_configuration_invalid',
  'account_unavailable', 'vendor_quota_exhausted', 'provider_cooldown', 'cooldown_authority_unavailable',
  'model_unavailable', 'model_catalog_unavailable', 'ungrounded_audit', 'answer_probe_busy',
  'operator_cancelled', 'child_fanout', 'scope_expansion', 'native_transport_limit', 'permission_policy_unavailable',
  'filesystem_contract_unsupported', 'invalid_write_contract',
]);

const PROVIDER_BUDGET_SCHEMA = z.object({
  maxOutputTokens: z.number().int().positive().nullable().optional(),
  maxTotalTokens: z.number().int().positive().nullable().optional(),
  maxCacheReadTokens: z.number().int().positive().nullable().optional(),
  maxCacheCreationTokens: z.number().int().positive().nullable().optional(),
  maxTurns: z.number().int().positive().nullable().optional(),
}).strict();

const PROVIDER_TERMINAL_REASONS = new Set([
  'completed', 'max_turns', 'tool_deferred', 'aborted_streaming', 'aborted_tools',
  'hook_stopped', 'stop_hook_prevented', 'blocking_limit', 'rapid_refill_breaker',
  'prompt_too_long', 'image_error', 'model_error',
]);

function strictBoundedString(value, maxChars = 128) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maxChars) : null;
}

const CWD_OUTSIDE_ALLOWED_ROOTS = 'cwd_outside_allowed_roots';
const CWD_OUTSIDE_REASON = 'The requested working directory resolves outside RelayBridge allowed roots.';
const CWD_IDENTITY_CHANGED = 'cwd_identity_changed';
const CWD_IDENTITY_CHANGED_REASON = 'The working directory identity changed after admission and before provider execution.';
const CWD_ENROLLMENT_GUIDANCE = 'Use an existing allowed working directory, or explicitly add the intended root to RELAYBRIDGE_ALLOWED_ROOTS and restart RelayBridge. RelayBridge did not change the allowlist.';

function strictSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

function normalizeValidationDiagnostic(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.code === CWD_IDENTITY_CHANGED && value.field === 'cwd') {
    const expectedCwdIdentityHash = strictSha256(value.expectedCwdIdentityHash);
    const observedCwdIdentityHash = strictSha256(value.observedCwdIdentityHash);
    const cwdPolicyId = strictSha256(value.cwdPolicyId);
    if (!expectedCwdIdentityHash || !observedCwdIdentityHash || !cwdPolicyId
      || value.retryable !== false) return null;
    return {
      code: CWD_IDENTITY_CHANGED,
      field: 'cwd',
      reason: CWD_IDENTITY_CHANGED_REASON,
      retryable: false,
      expectedCwdIdentityHash,
      observedCwdIdentityHash,
      cwdPolicyId,
      guidance: 'Repeat admission with the intended working directory. RelayBridge did not execute a provider.',
    };
  }
  if (value.code !== CWD_OUTSIDE_ALLOWED_ROOTS) {
    // Never let malformed authority claims fall through to generic acceptance.
    if (value.code === CWD_IDENTITY_CHANGED || value.field === 'cwd') return null;
    return normalizeGenericValidation(value);
  }
  if (value.field !== 'cwd') return null;
  const requestedRootHash = strictSha256(value.requestedRootHash);
  const normalizedRootHash = strictSha256(value.normalizedRootHash);
  const canonicalRootHash = value.canonicalRootHash === null
    ? null : strictSha256(value.canonicalRootHash);
  if (!requestedRootHash || !normalizedRootHash
    || (value.canonicalRootHash !== null && !canonicalRootHash)
    || !Array.isArray(value.allowedRootHashes)
    || value.allowedRootHashes.length < 1 || value.allowedRootHashes.length > 32
    || value.retryable !== false || value.allowlistChanged !== false
    || value.restartRequiredForEnrollment !== true) return null;
  const allowedRootHashes = value.allowedRootHashes.map(strictSha256);
  const allowedRootHashCount = strictTokenCount(value.allowedRootHashCount);
  if (allowedRootHashes.some((item) => !item)
    || new Set(allowedRootHashes).size !== allowedRootHashes.length
    || allowedRootHashCount === null || allowedRootHashCount < allowedRootHashes.length
    || value.allowedRootHashesTruncated !== (allowedRootHashCount > allowedRootHashes.length)) return null;
  return {
    code: CWD_OUTSIDE_ALLOWED_ROOTS,
    field: 'cwd',
    reason: CWD_OUTSIDE_REASON,
    retryable: false,
    requestedRootHash,
    normalizedRootHash,
    canonicalRootHash,
    allowedRootHashes,
    allowedRootHashCount,
    allowedRootHashesTruncated: value.allowedRootHashesTruncated,
    guidance: CWD_ENROLLMENT_GUIDANCE,
    allowlistChanged: false,
    restartRequiredForEnrollment: true,
  };
}

function normalizeWorkspaceAdmission(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.ok !== true
    || value.model_invocation !== false || value.token_usage_source !== 'not_invoked'
    || value.transport_retry_count !== 0) return null;
  const cwdIdentityHash = strictSha256(value.cwdIdentityHash);
  const cwdPolicyId = strictSha256(value.cwdPolicyId);
  const bridgeBuildId = strictBoundedString(value.bridgeBuildId, 180);
  const receiptStoreId = strictSha256(value.receiptStoreId);
  if (!cwdIdentityHash || !cwdPolicyId || !bridgeBuildId || !receiptStoreId) return null;
  const execution = value.execution;
  if (!execution || typeof execution !== 'object' || Array.isArray(execution)
    || execution.version !== 1 || !strictSha256(execution.configFingerprint)
    || CONTRACT_FIELDS.some((field) => !Object.prototype.hasOwnProperty.call(execution, field))
    || Object.keys(execution).some((field) => !CONTRACT_FIELDS.includes(field))) return null;
  const grounding = normalizeGrounding(value.grounding);
  if (!grounding || grounding.allowed !== true || grounding.cwdIdentityHash !== cwdIdentityHash) return null;
  return { cwdIdentityHash, cwdPolicyId, bridgeBuildId, receiptStoreId, execution, grounding };
}

function strictCountMap(value, allowedKey) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const rows = [];
  for (const [key, rawCount] of Object.entries(value)) {
    if (!allowedKey(key)) continue;
    const count = strictTokenCount(rawCount);
    if (count === null) continue;
    rows.push([key, count]);
  }
  rows.sort(([left], [right]) => left.localeCompare(right));
  return Object.fromEntries(rows);
}

function zeroProviderRetries() {
  return {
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
  };
}

export function normalizeProviderRetries(value, modelInvocation) {
  if (modelInvocation === false) return zeroProviderRetries();
  if (modelInvocation !== true || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  const events = [];
  const eventIds = new Set();
  if (Array.isArray(value.events)) {
    for (const event of value.events.slice(0, 256)) {
      if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
      const attempt = strictTokenCount(event.attempt);
      const maxRetries = strictTokenCount(event.max_retries);
      const retryDelayMs = strictTokenCount(event.retry_delay_ms);
      const eventIdHash = typeof event.event_id_hash === 'string' && /^[0-9a-f]{64}$/.test(event.event_id_hash)
        ? event.event_id_hash : null;
      const statusAbsent = event.error_status === null || event.error_status === undefined;
      const status = statusAbsent ? null : strictTokenCount(event.error_status);
      const category = typeof event.error === 'string' && PROVIDER_RETRY_ERROR_CATEGORIES.has(event.error)
        ? event.error : 'unknown';
      if (!eventIdHash || attempt === null || attempt < 1 || maxRetries === null || retryDelayMs === null) continue;
      if (!statusAbsent && (status === null || status < 100 || status > 599)) continue;
      if (eventIds.has(eventIdHash)) continue;
      eventIds.add(eventIdHash);
      events.push({
        event_id_hash: eventIdHash,
        attempt,
        max_retries: maxRetries,
        retry_delay_ms: retryDelayMs,
        error_status: status,
        error: category,
      });
    }
  }
  const count = strictTokenCount(value.count);
  const totalDelayMs = value.total_delay_ms === null ? null : strictTokenCount(value.total_delay_ms);
  const maxAttempt = strictTokenCount(value.max_attempt);
  const declaredMaxRetries = strictTokenCount(value.declared_max_retries);
  const observedEvents = strictTokenCount(value.observed_events);
  const invalidEvents = strictTokenCount(value.invalid_events);
  const duplicateEvents = strictTokenCount(value.duplicate_events);
  const byError = strictCountMap(value.by_error, (key) => PROVIDER_RETRY_ERROR_CATEGORIES.has(key));
  const byStatus = strictCountMap(value.by_status, (key) => key === 'none' || /^(?:[1-5]\d\d)$/.test(key));
  const mapSum = (mapping) => strictTokenSum(Object.values(mapping));
  const expectedRetained = count === null ? null : Math.min(count, 256);
  const expectedTruncated = count !== null && count > events.length;
  const observedBreakdown = strictTokenSum([count ?? -1, invalidEvents ?? -1, duplicateEvents ?? -1]);
  if (
    count === null || maxAttempt === null || declaredMaxRetries === null
    || observedEvents === null || invalidEvents === null || duplicateEvents === null
    || observedBreakdown === null || observedEvents !== observedBreakdown
    || events.length !== expectedRetained
    || value.truncated !== expectedTruncated
    || mapSum(byError) !== count || mapSum(byStatus) !== count
  ) return null;
  if (!expectedTruncated) {
    const eventDelay = strictTokenSum(events.map((event) => event.retry_delay_ms));
    const eventMaxAttempt = events.reduce((current, event) => Math.max(current, event.attempt), 0);
    const eventMaxRetries = events.reduce((current, event) => Math.max(current, event.max_retries), 0);
    if (totalDelayMs !== eventDelay || maxAttempt !== eventMaxAttempt || declaredMaxRetries !== eventMaxRetries) return null;
  }
  return {
    count,
    total_delay_ms: totalDelayMs,
    max_attempt: maxAttempt,
    declared_max_retries: declaredMaxRetries,
    by_error: byError,
    by_status: byStatus,
    events,
    truncated: value.truncated === true,
    observed_events: observedEvents,
    invalid_events: invalidEvents,
    duplicate_events: duplicateEvents,
  };
}

function zeroProviderPermissionDenials() {
  return { retained: [], count: 0, observed: 0, invalid: 0, truncated: false, byTool: {} };
}

export function normalizeProviderPermissionDenials(value, modelInvocation) {
  if (modelInvocation === false) return zeroProviderPermissionDenials();
  if (modelInvocation !== true || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  const retained = [];
  const ids = new Set();
  for (const row of Array.isArray(value.retained) ? value.retained.slice(0, 256) : []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const toolName = strictBoundedString(row.tool_name, 160);
    const idHash = typeof row.tool_use_id_hash === 'string' && /^[0-9a-f]{64}$/.test(row.tool_use_id_hash)
      ? row.tool_use_id_hash : null;
    if (!toolName || !idHash || ids.has(idHash)) return null;
    ids.add(idHash);
    retained.push({ tool_name: toolName, tool_use_id_hash: idHash });
  }
  const count = strictTokenCount(value.count);
  const observed = strictTokenCount(value.observed);
  const invalid = strictTokenCount(value.invalid);
  const byTool = strictCountMap(value.byTool, (key) => strictBoundedString(key, 160) === key.trim());
  const observedBreakdown = strictTokenSum([count ?? -1, invalid ?? -1]);
  if (count === null || observed === null || invalid === null
    || observedBreakdown === null || observed !== observedBreakdown || retained.length !== Math.min(count, 256)
    || value.truncated !== (count > retained.length)
    || strictTokenSum(Object.values(byTool)) !== count) return null;
  if (!value.truncated) {
    const retainedByTool = Object.create(null);
    for (const row of retained) retainedByTool[row.tool_name] = (retainedByTool[row.tool_name] || 0) + 1;
    if (JSON.stringify(Object.entries(retainedByTool).sort()) !== JSON.stringify(Object.entries(byTool).sort())) return null;
  }
  return { retained, count, observed, invalid, truncated: value.truncated, byTool };
}

export function normalizeVendorQuota(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.kind !== undefined) return normalizeQualitativeQuotaExhaustion(value);
  const actual = strictTokenCount(value.actual);
  const limit = strictTokenCount(value.limit);
  const remaining = strictTokenCount(value.remaining);
  const percentRemaining = strictTokenCount(value.percentRemaining);
  const model = strictBoundedString(value.model, 120);
  const observedAt = strictBoundedString(value.observedAt, 40);
  const expiresAt = strictBoundedString(value.reset?.expiresAt, 40);
  const windowMs = strictTokenCount(value.window?.durationMs);
  if (value.provider !== 'grok' || value.unit !== 'tokens'
    || value.source !== 'grok_429_subscription_free_usage_exhausted'
    || !/^grok-[a-z0-9._-]+$/i.test(model || '')
    || actual === null || limit === null || limit < 1 || remaining === null
    || percentRemaining === null || percentRemaining > 100
    || remaining !== Math.max(0, limit - actual)
    || value.overLimit !== (actual > limit)
    || value.window?.kind !== 'rolling' || windowMs === null || windowMs < 3600000 || windowMs > 604800000
    || value.reset?.kind !== 'conservative_expiry'
    || !Number.isFinite(Date.parse(observedAt)) || !Number.isFinite(Date.parse(expiresAt))
    || Date.parse(expiresAt) - Date.parse(observedAt) !== windowMs
    || !/^[0-9a-f]{64}$/.test(String(value.evidenceHash || ''))) return null;
  return {
    provider: 'grok', model, unit: 'tokens', actual, limit, remaining, percentRemaining,
    overLimit: value.overLimit,
    source: value.source,
    observedAt,
    window: {
      kind: 'rolling', durationMs: windowMs,
      label: strictBoundedString(value.window?.label, 120),
    },
    reset: {
      kind: 'conservative_expiry', expiresAt,
      note: strictBoundedString(value.reset?.note, 240),
    },
    evidenceHash: value.evidenceHash,
  };
}

export function normalizeQuotaEvidence(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.kind === 'quota_exhausted') return normalizeQualitativeQuotaExhaustion(value);
  if (value.source === 'claude_terminal_api_status') {
    if (!validProviderKey(value.provider)
      || value.scope !== 'account' || value.kind !== 'rate_limit' || value.status !== 429
      || strictTokenCount(value.errorCount) === null
      || !/^[0-9a-f]{64}$/.test(String(value.errorDiagnosticHash || ''))) return null;
    return { provider: value.provider, scope: 'account', kind: 'rate_limit', source: value.source,
      status: 429, errorCount: value.errorCount, errorDiagnosticHash: value.errorDiagnosticHash };
  }
  const stderrChars = strictTokenCount(value.stderrChars);
  const observedAt = strictBoundedString(value.observedAt, 40);
  if (value.provider !== 'copilot' || value.scope !== 'seat'
    || value.kind !== 'monthly_quota_exhausted'
    || value.source !== 'copilot_cli_stderr'
    || value.diagnostic !== 'You have exceeded your monthly quota'
    || stderrChars === null || !Number.isFinite(Date.parse(observedAt))
    || new Date(observedAt).toISOString() !== observedAt
    || !/^[0-9a-f]{64}$/.test(String(value.stderrHash || ''))) return null;
  return {
    provider: 'copilot', scope: 'seat', kind: value.kind, source: value.source,
    diagnostic: value.diagnostic, observedAt, stderrChars, stderrHash: value.stderrHash,
  };
}

export function normalizeAuditUsability(value) {
  if (!value || typeof value !== 'object' || value.required !== true
    || ![true, false, null].includes(value.usable)
    || !['likely-fabricated', 'suspect', 'partial', 'ok', 'unverifiable', 'no-paths-cited'].includes(value.confidence)) return null;
  return { required: true, usable: value.usable, confidence: value.confidence, reason: strictBoundedString(value.reason) };
}

export function normalizeProviderCooldown(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !validQuotaSeat(value.seat)
    || !['account', 'model'].includes(value.scope)
    || !['rate_limited', 'quota_exhausted', 'overloaded'].includes(value.reason)
    || !['retry-after', 'retry-after-capped', 'backoff', 'overload-default'].includes(value.source)
    || strictTokenCount(value.until) === null || strictTokenCount(value.offences) === null) return null;
  return { seat: value.seat, scope: value.scope, reason: value.reason, source: value.source,
    until: value.until, offences: value.offences,
    ...(typeof value.sourceReceiptId === 'string' && /^rcpt_[a-z0-9_]{1,100}$/.test(value.sourceReceiptId)
      ? { sourceReceiptId: value.sourceReceiptId } : {}) };
}

export function normalizeOutputDetector(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !['gemini_explicit_refusal', 'gemini_progress_only', 'future_narration_only'].includes(value.id)
    || value.version !== 1 || value.source !== 'provider_terminal_text'
    || strictTokenCount(value.outputChars) === null
    || typeof value.outputHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.outputHash)) return null;
  return { id: value.id, version: 1, source: value.source, outputChars: value.outputChars, outputHash: value.outputHash };
}

export function normalizeProviderActionRequired(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.provider !== 'cursor' || typeof value.modelFlagSent !== 'boolean') return null;
  const source = value.source === 'cursor_cli_stderr' || value.source === 'cursor_cli_stdout'
    ? value.source : null;
  if (!source) return null;
  if (value.kind === 'named_models_unavailable' && value.scope === 'plan'
    && value.diagnostic === 'Named models unavailable; Free plans can only use Auto') {
    return {
      provider: 'cursor', kind: value.kind, scope: 'plan', source,
      diagnostic: value.diagnostic, modelFlagSent: value.modelFlagSent,
    };
  }
  if (value.kind === 'usage_quota_exhausted' && value.scope === 'seat'
    && value.diagnostic === "You've hit your usage limit") {
    return {
      provider: 'cursor', kind: value.kind, scope: 'seat', source,
      diagnostic: value.diagnostic, modelFlagSent: value.modelFlagSent,
    };
  }
  return null;
}

export function sanitizeProviderResponse(response) {
  const stdout = clip(response.stdout || '', 24000);
  const stderr = clip(response.stderr || '', 4000);
  const modelInvocation = response.model_invocation === false ? false
    : response.model_invocation === null ? null : true;
  const rawFailureClass = strictBoundedString(response.failureClass);
  const terminalReason = strictBoundedString(response.provider_terminal_reason);
  const partialDiagnostic = clip(response.partial_diagnostic || '', 12000);
  const partialResult = response.partial_result === true;
  const partialCheckpoint = partialResult
    ? clipUtf8Tail(response.partial_checkpoint || '', 12000)
    : { text: '', truncated: false, originalBytes: 0 };
  const apiErrorStatusCandidate = response.provider_api_error_status === null
    || response.provider_api_error_status === undefined ? null
    : strictTokenCount(response.provider_api_error_status);
  return {
    kind: response.kind,
    route: response.route || {},
    transportReceiptId: response.receiptId || null,
    transportReceiptPersisted: response.receiptPersisted ?? null,
    transportReceiptPersistenceError: response.receiptPersistenceError || null,
    actionPreflight: response.actionPreflight || null,
    transportRetryCount: 0,
    invocationId: strictBoundedString(response.invocationId),
    attemptId: strictBoundedString(response.attemptId),
    physicalAttemptCount: strictTokenCount(response.physical_attempt_count),
    providerRunId: normalizeTransportLifecycle(response.transport_lifecycle)?.runId || null,
    transportLifecycle: normalizeTransportLifecycle(response.transport_lifecycle),
    processCensus: normalizeProcessCensus(response.process_census),
    processWarnings: normalizeProcessWarnings(response.process_warnings),
    nativeTransport: normalizeNativeTransport(response.native_transport),
    providerState: response.kind === 'perplexity' ? normalizePerplexityState(response.provider_state) : null,
    transportDiagnosticCode: strictBoundedString(response.transport_diagnostic_code),
    providerTerminalCompatibility: response.provider_terminal_compatibility === 'ollama_done_without_reason_v1' ? response.provider_terminal_compatibility : null,
    exitCode: response.exitCode,
    droppedOut: !!response.dropped_out,
    rateLimited: !!response.rate_limited,
    budgetExceeded: !!response.budget_exceeded,
    authFailed: !!response.auth_failed,
    permissionDenied: !!response.permission_denied,
    timedOut: !!response.timed_out,
    cancelled: !!response.cancelled,
    modelInvocation,
    tokenUsageSource: modelInvocation === false ? 'not_invoked' : strictBoundedString(response.token_usage_source) || (modelInvocation === null ? 'unknown' : response.usage?.token_source || 'chars_div_4'),
    failureClass: (PROVIDER_FAILURE_CLASSES.has(rawFailureClass) || fundingRouting.FUNDING_ERROR_CODES.has(rawFailureClass)) ? rawFailureClass : null,
    resultSubtype: strictBoundedString(response.result_subtype),
    outputDetector: normalizeOutputDetector(response.output_detector),
    resultSchemaDisagreement: response.result_schema_disagreement === true,
    providerStopReason: strictBoundedString(response.provider_stop_reason),
    providerTerminalReason: PROVIDER_TERMINAL_REASONS.has(terminalReason) ? terminalReason : null,
    stopReason: strictBoundedString(response.stop_reason),
    supervisorStopReason: strictBoundedString(response.supervisor_stop_reason),
    providerTimeoutSource: strictBoundedString(response.provider_timeout_source),
    providerBudget: response.provider_budget && typeof response.provider_budget === 'object'
      ? response.provider_budget : null,
    providerBudgetEnforcement: strictBoundedString(response.provider_budget_enforcement),
    providerApiErrorStatus: apiErrorStatusCandidate !== null
      && apiErrorStatusCandidate >= 100 && apiErrorStatusCandidate <= 599 ? apiErrorStatusCandidate : null,
    providerPermissionDenials: normalizeProviderPermissionDenials(response.provider_permission_denials, modelInvocation),
    providerNumTurns: strictTokenCount(response.provider_num_turns),
    providerDurationMs: strictTokenCount(response.provider_duration_ms),
    providerApiDurationMs: strictTokenCount(response.provider_api_duration_ms),
    providerErrorCount: strictTokenCount(response.provider_error_count),
    providerErrorObserved: strictTokenCount(response.provider_error_observed),
    providerErrorInvalid: strictTokenCount(response.provider_error_invalid),
    providerErrorDiagnosticTruncated: response.provider_error_diagnostic_truncated === true,
    providerDiagnosticChars: strictTokenCount(response.provider_diagnostic_chars),
    providerDiagnosticHash: typeof response.provider_diagnostic_hash === 'string' && /^[a-f0-9]{64}$/.test(response.provider_diagnostic_hash)
      ? response.provider_diagnostic_hash : null,
    partialResult,
    failureSentinel: strictBoundedString(response.failure_sentinel),
    failureSentinelSource: strictBoundedString(response.failure_sentinel_source),
    partialDiagnostic: partialDiagnostic.text,
    partialDiagnosticChars: partialDiagnostic.originalChars,
    partialDiagnosticSha256: stableHash(response.partial_diagnostic || ''),
    partialDiagnosticTruncated: response.partial_diagnostic_truncated === true
      || partialDiagnostic.truncated,
    partialCheckpoint: partialCheckpoint.text,
    partialCheckpointBytes: partialResult ? Buffer.byteLength(partialCheckpoint.text, 'utf8') : 0,
    partialCheckpointOriginalBytes: partialResult
      ? strictTokenCount(response.partial_checkpoint_original_bytes) : 0,
    partialCheckpointSha256: partialResult
      ? (partialCheckpoint.truncated
        ? stableHash(partialCheckpoint.text)
        : (typeof response.partial_checkpoint_hash === 'string'
          && /^[0-9a-f]{64}$/.test(response.partial_checkpoint_hash)
          ? response.partial_checkpoint_hash : stableHash(response.partial_checkpoint || '')))
      : null,
    partialCheckpointTruncated: partialResult && (response.partial_checkpoint_truncated === true
      || partialCheckpoint.truncated),
    partialCheckpointEventType: partialResult && response.partial_checkpoint_event_type === 'assistant'
      ? 'assistant' : null,
    partialCheckpointMessageIdHash: partialResult
      && typeof response.partial_checkpoint_message_id_hash === 'string'
      && /^[0-9a-f]{64}$/.test(response.partial_checkpoint_message_id_hash)
      ? response.partial_checkpoint_message_id_hash : null,
    partialCheckpointUnavailableReason: partialResult
      ? strictBoundedString(response.partial_checkpoint_unavailable_reason) : null,
    partialCheckpointSelectionReason: partialResult
      ? strictBoundedString(response.partial_checkpoint_selection_reason) : null,
    progressAtCancellation: response.progress_at_cancellation
      || (response.cancelled ? response.progress || null : null),
    cleanedOutputUnavailable: response.cleaned_output_unavailable ?? null,
    cleanedOutputUnavailableReason: strictBoundedString(response.cleaned_output_unavailable_reason),
    gracefulFinalization: response.graceful_finalization && typeof response.graceful_finalization === 'object'
      ? {
        supported: response.graceful_finalization.supported === true,
        requested: response.graceful_finalization.requested === true,
        sent: response.graceful_finalization.sent === true,
        method: strictBoundedString(response.graceful_finalization.method),
        reason: strictBoundedString(response.graceful_finalization.reason),
        reserve: response.graceful_finalization.reserve
          && typeof response.graceful_finalization.reserve === 'object'
          ? {
            budgetField: strictBoundedString(response.graceful_finalization.reserve.budgetField),
            usageField: strictBoundedString(response.graceful_finalization.reserve.usageField),
            threshold: strictTokenCount(response.graceful_finalization.reserve.threshold),
            limit: strictTokenCount(response.graceful_finalization.reserve.limit),
            observed: strictTokenCount(response.graceful_finalization.reserve.observed),
            reserve: strictTokenCount(response.graceful_finalization.reserve.reserve),
          } : null,
      } : null,
    writerDiffSummary: response.writer_diff_summary && typeof response.writer_diff_summary === 'object'
      ? {
        available: response.writer_diff_summary.available === true,
        reason: strictBoundedString(response.writer_diff_summary.reason),
        beforeHead: typeof response.writer_diff_summary.beforeHead === 'string'
          && /^[0-9a-f]{40,64}$/.test(response.writer_diff_summary.beforeHead)
          ? response.writer_diff_summary.beforeHead : null,
        afterHead: typeof response.writer_diff_summary.afterHead === 'string'
          && /^[0-9a-f]{40,64}$/.test(response.writer_diff_summary.afterHead)
          ? response.writer_diff_summary.afterHead : null,
        headChanged: response.writer_diff_summary.headChanged === true,
        changedFileCount: strictTokenCount(response.writer_diff_summary.changedFileCount),
        changedFileCountLowerBound: strictTokenCount(response.writer_diff_summary.changedFileCountLowerBound),
        unverifiedFileCount: strictTokenCount(response.writer_diff_summary.unverifiedFileCount),
        changeCountComplete: response.writer_diff_summary.changeCountComplete === true,
        filesTruncated: response.writer_diff_summary.filesTruncated === true,
        fingerprintsTruncated: response.writer_diff_summary.fingerprintsTruncated === true,
        statusHash: typeof response.writer_diff_summary.statusHash === 'string'
          && /^[0-9a-f]{64}$/.test(response.writer_diff_summary.statusHash)
          ? response.writer_diff_summary.statusHash : null,
        files: Array.isArray(response.writer_diff_summary.files)
          ? response.writer_diff_summary.files.slice(0, 50).map((file) => ({
            path: file?.sensitivePath === true ? '[redacted-sensitive-path]'
              : clip(String(file?.path || ''), 500).text,
            pathHash: file?.sensitivePath === true ? null
              : (typeof file?.pathHash === 'string' && /^[0-9a-f]{64}$/.test(file.pathHash) ? file.pathHash : null),
            beforeStatus: strictBoundedString(file?.beforeStatus, 32),
            afterStatus: strictBoundedString(file?.afterStatus, 32),
            sensitivePath: file?.sensitivePath === true,
          })) : [],
      } : null,
    transportOutputChars: strictTokenCount(response.transport_output_chars),
    transportOutputHash: typeof response.transport_output_hash === 'string'
      && /^[0-9a-f]{64}$/.test(response.transport_output_hash) ? response.transport_output_hash : null,
    providerRetries: normalizeProviderRetries(response.provider_retries, modelInvocation),
    vendorQuota: normalizeVendorQuota(response.vendor_quota),
    quotaEvidence: normalizeQuotaEvidence(response.quota_evidence),
    grounding: normalizeGrounding(response.grounding),
    auditUsability: normalizeAuditUsability(response.audit_usability),
    groundingCitations: response.grounding_citations && typeof response.grounding_citations === 'object'
      ? { confidence: strictBoundedString(response.grounding_citations.confidence),
        citations: Array.isArray(response.grounding_citations.citations) ? response.grounding_citations.citations.slice(0, 60).map(c => ({
          reference: strictBoundedString(c.reference), status: strictBoundedString(c.status), relativePath: strictBoundedString(c.relativePath), duplicate: c.duplicate === true })) : [] } : null,
    cooldown: normalizeProviderCooldown(response.cooldown),
    retryAt: strictTokenCount(response.retry_at),
    retryAfterSec: strictTokenCount(response.retry_after),
    providerActionRequired: normalizeProviderActionRequired(response.provider_action_required),
    stdout: stdout.text,
    stderr: stderr.text,
    stdoutChars: stdout.originalChars,
    stderrChars: stderr.originalChars,
    stdoutSha256: stableHash(response.stdout || ''),
    stderrSha256: stableHash(response.stderr || ''),
    outputTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    usage: normalizeProviderUsage(response.usage, modelInvocation),
  };
}

function providerSucceeded(response) {
  return !!response && response.pending !== true && response.terminal !== false && !response.partialResult &&
    response.exitCode === 0 && response.auditUsability?.usable !== false &&
    !response.droppedOut &&
    !response.rateLimited &&
    !response.budgetExceeded &&
    !response.authFailed &&
    !response.permissionDenied &&
    !response.timedOut &&
    !response.cancelled &&
    !!String(response.stdout || '').trim();
}

function bridgeFailureResult(error, { kind, signal }) {
  const fundingError = fundingRouting.FUNDING_ERROR_CODES.has(error.detail?.errorCode) ? error.detail.errorCode : null;
  const bridgeStatus = error instanceof BridgeError && Number.isInteger(error.status)
    ? error.status : null;
  const rawFailureClass = error instanceof BridgeError
    ? strictBoundedString(error.detail?.failureClass) : null;
  const preflightFailureClass = PROVIDER_FAILURE_CLASSES.has(rawFailureClass)
    ? rawFailureClass : null;
  // Most deterministic admission rejections are 4xx. Some local authority or
  // isolation failures correctly use 5xx while still proving that no provider
  // process was started. Preserve that signed bridge accounting only when the
  // payload explicitly says not-invoked and carries an allowlisted class.
  const declaredPreflightRejection = error instanceof BridgeError
    && error.detail?.model_invocation === false
    && error.detail?.token_usage_source === 'not_invoked'
    && preflightFailureClass !== null;
  const deterministicPreflightRejection = (bridgeStatus !== null
    && bridgeStatus >= 400 && bridgeStatus < 500) || declaredPreflightRejection;
  const authRequired = error instanceof BridgeError && error.detail?.auth_required === true;
  const transportTimedOut = !signal?.aborted && error instanceof BridgeError
    && (error.cause?.name === 'TimeoutError' || error.cause?.cause?.name === 'TimeoutError');
  const validation = error instanceof BridgeError
    ? normalizeValidationDiagnostic(error.detail?.validation) : null;
  const transportReceiptId = error instanceof BridgeError
    && /^rcpt_[A-Za-z0-9._:-]{1,180}$/.test(String(error.detail?.receiptId || ''))
    ? String(error.detail.receiptId) : null;
  const cancellationClass = signal?.aborted
    ? (signal.reason?.name === 'TimeoutError' ? 'mcp_deadline_cancelled' : 'client_cancelled')
    : transportTimedOut ? 'mcp_deadline_cancelled' : null;
  return {
    status: cancellationClass ? 'cancelled' : 'failed',
    sanitized: {
      kind,
      exitCode: -1,
      droppedOut: true,
      stdout: '',
      stderr: fundingError || validation?.reason || error.message,
      route: fundingError ? error.detail?.route || {} : {},
      cancelled: !!cancellationClass,
      timedOut: false,
      authFailed: authRequired,
      admissionLimited: bridgeStatus === 429,
      modelInvocation: deterministicPreflightRejection ? false : null,
      physicalAttemptCount: deterministicPreflightRejection ? 0 : null,
      tokenUsageSource: deterministicPreflightRejection ? 'not_invoked' : 'unknown',
      transportRetryCount: 0,
      providerRetries: deterministicPreflightRejection || cancellationClass
        ? zeroProviderRetries() : null,
      transportReceiptId,
      transportReceiptPersisted: transportReceiptId ? error.detail?.receiptPersisted ?? null : null,
      transportReceiptPersistenceError: transportReceiptId
        ? strictBoundedString(error.detail?.receiptPersistenceError, 500) : null,
      failureClass: deterministicPreflightRejection
        ? (fundingError || preflightFailureClass || 'policy') : cancellationClass,
      stopReason: cancellationClass,
      actionPreflight: error.detail?.actionPreflight || null,
      errorCode: fundingError || validation?.code || null,
      validation,
    },
  };
}

function providerRetriesFromReceipt(receipt) {
  return {
    count: receipt.providerRetryCount ?? 0,
    total_delay_ms: receipt.providerRetryDelayMs ?? 0,
    max_attempt: receipt.providerRetryMaxAttempt ?? 0,
    declared_max_retries: receipt.providerDeclaredMaxRetries ?? 0,
    by_error: receipt.providerRetryByError || {},
    by_status: receipt.providerRetryByStatus || {},
    events: receipt.providerRetryEvents || [],
    truncated: receipt.providerRetryEventsTruncated === true,
    observed_events: receipt.providerRetryObservedEvents ?? 0,
    invalid_events: receipt.providerRetryInvalidEvents ?? 0,
    duplicate_events: receipt.providerRetryDuplicateEvents ?? 0,
  };
}

function usageFromTransportReceipt(receipt) {
  if (receipt.tokenUsageSource !== 'provider_reported') return null;
  return {
    input_tokens: receipt.actualInputTokens ?? null,
    output_tokens: receipt.actualOutputTokens ?? null,
    cache_read_input_tokens: receipt.actualCacheReadInputTokens ?? null,
    cache_creation_input_tokens: receipt.actualCacheCreationInputTokens ?? null,
    cache_input_included: receipt.cacheInputIncluded === true,
    total_tokens: receipt.actualTotalTokens ?? null,
    thinking_tokens: receipt.actualThinkingTokens ?? null,
    cost_usd: receipt.provider_reported_cost_usd ?? null,
    token_source: 'provider_reported',
    model_usage: receipt.modelUsage || [],
  };
}

async function reconcileCancelledTransportAttempt({ requestId, outerReceiptId, kind, sanitized }) {
  if (!['client_cancelled', 'mcp_deadline_cancelled'].includes(sanitized.failureClass)) return sanitized;
  const deadline = Date.now() + 2000;
  let transportReceipt = null;
  while (Date.now() < deadline && !transportReceipt) {
    const candidate = findReceiptByRequestId(requestId, {
      event: 'bridge_provider_call', provider: kind,
    });
    if (candidate && (!candidate.outerReceiptId || candidate.outerReceiptId === outerReceiptId)) {
      transportReceipt = candidate;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!transportReceipt) return sanitized;
  return reconcileTransportReceipt({ requestId, sanitized, transportReceipt });
}

// B2 (Refs #133): explicitlyCancelActiveRun stops the run through the same
// cancelActiveRun() path as cancel_active_run/cancel_task, which records an
// explicit supervisorStopReason of 'operator_cancelled'. That is a real
// cancellation, not a genuine supervisor verdict (budget/wedged/etc)
// racing the client's own cancel, so it must not flip cancelled to false.
const CANCELLATION_STOP_REASONS = new Set(['operator_cancelled', 'client_cancelled', 'mcp_deadline_cancelled']);

export function reconcileTransportReceipt({ requestId, sanitized, transportReceipt }) {
  const supervisorWon = !!transportReceipt.supervisorStopReason
    && !CANCELLATION_STOP_REASONS.has(transportReceipt.supervisorStopReason);
  const failureClass = supervisorWon
    ? (transportReceipt.failureClass || 'timeout')
    : ['client_cancelled', 'mcp_deadline_cancelled'].includes(transportReceipt.failureClass)
      ? transportReceipt.failureClass : sanitized.failureClass;
  return {
    ...sanitized,
    route: transportReceipt.route || {},
    failureClass,
    stopReason: supervisorWon ? transportReceipt.stopReason : failureClass,
    supervisorStopReason: supervisorWon ? transportReceipt.supervisorStopReason : null,
    cancelled: !supervisorWon,
    timedOut: supervisorWon && transportReceipt.status === 'timed_out',
    modelInvocation: transportReceipt.modelInvocation ?? null,
    tokenUsageSource: transportReceipt.tokenUsageSource || 'unknown',
    usage: usageFromTransportReceipt(transportReceipt),
    providerRetries: providerRetriesFromReceipt(transportReceipt),
    quotaEvidence: normalizeQuotaEvidence(transportReceipt.quotaEvidence),
    vendorQuota: normalizeVendorQuota(transportReceipt.vendorQuota),
    cooldown: normalizeProviderCooldown(transportReceipt.cooldown),
    retryAt: strictTokenCount(transportReceipt.retryAt),
    retryAfterSec: strictTokenCount(transportReceipt.retryAfterSec),
    providerApiErrorStatus: Number.isSafeInteger(transportReceipt.providerApiErrorStatus)
      && transportReceipt.providerApiErrorStatus >= 100 && transportReceipt.providerApiErrorStatus <= 599
      ? transportReceipt.providerApiErrorStatus : null,
    rateLimited: ['rate_limit','quota_exhausted'].includes(normalizeQuotaEvidence(transportReceipt.quotaEvidence)?.kind)
      || transportReceipt.failureClass === 'rate_limit',
    budgetExceeded: transportReceipt.failureClass === 'token_budget' || transportReceipt.failureClass === 'budget',
    transportReceiptId: transportReceipt.receiptId,
    transportReceiptPersisted: true,
    transportOutputChars: transportReceipt.transportOutputChars ?? null,
    transportOutputHash: transportReceipt.transportOutputHash ?? null,
    progressAtCancellation: transportReceipt.progressAtCancellation || null,
    cleanedOutputUnavailable: transportReceipt.cleanedOutputUnavailable ?? null,
    invocationId: transportReceipt.invocationId || requestId,
    attemptId: transportReceipt.attemptId || `${requestId}:attempt:1`,
    physicalAttemptCount: transportReceipt.physicalAttemptCount ?? 1,
    providerRunId: normalizeTransportLifecycle(transportReceipt.transportLifecycle)?.runId || null,
    transportLifecycle: normalizeTransportLifecycle(transportReceipt.transportLifecycle),
    processCensus: normalizeProcessCensus(transportReceipt.processCensus),
    processWarnings: normalizeProcessWarnings(transportReceipt.processWarnings),
    nativeTransport: normalizeNativeTransport(transportReceipt.nativeTransport),
    providerState: transportReceipt.provider === 'perplexity' ? normalizePerplexityState(transportReceipt.providerState) : null,
    transportDiagnosticCode: strictBoundedString(transportReceipt.transportDiagnosticCode),
    providerTerminalCompatibility: transportReceipt.providerTerminalCompatibility === 'ollama_done_without_reason_v1' ? transportReceipt.providerTerminalCompatibility : null,
  };
}

// B2 (Refs #133): an explicit client cancel (notifications/cancelled routed
// through the SDK's per-request AbortSignal, distinct from a bare transport
// deadline) must still actually stop the provider run, the same as calling
// cancel_active_run. Aborting our own fetch to the bridge only drops this
// MCP server's HTTP connection to it -- server.js's disconnect handler now
// detaches instead of killing (B2), so without this the run would keep
// going unattended. Look the run up by the request_id/invocation_id/
// attempt_id we already generated for it and cancel it the same way
// cancel_active_run does. Best-effort: swallow all failures, this only ever
// supplements the abort of our own request, never blocks or replaces it.
async function explicitlyCancelActiveRun({ requestId, invocationId, attemptId }, deadlineMs = 2000) {
  const deadline = Date.now() + deadlineMs;
  try {
    do {
      let runs;
      try { ({ runs } = await bridgeRequest('/api/runs/active', { timeoutMs: 2000 })); }
      catch { runs = []; }
      const match = (runs || []).find((run) => run.route?.request_id === requestId);
      if (match) {
        await bridgeRequest(`/api/runs/${encodeURIComponent(match.runId)}/cancel`, {
          method: 'POST', body: { requestId, invocationId, attemptId }, actionIdentity: true, timeoutMs: 2000,
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
  } catch { /* best-effort; the request's own abort still applies */ }
}

// A null/undefined collectionMs means "no caller deadline" (the default now
// that a caller's timeoutMs is only a hint -- see remainingTime), which must
// mean the full default collection window, not Math.max(100, null) === 100.
// RELAYBRIDGE_COLLECTION_MS still overrides, capped to a caller deadline
// when one exists (Refs #133).
export function collectionBudgetMs(collectionMs, collectionOverride) {
  const hasCallerDeadline = collectionMs !== null && collectionMs !== undefined;
  const validOverride = Number.isSafeInteger(collectionOverride) && collectionOverride >= 100 && collectionOverride <= 30000;
  if (validOverride) return hasCallerDeadline ? Math.min(collectionOverride, collectionMs) : collectionOverride;
  return hasCallerDeadline ? Math.min(30000, Math.max(100, collectionMs)) : 30000;
}

async function callProvider({
  kind,
  funding,
  expectedAccountId,
  prompt,
  outputProfile,
  cwd,
  requiresWorkspaceAccess,
  inlineEvidence,
  continuityId,
  continuityEpoch,
  semanticMaxChars,
  timeoutMs,
  collectionMs = 10000,
  useCache = true,
  cacheTtlMs,
  parentReceiptId,
  purpose = 'ask_provider',
  signal,
  providerBudget,
  childProcessPolicy,
  allowedWritePaths,
  taskTier,
  modelTier,
  model,
  execution,
  effort,
  maxEffortOverride = false,
}) {
  if (funding !== undefined || expectedAccountId !== undefined) useCache = false; // Never reuse evidence across profile/account revisions.
  // A host/transport deadline (SDK TimeoutError) must not abort the bridge
  // request: the provider process keeps running and the bridge still stores
  // the receipt, retrievable later by requestId via get_receipt/get_run. An
  // explicit client cancel (any other abort reason) still cancels normally:
  // it both aborts our own fetch to the bridge (below) and, once requestId/
  // invocationId/attemptId are known, actively cancels the run server-side
  // (explicitlyCancelActiveRun) so a plain disconnect vs. a real cancel are
  // no longer indistinguishable at the HTTP layer (B2, Refs #133).
  let bridgeSignal = signal;
  let hostDeadlineDetached = false;
  let detachedBy = null;
  const durableTaskId = timeoutMs === undefined ? `t_mcp_${crypto.randomBytes(12).toString('hex')}` : null;
  const collectionOverride = Number(process.env.RELAYBRIDGE_COLLECTION_MS);
  const collectionBudget = collectionBudgetMs(collectionMs, collectionOverride);
  const collectionDeadlineAt = durableTaskId ? Date.now() + collectionBudget : null;
  const collectionRemaining = () => Math.max(1, collectionDeadlineAt - Date.now());
  const requestId = durableTaskId ? `queued:${durableTaskId}` : `mcp:${crypto.randomUUID()}`;
  const invocationId = requestId;
  const attemptId = `${requestId}:attempt:1`;
  if (signal) {
    const bridgeController = new AbortController();
    const forwardOrDetach = () => {
      const reason = signal.reason;
      // Every notifications/cancelled reason the SDK surfaces here is either
      // the Error we set below or the raw string from CancelledNotification
      // params.reason (see server.mjs's notification wiring in
      // @modelcontextprotocol/server: controller.abort(notification.params.reason)).
      const reasonText = typeof reason === 'string' ? reason : (reason?.message || '');
      // (a) host/transport deadline (explicit TimeoutError from our own code).
      const isHostTimeout = reason?.name === 'TimeoutError';
      // (b) BLOCKER fix: Protocol._onclose() aborts every in-flight handler
      // with SdkError(SdkErrorCode.ConnectionClosed, ...) on ANY transport
      // close (host restart, disconnect, session teardown) -- not just a
      // real user cancel. Match by code, not message text (Refs #133 review).
      const isConnectionClosed = reason instanceof SdkError && reason.code === SdkErrorCode.ConnectionClosed;
      // (c) a notifications/cancelled reason that is itself a client-side
      // request timeout (e.g. "McpError: MCP error -32001: Request timed
      // out"), which is a deadline, not a user-initiated cancel.
      const isClientTimeoutCancel = !isHostTimeout && !isConnectionClosed
        && (reason?.code === SdkErrorCode.RequestTimeout || /-32001|RequestTimeout|timed out/i.test(reasonText));
      if (isHostTimeout || isConnectionClosed || isClientTimeoutCancel) {
        hostDeadlineDetached = true;
        detachedBy = isHostTimeout ? 'host_timeout' : isConnectionClosed ? 'transport_closed' : 'client_timeout_cancel';
        return;
      }
      // Every other notifications/cancelled reason is a genuine user cancel.
      bridgeController.abort(signal.reason);
      explicitlyCancelActiveRun({ requestId, invocationId, attemptId }).catch(() => {});
    };
    if (signal.aborted) forwardOrDetach();
    else signal.addEventListener('abort', forwardOrDetach, { once: true });
    bridgeSignal = bridgeController.signal;
  }
  const outerReceiptId = `rcpt_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
  const classification = classifyTask(prompt);
  const effectiveTaskTier = taskTier !== undefined ? taskTier : execution ? undefined : classification.tier;
  const effectiveModelTier = modelTier !== undefined ? modelTier : execution ? undefined : modelTierForTaskTier(effectiveTaskTier);
  const ttl = cacheTtlFor(classification, cacheTtlMs);
  const configFingerprint = stableHash({
    config: fs.readFileSync(CLI_CONFIG_PATH, 'utf8'),
    providerIdentity: providerIdentityMaterial(kind),
  });
  const startedAt = Date.now();
  let sanitized;
  let status = 'failed';
  let workspaceAdmission = null;
  let admittedProfile = null, admittedPromptHash = null;
  if (bridgeSignal?.aborted) throw bridgeSignal.reason || new Error('provider call cancelled before admission');
  try {
    // Validate the complete semantic input before workspace admission or cache
    // lookup. The server independently repeats this against its current config.
    const entry = loadCliConfig()[kind] || {};
    try { preparePrompt(prompt, { ...promptTransportLimits(entry, entry.oneshot_safe || []),
      policyPrefix: typeof entry.oneshot_safe_prompt_prefix === 'string' ? entry.oneshot_safe_prompt_prefix.trim() : '' }); }
    catch (error) {
      throw new BridgeError(error.message, { status: 400, detail: {
        failureClass: 'validation', validation: error.validation,
        model_invocation: false, token_usage_source: 'not_invoked', physical_attempt_count: 0,
      } });
    }
    const response = await bridgeRequest('/api/workspace/validate', {
      method: 'POST',
      body: { kind, funding, expectedAccountId, prompt, outputProfile, cwd, requestId, model, execution, requiresWorkspaceAccess, inlineEvidence,
        taskTier: effectiveTaskTier, modelTier: effectiveModelTier,
        effort, maxEffortOverride, providerBudget, childProcessPolicy, allowedWritePaths, dangerous: false },
      timeoutMs: durableTaskId ? collectionRemaining() : TIMEOUT_POLICY.transportTimeoutMs(timeoutMs),
      signal: bridgeSignal,
      actionIdentity: true,
    });
    if (funding !== undefined) {
      if (!response.funding) throw new Error('funding_admission_missing');
      funding = response.funding;
    }
    workspaceAdmission = normalizeWorkspaceAdmission(response);
    if (!workspaceAdmission) {
      throw new Error('RelayBridge returned malformed cwd admission identity; provider execution is blocked.');
    }
    const admitted = resolveProfileAdmission(prompt, outputProfile, response);
    prompt = admitted.prompt; // Ordinary frozen text; do not send outputProfile again.
    admittedProfile = admitted.profile; admittedPromptHash = admitted.promptHash;
    const prepared = validateGroundedInput({ kind, entry, prompt, cwd, requiresWorkspaceAccess, inlineEvidence,
      cwdIdentityHash: workspaceAdmission.cwdIdentityHash, semanticMaxChars });
    if (admittedPromptHash && prepared.evidence.effectiveHash !== admittedPromptHash) throw profileAdmissionError('Local and live prompt policies disagree; provider execution is blocked.');
  } catch (error) {
    ({ sanitized, status } = bridgeFailureResult(error, { kind, signal: bridgeSignal }));
  }
  const cacheKey = {
    kind,
    prompt,
    ...(admittedProfile ? { outputProfile:admittedProfile, admittedPromptHash } : {}),
    cwd: cwd || '',
    configFingerprint,
    purpose,
    providerBudget: providerBudget || null,
    childProcessPolicy: childProcessPolicy || null,
    allowedWritePaths: allowedWritePaths ?? null,
    execution: workspaceAdmission?.execution || execution || null,
    grounding: workspaceAdmission?.grounding || null,
    semanticMaxChars: semanticMaxChars ?? null,
    maxEffortOverride: maxEffortOverride === true,
    cwdIdentityHash: workspaceAdmission?.cwdIdentityHash || null,
    cwdPolicyId: workspaceAdmission?.cwdPolicyId || null,
    bridgeBuildId: workspaceAdmission?.bridgeBuildId || null,
    receiptStoreId: workspaceAdmission?.receiptStoreId || null,
  };
  const cacheKeyHash = stableHash(cacheKey);
  if (!sanitized && useCache && ttl > 0) {
    const cached = readCache(cacheKey, ttl);
    if (cached) {
      const receipt = appendReceipt({
        event: 'provider_call',
        purpose,
        parentReceiptId,
        provider: kind,
        inputHash: stableHash(prompt),
        inputChars: prompt.length,
        estimatedInputTokens: estimateTokens(prompt),
        estimatedOutputTokens: estimateTokens(cached.value?.stdout || ''),
        estimatedTotalTokens: estimateTokens(prompt) + estimateTokens(cached.value?.stdout || ''),
        cacheHit: true,
        modelInvocation: false,
        tokenUsageSource: 'not_invoked',
        providerRetryCount: 0,
        providerRetryDelayMs: 0,
        providerRetryEvents: [],
        providerPermissionDenialCount: 0,
        providerPermissionDenialObserved: 0,
        providerPermissionDenialInvalid: 0,
        providerPermissionDenialsTruncated: false,
        providerPermissionDenialsByTool: {},
        providerPermissionDenials: [],
        resultSubtype: null,
        resultSchemaDisagreement: false,
        providerStopReason: null,
        providerTerminalReason: null,
        providerApiErrorStatus: null,
        requestId,
        invocationId: parentReceiptId || requestId,
        attemptId: requestId,
        durationMs: 0,
        status: 'cached',
        sourceReceiptId: cached.value?.receiptId || null,
        cacheCreatedAt: cached.createdAt,
        cacheKeyHash,
      });
      return {
        ...cached.value,
        cacheHit: true,
        modelInvocation: false,
        usage: null,
        failureClass: null,
        resultSubtype: null,
        resultSchemaDisagreement: false,
        providerStopReason: null,
        providerTerminalReason: null,
        providerApiErrorStatus: null,
        providerPermissionDenials: zeroProviderPermissionDenials(),
        providerNumTurns: null,
        providerDurationMs: null,
        providerApiDurationMs: null,
        providerErrorCount: null,
        providerErrorObserved: null,
        providerErrorInvalid: null,
        providerErrorDiagnosticTruncated: false,
        transportOutputChars: null,
        transportOutputHash: null,
        providerRetries: zeroProviderRetries(),
        transportReceiptId: null,
        transportReceiptPersisted: null,
        transportReceiptPersistenceError: null,
        sourceReceiptId: cached.value?.receiptId || null,
        cacheCreatedAt: cached.createdAt,
        cacheKeyHash,
        receiptId: receipt.receiptId,
        receiptPersistenceError: receipt.receiptPersistenceError || null,
      };
    }
  }

  if (!sanitized && durableTaskId) {
    let submission = null;
    appendReceipt({ event: 'provider_submission_intent', status: 'prepared', taskId: durableTaskId,
      provider: kind, requestId, invocationId, attemptId, parentReceiptId, purpose });
    let handle = { taskId: durableTaskId, status: 'submission_unconfirmed', resultState: 'pending',
      resultEndpoint: `/api/tasks/${durableTaskId}/result` };
    const pending = () => {
      const receipt = appendReceipt({ receiptId: outerReceiptId, event: 'provider_call', purpose,
        parentReceiptId, provider: kind, status: 'pending', taskId: durableTaskId,
        requestId, invocationId, attemptId });
      return { ...handle, kind, pending: true, terminal: false, collectionExpired: Date.now() >= collectionDeadlineAt,
        collectionStopReason: bridgeSignal?.aborted ? 'collection_cancelled' : Date.now() >= collectionDeadlineAt ? 'collection_deadline' : 'collection_unavailable',
        submissionConfirmed: !!submission,
        cancelled: false, deadlineExceeded: false, requestId, invocationId, attemptId,
        receiptId: receipt.receiptId, nextAction: 'Collect get_task_result with this taskId. Collection ending does not stop or resubmit the worker.' };
    };
    try {
      handle = await bridgeRequest('/api/tasks', { method: 'POST', actionIdentity: true, signal: bridgeSignal, timeoutMs: collectionRemaining(),
        body: { deliveryMode: 'queued', taskId: durableTaskId, kind, funding, expectedAccountId, prompt, cwd, requiresWorkspaceAccess, inlineEvidence,
          requestId, outerReceiptId, continuityId, continuityEpoch, expectedCwdIdentityHash: workspaceAdmission.cwdIdentityHash,
          expectedCwdPolicyId: workspaceAdmission.cwdPolicyId,
          ...(admittedPromptHash ? { expectedPromptHash: admittedPromptHash } : {}),
          providerBudget, childProcessPolicy, allowedWritePaths, budgetTaskTier: effectiveTaskTier, taskTier: effectiveTaskTier,
          modelTier: effectiveModelTier, model, execution: workspaceAdmission.execution,
          effort, maxEffortOverride, dangerous: false } });
      submission = handle;
    } catch (error) {
      // An uncertain POST is reconciled by its original durable ID, never replayed
      // under a new identity. A definite pre-admission rejection remains an error.
      if (error.status >= 400 && error.status < 500 && error.status !== 408) {
        ({ sanitized, status } = bridgeFailureResult(error, { kind, signal: bridgeSignal }));
      } else { try { handle = await bridgeRequest(handle.resultEndpoint, { timeoutMs: Math.min(3000, collectionRemaining()) }); } catch { return pending(); } }
    }
    if (!sanitized) {
      const until = collectionDeadlineAt;
      while (handle.resultState === 'pending' && Date.now() < until && !bridgeSignal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(1, until - Date.now()))));
        try { handle = await bridgeRequest(handle.resultEndpoint, { timeoutMs: Math.min(3000, collectionRemaining()), signal: bridgeSignal }); } catch { return pending(); }
      }
      if (handle.resultState === 'pending' || bridgeSignal?.aborted) return pending();
      // Only the verified, redacted delivery projection supplies result text.
      let task;
      try { task = await bridgeRequest(`/api/tasks/${durableTaskId}`, { timeoutMs: Math.min(3000, collectionRemaining()) }); } catch { return pending(); }
      const stored = task.task || task;
      const complete = handle.resultState === 'persisted' && handle.status === 'done' && handle.metadata?.complete === true && handle.metadata?.partial !== true;
      sanitized = sanitizeProviderResponse({ ...stored.providerMetadata, audit_usability: stored.auditUsability, grounding_citations: stored.groundingCitations, kind, stdout: handle.result || '', stderr: redactCheckpointSecrets(stored.stderr || '', 4000),
        actionPreflight: submission?.actionPreflight,
        dropped_out: !complete, exitCode: stored.exitCode, route: stored.route, usage: stored.usage,
        receiptId: handle.metadata?.providerReceiptId || stored.receiptId,
        ...stored.flags, failureClass: stored.failureClass, stop_reason: stored.stopReason,
        partial_result: !complete, model_invocation: stored.execution?.state === 'not_invoked' ? false : stored.providerMetadata?.model_invocation ?? handle.metadata?.modelInvocation ?? null,
        requestId, invocationId, attemptId });
      sanitized.taskId = durableTaskId;
      status = providerSucceeded(sanitized) ? 'completed' : sanitized.cancelled ? 'cancelled' : sanitized.timedOut ? 'timed_out' : 'dropped';
    }
  }

  if (!sanitized) try {
    const response = await bridgeRequest('/api/oneshot', {
      method: 'POST',
      body: {
        kind,
        funding,
        expectedAccountId,
        prompt,
        cwd,
        requiresWorkspaceAccess,
        inlineEvidence,
        requestId,
        outerReceiptId,
        continuityId,
        continuityEpoch,
        expectedCwdIdentityHash: workspaceAdmission.cwdIdentityHash,
        expectedCwdPolicyId: workspaceAdmission.cwdPolicyId,
        ...(admittedPromptHash ? { expectedPromptHash:admittedPromptHash } : {}),
        timeoutMs: TIMEOUT_POLICY.normalizeOneShotTimeoutMs(timeoutMs),
        providerBudget, childProcessPolicy, allowedWritePaths,
        budgetTaskTier: effectiveTaskTier,
        taskTier: effectiveTaskTier,
        modelTier: effectiveModelTier,
        model,
        execution: workspaceAdmission.execution,
        effort,
        maxEffortOverride,
        dangerous: false,
      },
      timeoutMs: durableTaskId ? collectionRemaining() : TIMEOUT_POLICY.transportTimeoutMs(timeoutMs),
      signal: bridgeSignal,
      actionIdentity: true,
    });
    sanitized = sanitizeProviderResponse(response);
    if (admittedPromptHash && providerSucceeded(sanitized) && sanitized.route?.prompt_evidence?.effectiveHash !== admittedPromptHash) {
      sanitized = { ...sanitized, droppedOut:true, failureClass:'prompt_identity_changed',
        stderr:'Provider response does not match the admitted prompt identity. No verdict or cache entry can be established.' };
    }
    status = providerSucceeded(sanitized) ? 'completed'
      : sanitized.cancelled ? 'cancelled'
        : sanitized.timedOut ? 'timed_out' : 'dropped';
  } catch (error) {
    ({ sanitized, status } = bridgeFailureResult(error, { kind, signal: bridgeSignal }));
    sanitized = await reconcileCancelledTransportAttempt({
      requestId, outerReceiptId, kind, sanitized,
    });
    status = sanitized.cancelled ? 'cancelled'
      : sanitized.timedOut ? 'timed_out' : status;
  }

  if (admittedPromptHash && providerSucceeded(sanitized) && sanitized.route?.prompt_evidence?.effectiveHash !== admittedPromptHash) {
    sanitized = { ...sanitized, droppedOut: true, failureClass: 'prompt_identity_changed', stdout: '',
      stderr: 'Provider response does not match the admitted prompt identity.' }; status = 'dropped';
  }
  const receipt = appendReceipt({
    receiptId: outerReceiptId,
    event: 'provider_call',
    purpose,
    parentReceiptId,
    provider: kind,
    inputHash: stableHash(prompt),
    inputChars: prompt.length,
    estimatedInputTokens: estimateTokens(prompt),
    estimatedOutputTokens: estimateTokens(sanitized.stdout || ''),
    estimatedTotalTokens: estimateTokens(prompt) + estimateTokens(sanitized.stdout || ''),
    actualInputTokens: sanitized.usage?.input_tokens ?? null,
    actualOutputTokens: sanitized.usage?.output_tokens ?? null,
    actualCacheReadInputTokens: sanitized.usage?.cache_read_input_tokens ?? null,
    cacheInputIncluded: sanitized.usage?.cache_input_included === true,
    actualCacheCreationInputTokens: sanitized.usage?.cache_creation_input_tokens ?? null,
    actualTotalTokens: sanitized.usage?.total_tokens ?? null,
    actualThinkingTokens: sanitized.usage?.thinking_tokens ?? null,
    provider_reported_cost_usd: sanitized.usage?.cost_usd ?? null,
    modelUsage: sanitized.usage?.model_usage ?? [],
    vendorQuota: sanitized.vendorQuota ?? null,
    quotaEvidence: sanitized.quotaEvidence ?? null,
    grounding: sanitized.grounding ?? null,
    auditUsability: sanitized.auditUsability ?? null,
    groundingCitations: sanitized.groundingCitations ?? null,
    providerRunId: sanitized.providerRunId ?? null,
    transportLifecycle: sanitized.transportLifecycle ?? null,
    transportDiagnosticCode: sanitized.transportDiagnosticCode ?? null,
    providerTerminalCompatibility: sanitized.providerTerminalCompatibility ?? null,
    outputDetector: sanitized.outputDetector ?? null,
    cooldown: sanitized.cooldown ?? null,
    retryAt: sanitized.retryAt ?? null,
    retryAfterSec: sanitized.retryAfterSec ?? null,
    providerActionRequired: sanitized.providerActionRequired ?? null,
    providerRetryCount: sanitized.providerRetries?.count ?? null,
    providerRetryDelayMs: sanitized.providerRetries?.total_delay_ms ?? null,
    providerRetryMaxAttempt: sanitized.providerRetries?.max_attempt ?? null,
    providerDeclaredMaxRetries: sanitized.providerRetries?.declared_max_retries ?? null,
    providerRetryByError: sanitized.providerRetries?.by_error ?? {},
    providerRetryByStatus: sanitized.providerRetries?.by_status ?? {},
    providerRetryEvents: sanitized.providerRetries?.events ?? [],
    providerRetryEventsTruncated: sanitized.providerRetries?.truncated ?? false,
    providerRetryObservedEvents: sanitized.providerRetries?.observed_events ?? null,
    providerRetryInvalidEvents: sanitized.providerRetries?.invalid_events ?? null,
    providerRetryDuplicateEvents: sanitized.providerRetries?.duplicate_events ?? null,
    transportRetryCount: sanitized.transportRetryCount ?? 0,
    resultSubtype: sanitized.resultSubtype ?? null,
    resultSchemaDisagreement: sanitized.resultSchemaDisagreement === true,
    providerStopReason: sanitized.providerStopReason ?? null,
    providerTerminalReason: sanitized.providerTerminalReason ?? null,
    stopReason: sanitized.stopReason ?? null,
    supervisorStopReason: sanitized.supervisorStopReason ?? null,
    providerTimeoutSource: sanitized.providerTimeoutSource ?? null,
    providerBudget: sanitized.providerBudget ?? providerBudget ?? null,
    providerBudgetEnforcement: sanitized.providerBudgetEnforcement ?? null,
    providerApiErrorStatus: sanitized.providerApiErrorStatus ?? null,
    providerPermissionDenialCount: sanitized.providerPermissionDenials?.count ?? null,
    providerPermissionDenialObserved: sanitized.providerPermissionDenials?.observed ?? null,
    providerPermissionDenialInvalid: sanitized.providerPermissionDenials?.invalid ?? null,
    providerPermissionDenialsTruncated: sanitized.providerPermissionDenials?.truncated ?? false,
    providerPermissionDenialsByTool: sanitized.providerPermissionDenials?.byTool ?? {},
    providerPermissionDenials: sanitized.providerPermissionDenials?.retained ?? [],
    providerNumTurns: sanitized.providerNumTurns ?? null,
    providerDurationMs: sanitized.providerDurationMs ?? null,
    providerApiDurationMs: sanitized.providerApiDurationMs ?? null,
    providerErrorCount: sanitized.providerErrorCount ?? null,
    providerErrorObserved: sanitized.providerErrorObserved ?? null,
    providerErrorInvalid: sanitized.providerErrorInvalid ?? null,
    providerErrorDiagnosticTruncated: sanitized.providerErrorDiagnosticTruncated ?? false,
    providerDiagnosticChars: sanitized.providerDiagnosticChars ?? null,
    providerDiagnosticHash: sanitized.providerDiagnosticHash ?? null,
    partialResult: sanitized.partialResult === true,
    failureSentinel: sanitized.failureSentinel ?? null,
    failureSentinelSource: sanitized.failureSentinelSource ?? null,
    partialDiagnosticChars: sanitized.partialDiagnosticChars ?? 0,
    partialDiagnosticHash: sanitized.partialResult
      ? sanitized.partialDiagnosticSha256 : null,
    partialDiagnosticTruncated: sanitized.partialDiagnosticTruncated === true,
    partialCheckpointBytes: sanitized.partialCheckpointBytes ?? 0,
    partialCheckpointOriginalBytes: sanitized.partialCheckpointOriginalBytes ?? 0,
    partialCheckpointHash: sanitized.partialResult ? sanitized.partialCheckpointSha256 : null,
    partialCheckpointTruncated: sanitized.partialCheckpointTruncated === true,
    partialCheckpointEventType: sanitized.partialCheckpointEventType ?? null,
    partialCheckpointMessageIdHash: sanitized.partialCheckpointMessageIdHash ?? null,
    partialCheckpointUnavailableReason: sanitized.partialCheckpointUnavailableReason ?? null,
    partialCheckpointSelectionReason: sanitized.partialCheckpointSelectionReason ?? null,
    progressAtCancellation: sanitized.progressAtCancellation || null,
    cleanedOutputUnavailable: sanitized.cleanedOutputUnavailable ?? null,
    cleanedOutputUnavailableReason: sanitized.cleanedOutputUnavailableReason ?? null,
    gracefulFinalization: sanitized.gracefulFinalization ?? null,
    writerDiffSummary: sanitized.writerDiffSummary ?? null,
    transportOutputChars: sanitized.transportOutputChars ?? null,
    transportOutputHash: sanitized.transportOutputHash ?? null,
    modelInvocation: sanitized.modelInvocation ?? null,
    tokenUsageSource: sanitized.tokenUsageSource || sanitized.usage?.token_source
      || (sanitized.modelInvocation === false ? 'not_invoked'
        : sanitized.modelInvocation === null ? 'unknown' : 'chars_div_4'),
    requestId,
    invocationId,
    attemptId,
    physicalAttemptCount: sanitized.physicalAttemptCount
      ?? (sanitized.modelInvocation === false ? 0 : sanitized.modelInvocation === true ? 1 : null),
    transportReceiptId: sanitized.transportReceiptId || null,
    model: sanitized.route?.resolved_model_identity || sanitized.route?.requested_model || null,
    cacheHit: false,
    durationMs: Date.now() - startedAt,
    status,
    route: sanitized.route,
    actionPreflight: sanitized.actionPreflight || null,
    errorCode: sanitized.errorCode || null,
    validation: sanitized.validation || null,
    exitCode: sanitized.exitCode,
    failureClass: sanitized.cancelled ? (sanitized.failureClass || 'client_cancelled')
      : sanitized.failureClass || (sanitized.rateLimited ? 'rate_limit'
      : sanitized.budgetExceeded ? 'budget'
        : sanitized.authFailed ? 'auth'
          : sanitized.timedOut ? 'timeout'
            : sanitized.permissionDenied ? 'policy'
              : sanitized.admissionLimited ? 'admission_limit'
                : status === 'completed' ? null : 'provider_error'),
    cacheKeyHash,
  });
  const output = {
    ...sanitized,
    cacheHit: false,
    cacheKeyHash,
    receiptId: receipt.receiptId,
    receiptPersistenceError: receipt.receiptPersistenceError || null,
    // true when a host/transport deadline fired but the run was NOT cancelled:
    // it continued in the background and this result reflects its completion.
    hostDeadlineDetached,
    // Which of the three detach causes applied (null when not detached):
    // 'transport_closed' (SDK ConnectionClosed on any transport close),
    // 'host_timeout' (our own TimeoutError), or 'client_timeout_cancel' (a
    // notifications/cancelled reason that is itself a request timeout).
    detachedBy,
    // A caller timeoutMs is a check-in hint, never an enforced ceiling (B2,
    // Refs #133): record it here so callers can see it was received and
    // ignored, rather than silently dropping it.
    ...(timeoutMs !== undefined ? { ignoredCaps: { timeoutMs } } : {}),
  };
  const { policy } = loadRoutingData();
  let cachePersistenceError = null;
  if (
    useCache && ttl > 0 && status === 'completed' &&
    JSON.stringify(output).length <= Number(policy.cache.maxEntryChars || 100000)
  ) {
    try { writeCache(cacheKey, output); }
    catch (error) { cachePersistenceError = error?.message || String(error); }
  }
  return { ...output, cachePersistenceError };
}

function eligibleOneShotKinds(route, config, { selectedOnly = false, allowedKinds = [] } = {}) {
  const seen = new Set();
  const allowed = new Set(allowedKinds);
  const candidates = selectedOnly ? [...route.selected] : [...route.selected, ...route.candidates];
  return candidates.filter((candidate) => {
    if (seen.has(candidate.kind)) return false;
    seen.add(candidate.kind);
    if (allowed.size && !allowed.has(candidate.kind)) return false;
    const entry = config[candidate.kind];
    return candidate.eligible === true && candidate.policyScore >= 0 && !candidate.validation && !candidate.blocked
      && candidate.ready !== false && entry && Array.isArray(entry.oneshot_safe) && entry.oneshot_safe.length;
  });
}

function profileAdmissionError(reason) {
  return new BridgeError(reason, { status:400, detail:{ failureClass:'validation', errorCode:'prompt_identity_changed',
    validation:{ code:'prompt_identity_changed', field:'outputProfile', reason, retryable:false },
    model_invocation:false, physical_attempt_count:0, token_usage_source:'not_invoked' } });
}

function resolveProfileAdmission(prompt, selection, response) {
  if (selection == null) return { prompt, profile:null, promptHash:null };
  const descriptor = response.outputProfile;
  if (!descriptor || descriptor.id !== selection.id || descriptor.version !== selection.version
    || !strictSha256(descriptor.digest) || selection.digest && selection.digest !== descriptor.digest
    || !strictSha256(response.promptEvidence?.effectiveHash)) {
    throw profileAdmissionError('RelayBridge did not return complete output guidance admission evidence.');
  }
  let compiled;
  try { compiled = compileOutputProfile(prompt, { id:descriptor.id, version:descriptor.version, digest:descriptor.digest }, {
    catalogVersion:descriptor.catalogVersion,
    profiles:[{ id:descriptor.id, version:descriptor.version, title:descriptor.title, description:descriptor.description, text:descriptor.text }],
  }); } catch (error) { throw profileAdmissionError(error.message); }
  if (compiled.prompt !== response.preparedPrompt) throw profileAdmissionError('RelayBridge output guidance snapshot disagrees with its descriptor.');
  return { prompt:compiled.prompt, promptHash:response.promptEvidence.effectiveHash,
    profile:{ id:descriptor.id, version:descriptor.version, catalogVersion:descriptor.catalogVersion, digest:descriptor.digest } };
}

function validateGroundedInput({ kind, entry, prompt, cwd, requiresWorkspaceAccess, inlineEvidence, cwdIdentityHash, semanticMaxChars }) {
  try {
    const composed = prepareGroundedPrompt({ prompt, cwd, requiresWorkspaceAccess, inlineEvidence, cwdIdentityHash, seat: kind, seatConfig: entry });
    const limits = promptTransportLimits(entry, entry.oneshot_safe || []);
    return preparePrompt(composed.prompt, { ...limits,
      maxChars: semanticMaxChars == null ? limits.maxChars : limits.maxChars === null ? semanticMaxChars : Math.min(limits.maxChars, semanticMaxChars),
      policyPrefix: typeof entry.oneshot_safe_prompt_prefix === 'string' ? entry.oneshot_safe_prompt_prefix.trim() : '' });
  } catch (error) {
    throw new BridgeError(error.message, { status: 400, detail: { failureClass: error.code === 'workspace_grounding' ? 'workspace_grounding' : 'validation',
      validation: error.validation, errorCode: error.code, model_invocation: false, token_usage_source: 'not_invoked', physical_attempt_count: 0 } });
  }
}

function rolePrompt(task, role, classification, policy) {
  const roleInstructions = {
    primary: 'Propose the strongest concrete solution and state assumptions and verification steps.',
    critic: 'Independently find failure modes, unsupported assumptions, security risks, and cheaper alternatives.',
    researcher: 'Identify which claims need current primary sources or live evidence and specify how to verify them.',
    verifier: 'Define deterministic acceptance tests, qualification boundaries, and escalation conditions.',
    chair: 'Synthesize the independent responses without hiding disagreements. Prefer evidence and executable gates.',
  };
  return [
    `You are the ${role} in a read-only RelayBridge advisory committee.`,
    'Do not edit files, launch nested providers, or claim that a proposal was implemented. Use only permitted read-only inspection tools when available; otherwise limit findings to supplied material. Return concise analysis only.',
    roleInstructions[role] || roleInstructions.primary,
    `Task tier: ${classification.tier}. Tags: ${classification.tags.join(', ')}.`,
    '',
    'TASK:',
    task,
  ].filter(Boolean).join('\n');
}

function parseChairAssessment(text) {
  const raw = String(text || '').trim();
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(unfenced.slice(start, end + 1));
    if (!['agreement', 'mixed', 'disagreement'].includes(parsed.verdict)) return null;
    const confidence = Number(parsed.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
    if (!Array.isArray(parsed.agreements) || !Array.isArray(parsed.dissent)) return null;
    if (typeof parsed.recommendation !== 'string' || !parsed.recommendation.trim()) return null;
    const agreements = parsed.agreements.map((item) => String(item).trim()).filter(Boolean).slice(0, 20);
    const dissent = parsed.dissent.map((item) => String(item).trim()).filter(Boolean).slice(0, 20);
    if (parsed.verdict === 'agreement' && !agreements.length) return null;
    return {
      verdict: parsed.verdict,
      confidence,
      agreements,
      dissent,
      recommendation: parsed.recommendation.trim().slice(0, 8000),
    };
  } catch {
    return null;
  }
}

// deadlineAt === null means "no caller deadline"; callers must treat a null
// result as uncapped, never coerce it to Infinity for JSON output.
function remainingTime(deadlineAt, floorMs = 1000) {
  if (deadlineAt === null || deadlineAt === undefined) return null;
  return Math.max(floorMs, deadlineAt - Date.now());
}


// Derive a human-readable range list from a zod object schema, so tool
// descriptions cannot drift from the constraints actually enforced.
// Returns e.g. "maxChars 30000-200000, maxSessions 0-20" or null.
export function describeNumericBounds(schema) {
  if (!schema || typeof schema !== 'object') return null;
  const shape = typeof schema.shape === 'object' ? schema.shape
    : (typeof schema._def?.shape === 'function' ? schema._def.shape() : schema._def?.shape);
  if (!shape) return null;
  const parts = [];
  for (const [key, field] of Object.entries(shape)) {
    const b = numericBoundsOf(field);
    if (!b) continue;
    if (b.min !== null && b.max !== null) parts.push(`${key} ${b.min}-${b.max}`);
    else if (b.min !== null) parts.push(`${key} >= ${b.min}`);
    else if (b.max !== null) parts.push(`${key} <= ${b.max}`);
  }
  return parts.length ? parts.join(', ') : null;
}

// Walks .default()/.optional() wrappers to find the underlying number checks.
function numericBoundsOf(field, depth = 0) {
  if (!field || depth > 6) return null;
  const def = field._def || {};
  const inner = def.innerType || def.schema || def.type;
  const typeName = def.typeName || def.type;
  const isNumber = typeName === 'ZodNumber' || typeName === 'number';
  if (!isNumber) return inner && typeof inner === 'object' ? numericBoundsOf(inner, depth + 1) : null;

  let min = null, max = null;
  // zod v3 exposes _def.checks; v4 exposes checks with _zod.def
  for (const check of def.checks || []) {
    const c = check?._zod?.def || check;
    const kind = c.kind || c.check;
    const value = c.value ?? c.minimum ?? c.maximum;
    if (kind === 'min' || kind === 'greater_than' || c.minimum !== undefined) min = c.minimum ?? value;
    if (kind === 'max' || kind === 'less_than' || c.maximum !== undefined) max = c.maximum ?? value;
  }
  return (min === null && max === null) ? null : { min, max };
}

export function buildServer() {
  const server = new McpServer({ name: 'relaybridge', version: PACKAGE.version }, {
    instructions: 'Read before acting: call get_context_bundle when taking over existing work, then use bridge_status, list_providers, list_pipelines, and route_preview as needed. For long projects, use list_coordinators/register_coordinator and checkpoint_coordinator after decisions or completed work. Honor early yield instructions before quota exhaustion. A registered permitted successor may take over coordination. For staged code work, Codex normally owns orchestration and primary implementation: create one workflow, submit a bounded research brief, follow nextActions, use reconcile_pipeline while provider phases are active, and never overlap writer leases. get_pipeline is status-only and never spends provider quota. AI provider one-shots (ask_provider, route_and_ask, run_committee) always force dangerous:false, so they consume subscription quotas or local compute in the provider CLI\'s own safe/headless mode, unless they carry a funding route. Free monthly API credits: when allocated_credit_status (or get_context_bundle allocatedCredit) shows mode owner_attested, the owner wants that included credit used. Fan out read-only agents on it with parallel ask_provider or submit_task calls carrying kind "claude" or "codex" and funding {"route":"included_api_credit","fallback":"none"} (or "subscription" to fall back), especially when usage_gauges/fuel_gauge show subscription quota running low, instead of spending subscription quota. The matching funding profile is picked automatically; these run the read-only API agent (read/search the workspace, no file edits) and stop when the provider reports the credit exhausted. route_and_ask, run_committee and delegate_tasks do not accept a funding route. Terminals are different: start_safe_session only forces the vendor bypass flags off, and start_safe_session(kind="powershell") opens a real host PowerShell shell running with your account\'s full privileges. Anything sent through send_session_input executes on the host with no sandbox and no filesystem confinement, so it needs host approval and human review. The /api/exec route, provider installs, and the global full-permissions toggle are not exposed as tools. Routing scores are operator preferences, not universal model-quality claims; use receipts and preserve the human gate for high-stakes work.',
    capabilities: { tools: {}, resources: {} },
    cacheHints: {
      'tools/list': { ttlMs: 60000, cacheScope: 'private' },
      'resources/list': { ttlMs: 60000, cacheScope: 'private' },
    },
  });

  // Issue #26: numeric bounds reach the JSON Schema (the SDK emits zod's
  // .min()/.max() as minimum/maximum), but many clients surface only the
  // human-readable description to the model. A caller then picks a plausible
  // value like maxChars=12000, and the request is rejected by validation
  // before any work is done — a wasted round trip that the description could
  // have prevented.
  //
  // Rather than hand-maintaining ranges in 30 description strings, where they
  // would immediately drift from the schema, derive them FROM the schema at
  // registration. The schema stays the single source of truth, and a new
  // bounded parameter cannot be added without its range being documented.
  const registerToolRaw = server.registerTool.bind(server);
  server.registerTool = (name, config, handler) => {
    // Capture reserved routing selectors before Zod can strip unknown fields.
    // Unsupported wrappers must fail, never silently launch a subscription.
    if (config?.inputSchema?.extend) {
      config = { ...config, inputSchema: config.inputSchema.extend(Object.fromEntries(
        ['funding', ...fundingRouting.FUNDING_ALIASES].map(key => [key, z.unknown().optional()]))) };
      const original = handler;
      handler = safeHandler(async (args, context) => {
        fundingRouting.assertCanonicalFunding(args, ['ask_provider', 'submit_task', 'preview_funding_route'].includes(name));
        return original(args, context);
      });
    }
    try {
      const ranges = describeNumericBounds(config?.inputSchema);
      if (ranges && config?.description && !config.description.includes('Accepted ranges:')) {
        config = { ...config, description: `${config.description} Accepted ranges: ${ranges}.` };
      }
    } catch { /* documentation must never block registration */ }
    return registerToolRaw(name, config, handler);
  };

  server.registerTool('bridge_status', {
    title: 'Bridge status',
    description: 'Inspect RelayBridge health, CLI readiness, instance identity, sessions, and version without changing state.',
    inputSchema: z.object({ includeDiagnostics: z.boolean().default(true) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ includeDiagnostics }, context) => {
    const live = await health({ signal: context?.mcpReq?.signal });
    const diagnostics = includeDiagnostics ? await getDiagnostics(context?.mcpReq?.signal) : {};
    return result({ ok: true, baseUrl: BASE_URL.href, health: live, adapter: localAdapterIdentity, providers: providerSummaries(diagnostics) });
  }));

  server.registerTool('list_providers', {
    title: 'List provider capability registry',
    description: 'List configured providers, live readiness, cost/privacy class, model identity when known, qualification receipts, provenance, references, and limitations.',
    inputSchema: z.object({ includeCandidates: z.boolean().default(false) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ includeCandidates }, context) => {
    const diagnostics = await getDiagnostics(context?.mcpReq?.signal);
    const { evidence } = loadRoutingData();
    return result({
      updatedAt: evidence.updatedAt,
      qualificationPolicy: evidence.qualificationPolicy,
      providers: providerSummaries(diagnostics),
      ...(includeCandidates ? { candidateIntegrations: evidence.candidateIntegrations } : {}),
    });
  }));

  server.registerTool('route_preview', {
    title: 'Preview deterministic task routing',
    description: 'Classify a task and preview an auditable local/cheap-first route without calling any model.',
    inputSchema: z.object({
      outputProfile: OUTPUT_PROFILE_SCHEMA.optional(),
      ...GROUNDING_FIELDS,
      cwd: z.string().max(1000).optional(),
      task: z.string().min(1).max(100000),
      preferredProviders: z.array(z.string()).max(8).default([]),
      excludedProviders: z.array(z.string()).max(8).default([]),
      localOnly: z.boolean().default(false),
      maxProviders: z.number().int().min(1).max(4).optional(),
      committeeMode: z.enum(['advisory', 'consensus']).default('advisory'),
      timeoutMs: z.number().int().min(TIMEOUT_POLICY.minimumMs).optional().describe('check-in hint; never enforced'),
      dangerous: z.boolean().default(false).describe('preview the explicit writer route instead of normal safe routing'),
      acknowledgeFilesystemWrites: z.boolean().default(false).describe('required with dangerous=true; confirms persistent writes are authorized'),
    }),
    annotations: AUDITED_READ,
  }, safeHandler(async (args, context) => {
    if (args.dangerous !== args.acknowledgeFilesystemWrites) {
      return result({ ok: false, blocked: true, error: 'dangerous=true requires acknowledgeFilesystemWrites=true, and acknowledgement is invalid for safe planning' }, { isError: true });
    }
    const route = await getAccountAwareRoute(args, context?.mcpReq?.signal);
    const receipt = appendReceipt({
      event: 'route_preview',
      routeId: route.routeId,
      taskHash: route.classification.taskHash,
      tier: route.classification.tier,
      tags: route.classification.tags,
      selectedProviders: route.selected.map((item) => item.kind),
      humanGateRequired: route.humanGateRequired,
      status: 'previewed',
    });
    return result({ ...route, receiptId: receipt.receiptId });
  }));

  server.registerTool('list_output_profiles', {
    title:'List optional output guidance',
    description:'Read the bundled versioned output criteria for code, planning, research, decisions, collaboration and design. These shape the response and grant no tools or permissions.',
    inputSchema:z.object({}), annotations:READ_ONLY,
  }, safeHandler(async () => result(await bridgeRequest('/api/output-profiles'))));

  server.registerTool('list_workflow_library', {
    title:'Discover curated workflow references',
    description:'Read pinned skill, MCP and browser workflow references with source hashes, licenses and locally authored guidance. Discovery does not install, connect or execute upstream tools.',
    inputSchema:z.object({}), annotations:READ_ONLY,
  }, safeHandler(async () => result(await bridgeRequest('/api/workflow-library'))));

  server.registerTool('plan_task', {
    title: 'Plan a task: company, model, and effort',
    description: 'Given a task description, returns the cheapest capable execution plan: which company/provider, which model inside it, and how much reasoning effort — plus fallbacks and why. Call this BEFORE delegating anything you are unsure about. It exists to stop frontier seats being spent on mechanical edits and max-effort reasoning being spent on arithmetic.',
    inputSchema: z.object({
      outputProfile: OUTPUT_PROFILE_SCHEMA.optional(),
      ...GROUNDING_FIELDS,
      cwd: z.string().max(1000).optional(),
      task: z.string().min(1).describe('what needs doing, in a sentence or two'),
      effort: z.enum(EFFORT_LEVELS).optional().describe('override the effort the tier would pick; xhigh/max require an explicit maxEffortOverride when executed'),
      kind: z.string().optional().describe('force a specific provider and plan around it'),
      model: z.string().min(1).max(160).optional().describe('exact configured or available model; never silently substituted'),
      modelTier: z.enum(MODEL_TIERS).optional(),
      providerBudget: PROVIDER_BUDGET_SCHEMA.nullish(),
      timeoutMs: z.number().int().min(TIMEOUT_POLICY.minimumMs).optional().describe('check-in hint; never enforced (runtime deadline preview)'),
      dangerous: z.boolean().default(false).describe('plan an explicit writer-capable provider invocation'),
      acknowledgeFilesystemWrites: z.boolean().default(false).describe('required with dangerous=true; confirms persistent writes are authorized'),
    }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ task, effort, kind, model, modelTier, providerBudget, timeoutMs, dangerous, acknowledgeFilesystemWrites, cwd, requiresWorkspaceAccess, inlineEvidence, outputProfile }, context) => {
    const plan = await bridgeRequest('/api/plan', {
      method: 'POST',
      body: { task, effort, kind, model, modelTier, providerBudget, timeoutMs, dangerous, acknowledgeFilesystemWrites, cwd, requiresWorkspaceAccess, inlineEvidence, outputProfile },
      timeoutMs: 20000,
      signal: context?.mcpReq?.signal,
    });
    return result(plan);
  }));

  server.registerTool('list_models', {
    title: 'List discovered models per provider',
    description: 'Model registry discovered from each CLI at boot: models a provider can actually run, each with a weight tier and a best-at note, plus warnings for configured pins the account no longer offers. Set refresh to re-probe after installing or upgrading a CLI.',
    inputSchema: z.object({ refresh: z.boolean().default(false) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ refresh }, context) => {
    const registry = await bridgeRequest(refresh ? '/api/models?refresh=1' : '/api/models', {
      timeoutMs: refresh ? 60000 : 15000,
      signal: context?.mcpReq?.signal,
    });
    return result(registry);
  }));

  server.registerTool('list_active_runs', {
    title: 'Inspect live provider runs',
    description: 'Supervision snapshots for in-flight provider calls: phase (streaming/working/quiet/suspect_loop), idle time, CPU evidence, and which limit fires next. Use this to tell a long-thinking run from a wedged one instead of cancelling on suspicion.',
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  }, safeHandler(async (_args, context) => {
    const runs = await bridgeRequest('/api/runs/active', { timeoutMs: 10000, signal: context?.mcpReq?.signal });
    return result(runs);
  }));

  server.registerTool('cancel_active_run', {
    title: 'Cancel one active provider run',
    description: 'Request cancellation of the exact live run/request/invocation/attempt from list_active_runs. Returns stop intent, never proof of whole-tree termination. Other parallel runs remain active.',
    inputSchema: z.object({ runId: z.string().regex(/^run_[A-Za-z0-9_-]{1,100}$/),
      requestId: z.string().min(1).max(200), invocationId: z.string().min(1).max(200), attemptId: z.string().min(1).max(200) }).strict(),
    annotations: ACTION,
  }, safeHandler(async ({ runId, ...body }, context) => result(await bridgeRequest(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST', body, actionIdentity: true, signal: context?.mcpReq?.signal,
  }))));

  server.registerTool('bridge_activity', {
    title: 'Read bridge activity telemetry',
    description: 'Recent bridge API calls from every client (dashboard UI and this MCP server), with method, path, status, duration, and provider kind. The same log the dashboard Activity panel shows — both sides see the same picture.',
    inputSchema: z.object({ limit: z.number().int().min(1).max(500).default(120), sinceId: z.number().int().min(0).default(0) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ limit, sinceId }, context) => {
    const activity = await bridgeRequest(`/api/telemetry?limit=${limit}&sinceId=${sinceId}`, { timeoutMs: 10000, signal: context?.mcpReq?.signal });
    return result(activity);
  }));

  server.registerTool('list_sessions', {
    title: 'List terminal sessions',
    description: 'List current PowerShell and AI CLI terminal sessions owned by the singleton bridge.',
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  }, safeHandler(async (_args, context) => result({ sessions: await bridgeRequest('/api/sessions', { signal: context?.mcpReq?.signal }) })));

  server.registerTool('read_session_output', {
    title: 'Read terminal output',
    description: 'Read a bounded tail of an existing terminal session buffer.',
    inputSchema: z.object({ sessionId: z.string().min(1).max(64), tailChars: z.number().int().min(1).max(65536).default(12000) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ sessionId, tailChars }, context) => {
    const data = await bridgeRequest(`/api/sessions/${encodeURIComponent(sessionId)}/buffer`, { signal: context?.mcpReq?.signal });
    const text = String(data.text || '');
    return result({ sessionId, exited: data.exited, exitCode: data.exitCode, text: text.slice(-tailChars), originalChars: text.length });
  }));

  server.registerTool('list_collabs', {
    title: 'List saved collaborations',
    description: 'List saved RelayBridge collaboration rooms and message counts.',
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  }, safeHandler(async (_args, context) => result(await bridgeRequest('/api/collabs', { signal: context?.mcpReq?.signal }))));

  server.registerTool('read_collab', {
    title: 'Read a saved collaboration',
    description: 'Read bounded recent messages and shared context from a saved collaboration room.',
    inputSchema: z.object({
      collabId: z.string().min(1).max(128),
      maxMessages: z.number().int().min(1).max(100).default(30),
      offsetFromEnd: z.number().int().min(0).default(0),
      maxChars: z.number().int().min(1000).max(100000).default(30000),
    }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ collabId, maxMessages, offsetFromEnd, maxChars }, context) => {
    const data = await bridgeRequest(`/api/collabs/${encodeURIComponent(collabId)}`, { signal: context?.mcpReq?.signal });
    const original = Array.isArray(data.transcript) ? data.transcript : [];
    const end = Math.max(0, original.length - offsetFromEnd);
    const start = Math.max(0, end - maxMessages);
    const transcript = original.slice(start, end);
    const bounded = boundTranscript(transcript, maxChars);
    const sharedContext = clip(data.sharedContext || '', Math.floor(maxChars / 3));
    return result({
      id: data.id,
      name: data.name,
      project: data.project,
      participants: data.participants,
      sharedContext: sharedContext.text,
      sharedContextChars: sharedContext.originalChars,
      sharedContextTruncated: sharedContext.truncated,
      transcript: bounded.items,
      totalMessages: original.length,
      range: { start, end, offsetFromEnd },
      transcriptTruncated: bounded.truncated || start > 0 || end < original.length,
      nextOlderOffset: start > 0 ? offsetFromEnd + transcript.length : null,
      updatedAt: data.updatedAt,
    });
  }));

  server.registerTool('list_projects', {
    title: 'List bridge projects',
    description: 'List project labels saved by the bridge collaboration UI.',
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  }, safeHandler(async (_args, context) => result(await bridgeRequest('/api/projects', { signal: context?.mcpReq?.signal }))));

  server.registerTool('list_runs', {
    title: 'List routing and committee runs',
    description: 'Page through persisted MCP routing/committee run summaries without repeating provider calls.',
    inputSchema: z.object({ limit: z.number().int().min(1).max(200).default(25), offset: z.number().int().min(0).default(0) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ limit, offset }) => result(listRunPage(limit, offset))));

  server.registerTool('get_run', {
    title: 'Read a routing or committee run',
    description: 'Read one persisted run, including members, partial failures, routes, and receipt IDs.',
    inputSchema: z.object({ runId: z.string().min(1).max(128) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ runId }) => {
    const run = readRun(runId);
    if (!run) throw new Error('run not found');
    return result(run);
  }));

  server.registerTool('list_receipts', {
    title: 'List delegation receipts',
    description: 'Page through append-only routing, provider, cache, fallback, context, and committee receipts. Newest first. Offsets are kept for existing clients but shift whenever a receipt is appended; pass the returned nextCursor for a stable page boundary.',
    inputSchema: z.object({
      limit: z.number().int().min(1).max(500).default(50),
      offset: z.number().int().min(0).default(0),
      cursor: z.string().min(1).max(512).optional(),
    }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ limit, offset, cursor }) => {
    if (cursor === undefined) return result(listReceiptPage(limit, offset));
    // A cursor is an exact append-only position, so offset is meaningless with
    // it and is rejected rather than silently ignored.
    if (offset) throw new Error('pass either cursor or offset, not both');
    const page = listReceiptCursorPage(limit, cursor);
    if (!page.cursorResolved) {
      return result({
        ...page,
        ok: false,
        error: 'the receipt file this cursor points at is no longer present; restart from the newest page',
      }, { isError: true });
    }
    return result({ ...page, ok: true, offset: null, nextOffset: null });
  }));

  server.registerTool('get_receipt', {
    title: 'Read one delegation receipt',
    description: 'Dereference a single receipt ID, including the sourceReceiptId recorded on a cache hit and the parentReceiptId chain recorded by route_and_ask and run_committee.',
    inputSchema: z.object({
      receiptId: z.string().min(1).max(128),
      followSource: z.boolean().default(false),
    }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ receiptId, followSource }) => {
    const receipt = readReceipt(receiptId);
    if (!receipt) throw new Error('receipt not found; it may predate retention or the ID may be malformed');
    const chain = [];
    if (followSource) {
      const seen = new Set([receipt.receiptId]);
      let next = receipt.sourceReceiptId || receipt.parentReceiptId || null;
      while (next && !seen.has(next) && chain.length < 16) {
        seen.add(next);
        const linked = readReceipt(next);
        if (!linked) {
          chain.push({ receiptId: next, resolved: false });
          break;
        }
        chain.push({ ...linked, resolved: true });
        next = linked.sourceReceiptId || linked.parentReceiptId || null;
      }
    }
    return result({ receipt, chain, chainTruncated: chain.length >= 16 });
  }));

  server.registerTool('get_context_bundle', {
    title: 'Build an AI handoff context bundle',
    description: 'Return one bounded, provenance-aware snapshot of bridge health, providers, active work, terminal tails, collaborations, projects, recent runs, receipts, and the detail tools needed to continue. This is the preferred first call when an AI takes over an existing RelayBridge workspace.',
    inputSchema: z.object({
      includeDiagnostics: z.boolean().default(true),
      includeSessionOutput: z.boolean().default(true),
      sessionTailChars: z.number().int().min(100).max(12000).default(2000),
      maxSessions: z.number().int().min(0).max(20).default(8),
      includeCollabMessages: z.boolean().default(true),
      maxCollabs: z.number().int().min(0).max(20).default(5),
      maxMessagesPerCollab: z.number().int().min(0).max(50).default(8),
      recentRuns: z.number().int().min(0).max(100).default(10),
      recentReceipts: z.number().int().min(0).max(200).default(20),
      maxChars: z.number().int().min(30000).max(200000).default(90000),
    }),
    annotations: AUDITED_READ,
  }, safeHandler(async (args, context) => {
    const bundle = await buildContextBundle({ ...args, signal: context?.mcpReq?.signal });
    const receipt = appendReceipt({
      event: 'context_bundle',
      bundleId: bundle.bundleId,
      contentSha256: bundle.contentSha256,
      status: bundle.sectionErrors.length || bundle.transfer.truncated ? 'partial' : 'completed',
      actualChars: bundle.transfer.actualChars,
      truncated: bundle.transfer.truncated,
      omissions: bundle.transfer.omissions,
      registryFingerprints: bundle.registries.fingerprints,
    });
    bundle.receiptId = receipt.receiptId;
    bundle.receiptPersisted = !receipt.receiptPersistenceError;
    bundle.receiptPersistenceError = receipt.receiptPersistenceError || null;
    bundle.transfer.actualChars = JSON.stringify(bundle).length;
    bundle.transfer.actualChars = JSON.stringify(bundle).length;
    bundle.transfer.withinBudget = bundle.transfer.actualChars <= args.maxChars;
    const provenance = bundle.receiptPersisted
      ? `receipt ${bundle.receiptId}`
      : `receipt ${bundle.receiptId} WAS NOT PERSISTED: ${bundle.receiptPersistenceError}`;
    const omitted = bundle.transfer.truncated
      ? ` Omitted: ${bundle.transfer.omissions.join('; ')}.`
      : '';
    return result(bundle, {
      textOverride: `RelayBridge context bundle ${bundle.bundleId} is in structuredContent (${bundle.transfer.actualChars} characters; ${provenance}).${omitted}`,
    });
  }));

  server.registerTool('start_bridge', {
    title: 'Start RelayBridge',
    description: 'Start the singleton bridge only if it is not already healthy. Uses a lock to prevent two MCP clients racing for the port.',
    inputSchema: z.object({}),
    annotations: ACTION,
  }, safeHandler(async () => result(await startBridge())));

  server.registerTool('restart_bridge', {
    title: 'Restart RelayBridge',
    description: 'Gracefully end current terminal sessions, restart the singleton bridge, and wait for the new instance to become healthy.',
    inputSchema: z.object({ confirmation: z.literal('restart RelayBridge') }),
    annotations: DESTRUCTIVE,
  }, safeHandler(async () => result(await restartBridge())));

  server.registerTool('stop_bridge', {
    title: 'Stop RelayBridge',
    description: 'Gracefully stop the bridge and every terminal session it owns.',
    inputSchema: z.object({ confirmation: z.literal('stop RelayBridge') }),
    annotations: DESTRUCTIVE,
  }, safeHandler(async () => result(await stopBridge())));

  // The context bundle promises "aborting an MCP call aborts its HTTP requests",
  // so every read-only tool above threads context.mcpReq.signal into
  // bridgeRequest - a cancelled list_models with refresh:true used to leave a
  // 60s request and its model re-probe running with nobody to receive them.
  // The mutating session/agent/task/github tools below deliberately do NOT
  // carry the signal: aborting one mid-flight would leave the bridge holding a
  // mutation it had already applied while the MCP-side receipt was never
  // appended. Provider calls are the exception - they carry the signal because
  // callProvider reconciles a cancelled attempt against its transport receipt.
  server.registerTool('start_safe_session', {
    title: 'Start a terminal session with bypass flags off',
    description: 'Start a PowerShell or AI CLI terminal with the vendor dangerous/full-permission flags forced off, independent of the sticky browser toggle. This is not a sandbox: kind="powershell" opens a real host PowerShell shell with your account\'s privileges, and every kind runs as a normal host process under RELAYBRIDGE_ALLOWED_ROOTS only for its starting directory. Nothing executes until send_session_input is approved.',
    inputSchema: z.object({ kind: z.string().min(1).max(64), cwd: z.string().max(1000).optional(), label: z.string().max(100).optional() }),
    annotations: { ...ACTION, openWorldHint: true },
  }, safeHandler(async ({ kind, cwd, label }) => {
    const session = await bridgeRequest('/api/sessions', { method: 'POST', body: { kind, cwd, label, dangerous: false }, actionIdentity: true });
    const receipt = appendReceipt({ event: 'session_start', sessionId: session.id, provider: kind, cwd: session.cwd, dangerous: false, status: 'started' });
    return result({ session, receiptId: receipt.receiptId });
  }));

  server.registerTool('open_in_chrome', {
    title: 'Open a URL in Google Chrome',
    description: 'Open one bounded HTTP(S) URL in the host Google Chrome browser. This launches a tab only; use the separately registered Chrome DevTools MCP when inspection or interaction is required.',
    inputSchema: z.object({ url: z.string().url().max(8192) }),
    annotations: EXTERNAL_ACTION,
  }, safeHandler(async ({ url }, context) => result(await bridgeRequest('/api/open-url', {
    method: 'POST', body: { url, browser: 'chrome' }, signal: context?.mcpReq?.signal, actionIdentity: true,
  }))));

  server.registerTool('probe_provider_answer', {
    title: 'Test a provider answer',
    description: 'Explicitly spend one minimal Perplexity subscription request to test answer delivery. Authentication-only diagnostics never run this test. Requires an exact account; preserves normal filesystem, quota and cooldown gates. No retries or paid fallback.',
    inputSchema: z.object({ kind: z.literal('perplexity'), expectedAccountId: z.string().min(1).max(48),
      confirmQuotaUse: z.literal(true), cwd: z.string().optional(), requestId: z.string().optional() }).strict(),
    annotations: { ...DESTRUCTIVE, openWorldHint: true },
  }, safeHandler(async ({ kind, ...body }) => result(await bridgeRequest(`/api/providers/${kind}/probe-answer`, {
    method: 'POST', body, actionIdentity: true,
  }))));

  server.registerTool('send_session_input', {
    title: 'Send terminal input',
    description: 'Send bounded text to an existing terminal. For a PowerShell session this executes the text as a real host command with your account\'s privileges and no sandbox; for an AI CLI session it drives that CLI interactively. Always requires host approval and human review.',
    inputSchema: z.object({ sessionId: z.string().min(1).max(64), data: z.string().min(1).max(8192), mode: z.enum(['keystrokes', 'prompt']).default('keystrokes'), appendNewline: z.boolean().default(true) }),
    annotations: { ...DESTRUCTIVE, openWorldHint: true },
  }, safeHandler(async ({ sessionId, data, mode, appendNewline }) => {
    const sent = data + (appendNewline ? '\r' : '');
    const response = await bridgeRequest(`/api/sessions/${encodeURIComponent(sessionId)}/input`, { method: 'POST', body: { data: sent, mode }, actionIdentity: true });
    const receipt = appendReceipt({ event: 'session_input', sessionId, inputHash: stableHash(data), inputChars: data.length, appendNewline, status: response.status || 'rejected', deliveryVerified: false, modelConsumption: 'unverified' });
    return result({ ...response, sessionId, receiptId: receipt.receiptId });
  }));

  server.registerTool('stop_session', {
    title: 'Stop a terminal session',
    description: 'Terminate and remove one bridge-owned terminal session.',
    inputSchema: z.object({ sessionId: z.string().min(1).max(64) }),
    annotations: { ...DESTRUCTIVE, idempotentHint: true },
  }, safeHandler(async ({ sessionId }) => {
    const response = await bridgeRequest(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', actionIdentity: true });
    const receipt = appendReceipt({ event: 'session_stop', sessionId, status: 'stopped' });
    return result({ ...response, sessionId, receiptId: receipt.receiptId });
  }));

  server.registerTool('ask_provider', {
    title: 'Ask one provider safely',
    description: 'Run one safe provider turn; omitted timeout uses a durable task and may return a pending taskId after bounded collection. An explicit timeout is a hard deadline. Run one bounded, non-agentic provider turn with dangerous:false forced, available route metadata, cache controls, quota/failure signals, and an append-only receipt. The provider CLI runs in its own safe/headless mode, which is a vendor-side restriction rather than an OS sandbox. Hosted CLIs may not reveal final model revisions, usage, plan, or provider request IDs.',
    inputSchema: z.object({
      expectedAccountId: z.string().min(1).max(100).optional(),
      outputProfile: OUTPUT_PROFILE_SCHEMA.optional(),
      ...GROUNDING_FIELDS,
      continuityId: z.string().regex(/^ct_[a-f0-9]{24}$/).optional(),
      continuityEpoch: z.number().int().min(1).optional(),
      kind: z.string().min(1).max(64),
      prompt: z.string().min(1).max(100000),
      cwd: z.string().max(1000).optional(),
      timeoutMs: z.number().int().min(TIMEOUT_POLICY.minimumMs).optional().describe('check-in hint; never enforced'),
      useCache: z.boolean().default(true),
      cacheTtlMs: z.number().int().min(0).max(86400000).optional(),
      providerBudget: PROVIDER_BUDGET_SCHEMA.nullish(),
      childProcessPolicy: z.object({ maxChildren: z.number().int().min(1).max(256).optional(),
        maxConcurrentTests: z.number().int().min(0).max(256).optional(), action: z.enum(['warn', 'stop']).optional() }).strict().optional(),
      allowedWritePaths: z.array(z.string().min(1).max(1024)).max(128).optional()
        .describe('Optional exact write boundary. Requires a qualified executor; unsupported installations refuse before invocation.'),
      taskTier: z.enum(TASK_TIERS).optional(),
      modelTier: z.enum(MODEL_TIERS).optional(),
      model: z.string().min(1).max(160).optional(),
      execution: EXECUTION_SCHEMA.optional(),
      effort: z.enum(EFFORT_LEVELS).optional(),
      maxEffortOverride: z.boolean().default(false),
      acknowledgeHumanGate: z.boolean().default(false),
    }),
    annotations: EXTERNAL_ACTION,
  }, safeHandler(async (args, context) => {
    const classification = classifyTask(args.prompt);
    const { policy } = loadRoutingData();
    const gateReasons = classification.tags.filter((tag) => policy.neverAutoExecuteTags.includes(tag));
    if (gateReasons.length && !args.acknowledgeHumanGate) {
      return result({
        ok: false,
        blocked: true,
        classification,
        humanGateReasons: gateReasons,
        error: 'High-stakes provider call requires acknowledgeHumanGate=true and remains advisory.',
      }, { isError: true });
    }
    return result(await callProvider({ ...args, signal: context?.mcpReq?.signal }));
  }));

  server.registerTool('route_and_ask', {
    title: 'Route and ask with bounded escalation',
    description: 'Apply deterministic routing, call the first eligible safe provider, and escalate only on typed failure. High-stakes routes require explicit acknowledgement.',
    inputSchema: z.object({
      outputProfile: OUTPUT_PROFILE_SCHEMA.optional(),
      ...GROUNDING_FIELDS,
      task: z.string().min(1).max(100000),
      cwd: z.string().max(1000).optional(),
      preferredProviders: z.array(z.string()).max(8).default([]),
      excludedProviders: z.array(z.string()).max(8).default([]),
      localOnly: z.boolean().default(false),
      maxEscalations: z.number().int().min(0).max(3).default(2),
      timeoutMs: z.number().int().min(TIMEOUT_POLICY.minimumMs).optional().describe('check-in hint; never enforced'),
      useCache: z.boolean().default(true),
      acknowledgeHumanGate: z.boolean().default(false),
      allowModelForDeterministic: z.boolean().default(false),
      allowInputTruncation: z.boolean().default(false).describe('Deprecated compatibility field; semantic input is never truncated, even when true.'),
      providerBudget: PROVIDER_BUDGET_SCHEMA.nullish(),
      effort: z.enum(EFFORT_LEVELS).optional(),
      maxEffortOverride: z.boolean().default(false),
    }),
    annotations: EXTERNAL_ACTION,
  }, safeHandler(async (args, context) => {
    const signal = context?.mcpReq?.signal;
    const requestedDeadlineAt = Date.now() + (args.timeoutMs ?? 30000);
    const route = await getAccountAwareRoute({
      ...args,
      excludedProviders: [...args.excludedProviders, 'powershell'],
      maxProviders: 4,
    }, signal, remainingTime(requestedDeadlineAt, 1));
    if (route.humanGateRequired && !args.acknowledgeHumanGate) {
      return result({ ok: false, blocked: true, route, error: 'High-stakes route requires acknowledgeHumanGate=true and remains advisory.' }, { isError: true });
    }
    if (route.primaryTag === 'deterministic' && route.classification.tier === 'utility' && !args.allowModelForDeterministic) {
      const receipt = appendReceipt({
        event: 'route_execute',
        routeId: route.routeId,
        taskHash: route.classification.taskHash,
        status: 'deterministic_gate',
      });
      // isError, like every other gate here: without it a caller that branches
      // on the MCP failure flag reads the refusal as a successful call with no
      // winner, and never sees the recommendation that explains the remedy.
      return result({
        ok: false,
        blocked: true,
        deterministicGate: true,
        route,
        receiptId: receipt.receiptId,
        recommendation: 'Use the host deterministic shell/file/process tool. Set allowModelForDeterministic=true only when interpretation is actually needed.',
      }, { isError: true });
    }
    const { policy } = loadRoutingData();
    const tierPolicy = policy.tiers[route.classification.tier];
    if (args.task.length > tierPolicy.maxInputChars) {
      const receipt = appendReceipt({
        event: 'route_execute',
        routeId: route.routeId,
        taskHash: route.classification.taskHash,
        status: 'input_budget_gate',
        inputChars: args.task.length,
        maxInputChars: tierPolicy.maxInputChars,
      });
      return result({
        ok: false,
        blocked: true,
        inputBudgetExceeded: true,
        modelInvocation: false,
        physicalAttemptCount: 0,
        tokenUsageSource: 'not_invoked',
        validation: { code: 'prompt_too_large', field: 'task', retryable: false,
          reason: 'Complete task exceeds the routing input limit.', inputChars: args.task.length,
          maxChars: tierPolicy.maxInputChars, inputHash: stableHash(args.task), inputTruncated: false },
        route,
        receiptId: receipt.receiptId,
        inputChars: args.task.length,
        maxInputChars: tierPolicy.maxInputChars,
        recommendation: 'Shorten the complete task or use a suitable full-input provider; input truncation is disabled.',
      }, { isError: true });
    }
    const config = loadCliConfig();
    const tierEscalations = Number.isInteger(tierPolicy.maxEscalations) ? tierPolicy.maxEscalations : 1;
    const candidates = eligibleOneShotKinds(route, config).slice(0, Math.min(args.maxEscalations, tierEscalations) + 1);
    if (!candidates.length) {
      const validation = { code: 'no_eligible_provider', field: 'task', retryable: false,
        reason: 'No ready provider satisfies the required invocation capabilities, task family, complexity, and admission policy.' };
      const accounting = { modelInvocation: false, physicalAttemptCount: 0, tokenUsageSource: 'not_invoked' };
      const receipt = appendReceipt({ event: 'route_execute', routeId: route.routeId,
        taskHash: route.classification.taskHash, status: 'eligibility_gate', failureClass: 'validation', validation, ...accounting });
      return result({ ok: false, blocked: true, status: 'eligibility_gate', error: validation.reason,
        errorCode: validation.code, failureClass: 'validation', validation, route, winner: null, attempts: [],
        ...accounting, receiptId: receipt.receiptId, receiptPersistenceError: receipt.receiptPersistenceError || null }, { isError: true });
    }
    // No caller timeoutMs means no deadline: the run continues until it
    // finishes or is explicitly cancelled, never clamped to a tier default.
    const deadlineAt = args.timeoutMs === undefined ? null : requestedDeadlineAt;
    const rootReceipt = appendReceipt({ event: 'route_execute', routeId: route.routeId, taskHash: route.classification.taskHash, candidates: candidates.map((item) => item.kind), status: 'started' });
    let run = writeRun({
      mode: 'route_and_ask',
      status: 'running',
      taskHash: route.classification.taskHash,
      route,
      members: [],
      parentReceiptId: rootReceipt.receiptId,
      deadlineAt: deadlineAt === null ? null : new Date(deadlineAt).toISOString(),
    });
    const attempts = [];
    for (const candidate of candidates) {
      if (signal?.aborted || (deadlineAt !== null && Date.now() >= deadlineAt)) break;
      const response = await callProvider({
        kind: candidate.kind,
        prompt: args.task,
        outputProfile: args.outputProfile,
        cwd: args.cwd,
        requiresWorkspaceAccess: args.requiresWorkspaceAccess, inlineEvidence: args.inlineEvidence,
        semanticMaxChars: tierPolicy.maxInputChars,
        timeoutMs: args.timeoutMs === undefined ? undefined : remainingTime(deadlineAt),
        collectionMs: remainingTime(deadlineAt),
        useCache: args.useCache,
        parentReceiptId: rootReceipt.receiptId,
        purpose: 'route_and_ask',
        model: candidate.model ?? undefined,
        execution: candidate.execution ?? undefined,
        signal,
        providerBudget: args.providerBudget,
        taskTier: candidate.execution ? undefined : route.classification.tier,
        modelTier: candidate.execution ? undefined : modelTierForTaskTier(route.classification.tier),
        effort: args.effort,
        maxEffortOverride: args.maxEffortOverride,
      });
      attempts.push(response);
      if (response.pending) {
        run = writeRun({ ...run, status: 'pending', members: attempts, deadlineAt: null });
        return result({ ok: false, pending: true, terminal: false, status: 'pending', runId: run.runId,
          attempts, winner: null, pendingTasks: attempts.filter((r) => r.pending), receiptId: rootReceipt.receiptId,
          nextAction: 'Collect the exact task result. No fallback was dispatched.' });
      }
      run = writeRun({ ...run, status: 'running', members: attempts });
      if (providerSucceeded(response)) break;
      // A cwd policy rejection is deterministic and provider-independent.
      // Escalating the unchanged request would only create more zero-invocation
      // receipts; the operator must correct or explicitly enroll the cwd first.
      if (response.modelInvocation === false
        && response.failureClass === 'validation'
        && [CWD_OUTSIDE_ALLOWED_ROOTS, CWD_IDENTITY_CHANGED, 'invalid_output_profile']
          .includes(response.errorCode)) break;
      if (response.failureClass === 'token_budget' || response.stopReason === 'token_budget') break;
      if (signal?.aborted) break;
    }
    const winner = attempts.find(providerSucceeded) || null;
    const cancelled = !!signal?.aborted;
    const deadlineExceeded = !cancelled && !winner && deadlineAt !== null && Date.now() >= deadlineAt;
    const status = cancelled ? 'cancelled' : deadlineExceeded ? 'timed_out' : winner ? 'completed' : 'failed';
    run = writeRun({
      ...run,
      mode: 'route_and_ask',
      status,
      taskHash: route.classification.taskHash,
      route,
      members: attempts,
      parentReceiptId: rootReceipt.receiptId,
    });
    const finalReceipt = appendReceipt({ event: 'route_execute', parentReceiptId: rootReceipt.receiptId, routeId: route.routeId, runId: run.runId, status: run.status, selectedProvider: winner?.kind || null });
    return result({
      ok: !!winner && !cancelled,
      status,
      cancelled,
      deadlineExceeded,
      route,
      winner,
      attempts,
      runId: run.runId,
      runPersistenceError: run.receiptPersistenceError || null,
      receiptId: rootReceipt.receiptId,
      receiptPersistenceError: rootReceipt.receiptPersistenceError || finalReceipt.receiptPersistenceError || null,
    });
  }));

  server.registerTool('run_committee', {
    title: 'Run a bounded multi-provider committee',
    description: 'Fan out independent read-only roles to up to four diverse providers, checkpoint partial results, enforce one overall deadline, and optionally ask one safe chair for a structured agreement/mixed/disagreement assessment. Consensus is never inferred from successful text generation alone.',
    inputSchema: z.object({
      outputProfile: OUTPUT_PROFILE_SCHEMA.optional(),
      ...GROUNDING_FIELDS,
      task: z.string().min(1).max(100000),
      cwd: z.string().max(1000).optional(),
      providers: z.array(z.string()).max(4).default([]),
      excludedProviders: z.array(z.string()).max(8).default([]),
      mode: z.enum(['advisory', 'consensus']).default(loadRoutingData().policy.committee.defaultMode),
      maxProviders: z.number().int().min(1).max(4).default(3),
      localOnly: z.boolean().default(false),
      timeoutMs: z.number().int().min(TIMEOUT_POLICY.minimumMs).optional().describe('check-in hint; never enforced'),
      useCache: z.boolean().default(true),
      synthesisProvider: z.string().max(64).optional(),
      acknowledgeHumanGate: z.boolean().default(false),
      acknowledgeTruncatedEvidence: z.boolean().default(false),
      providerBudget: PROVIDER_BUDGET_SCHEMA.nullish(),
      effort: z.enum(EFFORT_LEVELS).optional(),
      maxEffortOverride: z.boolean().default(false),
    }),
    annotations: EXTERNAL_ACTION,
  }, safeHandler(async (args, context) => {
    const signal = context?.mcpReq?.signal;
    const requestedDeadlineAt = Date.now() + (args.timeoutMs ?? 30000);
    const route = await getAccountAwareRoute({
      task: args.task,
      outputProfile: args.outputProfile,
      cwd: args.cwd, requiresWorkspaceAccess: args.requiresWorkspaceAccess, inlineEvidence: args.inlineEvidence,
      preferredProviders: args.providers,
      excludedProviders: [...args.excludedProviders, 'powershell'],
      localOnly: args.localOnly,
      maxProviders: args.maxProviders,
      committeeMode: args.mode,
      providerBudget: args.providerBudget,
      effort: args.effort,
    }, signal, remainingTime(requestedDeadlineAt, 1));
    if (route.humanGateRequired && !args.acknowledgeHumanGate) {
      return result({ ok: false, blocked: true, route, error: 'High-stakes committee requires acknowledgeHumanGate=true and remains advisory.' }, { isError: true });
    }
    if (args.mode === 'consensus' && args.maxProviders < 2) {
      return result({ ok: false, blocked: true, route, error: 'Consensus mode requires at least two independent members.' }, { isError: true });
    }
    const config = loadCliConfig();
    const { policy } = loadRoutingData();
    const tierPolicy = policy.tiers[route.classification.tier];
    const explicitInvalidMember = (route.fleetState?.groundingSkipped || []).find((row) => row.validation && args.providers.includes(row.kind));
    if (explicitInvalidMember) throw new BridgeError(explicitInvalidMember.validation.reason, { status: 400,
      detail: { failureClass: explicitInvalidMember.validation.code === 'workspace_grounding' ? 'workspace_grounding' : 'validation',
        validation: explicitInvalidMember.validation, model_invocation: false, token_usage_source: 'not_invoked', physical_attempt_count: 0 } });
    const eligible = eligibleOneShotKinds(route, config, {
      selectedOnly: true,
      allowedKinds: args.providers,
    }).slice(0, Math.min(args.maxProviders, tierPolicy.maxProviders));
    if (args.mode === 'consensus' && eligible.length < 2) {
      return result({
        ok: false,
        blocked: true,
        route,
        eligibleProviders: eligible.map((item) => item.kind),
        error: 'Consensus mode requires two eligible providers after readiness, capability, locality, exclusions, and the explicit provider allowlist are applied.',
      }, { isError: true });
    }
    if (!eligible.length) {
      const receipt = appendReceipt({ event: 'committee', routeId: route.routeId, taskHash: route.classification.taskHash, status: 'no_eligible_provider' });
      return result({ ok: false, blocked: true, route, receiptId: receipt.receiptId, error: 'No eligible safe provider matched this committee policy.' }, { isError: true });
    }
    const roles = policy.committee.roles.filter((role) => role !== 'chair');
    const seatPrompts = eligible.map((candidate, index) =>
      rolePrompt(args.task, roles[Math.min(index, roles.length - 1)], route.classification, policy));
    // Validate every complete member packet before starting ANY member.
    // A later seat's deterministic size failure must not waste earlier seats.
    try {
      for (let index = 0; index < eligible.length; index++) {
        const entry = config[eligible[index].kind];
        const limits = promptTransportLimits(entry, entry.oneshot_safe || []);
        preparePrompt(seatPrompts[index], { ...limits,
          maxChars: limits.maxChars === null ? tierPolicy.maxInputChars : Math.min(limits.maxChars, tierPolicy.maxInputChars),
          policyPrefix: typeof entry.oneshot_safe_prompt_prefix === 'string' ? entry.oneshot_safe_prompt_prefix.trim() : '' });
        const candidate = eligible[index];
        const admission = await bridgeRequest('/api/workspace/validate', { method: 'POST', signal,
          timeoutMs: remainingTime(requestedDeadlineAt), actionIdentity: true,
          body: { kind: candidate.kind, prompt: seatPrompts[index], outputProfile:args.outputProfile, cwd: args.cwd,
            requiresWorkspaceAccess: args.requiresWorkspaceAccess, inlineEvidence: args.inlineEvidence,
            requestId: `mcp:${crypto.randomUUID()}`, dangerous: false,
            execution: candidate.execution ?? undefined, model: candidate.model ?? undefined,
            taskTier: candidate.execution ? undefined : route.classification.tier,
            modelTier: candidate.execution ? undefined : modelTierForTaskTier(route.classification.tier),
            effort: args.effort, maxEffortOverride: args.maxEffortOverride, providerBudget: args.providerBudget } });
        const normalized = normalizeWorkspaceAdmission(admission);
        if (!normalized) throw new Error('Malformed live execution admission; committee blocked before dispatch.');
        const admitted = resolveProfileAdmission(seatPrompts[index], args.outputProfile, admission);
        const prepared = validateGroundedInput({ kind: candidate.kind, entry, prompt: admitted.prompt, cwd: args.cwd,
          requiresWorkspaceAccess: args.requiresWorkspaceAccess, inlineEvidence: args.inlineEvidence,
          cwdIdentityHash: normalized.cwdIdentityHash, semanticMaxChars: tierPolicy.maxInputChars });
        if (admitted.promptHash && prepared.evidence.effectiveHash !== admitted.promptHash) throw profileAdmissionError('Local and live prompt policies disagree; committee blocked before dispatch.');
        candidate.execution = normalized.execution;
        if (admitted.profile) candidate.outputProfile = { id:admitted.profile.id, version:admitted.profile.version, digest:admitted.profile.digest };
      }
    } catch (error) {
      const validation = normalizeValidationDiagnostic(error.validation || error.detail?.validation);
      const failure = bridgeFailureResult(error, { kind: null, signal }).sanitized;
      const receipt = appendReceipt({ event: 'committee', routeId: route.routeId,
        taskHash: route.classification.taskHash, status: 'preflight_gate',
        modelInvocation: false, physicalAttemptCount: 0, validation, errorCode: validation?.code || null,
        transportReceiptId: failure.transportReceiptId, tokenUsageSource: 'not_invoked',
        providerRetryCount: 0, transportRetryCount: 0 });
      return result({ ...failure, ok: false, blocked: true, status: 'blocked', members: [], cacheHit: false,
        route, receiptId: receipt.receiptId, errorCode: validation?.code || null,
        error: error.message, validation, inputTruncated: false, modelInvocation: false,
        physicalAttemptCount: 0, tokenUsageSource: 'not_invoked' }, { isError: true });
    }
    // No caller timeoutMs means no deadline: the run continues until it
    // finishes or is explicitly cancelled, never clamped to a tier default.
    const deadlineAt = args.timeoutMs === undefined ? null : requestedDeadlineAt;
    const rootReceipt = appendReceipt({
      event: 'committee',
      routeId: route.routeId,
      taskHash: route.classification.taskHash,
      mode: args.mode,
      providers: eligible.map((item) => item.kind),
      status: 'started',
    });
    let run = writeRun({
      mode: `committee:${args.mode}`,
      status: 'running',
      taskHash: route.classification.taskHash,
      route,
      members: [],
      synthesis: null,
      parentReceiptId: rootReceipt.receiptId,
      deadlineAt: deadlineAt === null ? null : new Date(deadlineAt).toISOString(),
    });
    const membersByIndex = new Array(eligible.length);
    const settledMembers = await Promise.allSettled(eligible.map(async (candidate, index) => {
      const role = roles[Math.min(index, roles.length - 1)];
      let member;
      try {
        if (signal?.aborted) throw signal.reason || new Error('committee cancelled before provider admission');
        if (deadlineAt !== null && Date.now() >= deadlineAt) throw new Error('committee deadline exceeded before provider admission');
        const seatPrompt = seatPrompts[index];
        const response = await callProvider({
          kind: candidate.kind,
          prompt: seatPrompt,
          outputProfile: candidate.outputProfile || args.outputProfile,
          cwd: args.cwd,
          requiresWorkspaceAccess: args.requiresWorkspaceAccess, inlineEvidence: args.inlineEvidence,
          semanticMaxChars: tierPolicy.maxInputChars,
          timeoutMs: args.timeoutMs === undefined ? undefined : remainingTime(deadlineAt),
        collectionMs: remainingTime(deadlineAt),
          useCache: args.useCache,
          parentReceiptId: rootReceipt.receiptId,
          purpose: `committee:${role}`,
          model: candidate.model ?? undefined,
          execution: candidate.execution ?? undefined,
          signal,
          providerBudget: args.providerBudget,
          taskTier: candidate.execution ? undefined : route.classification.tier,
          modelTier: candidate.execution ? undefined : modelTierForTaskTier(route.classification.tier),
          effort: args.effort,
          maxEffortOverride: args.maxEffortOverride,
        });
        member = {
          ...response,
          role,
          inputTruncated: false,
          originalTaskChars: args.task.length,
          seatPromptChars: seatPrompt.length,
          taskSha256: route.classification.taskHash,
        };
      } catch (error) {
        member = { kind: candidate.kind, role, exitCode: -1, droppedOut: true, stdout: '', stderr: error?.message || String(error), failureClass: signal?.aborted ? 'cancelled' : 'adapter_error', cancelled: !!signal?.aborted };
      }
      membersByIndex[index] = member;
      run = writeRun({ ...run, status: 'running', members: membersByIndex.filter(Boolean) });
      return member;
    }));
    const members = settledMembers.map((settled, index) => settled.status === 'fulfilled'
      ? settled.value
      : (membersByIndex[index] || { kind: eligible[index].kind, role: roles[Math.min(index, roles.length - 1)], exitCode: -1, droppedOut: true, stdout: '', stderr: settled.reason?.message || String(settled.reason), failureClass: signal?.aborted ? 'cancelled' : 'adapter_error', cancelled: !!signal?.aborted }));
    if (members.some((member) => member.pending)) {
      run = writeRun({ ...run, status: 'pending', members, deadlineAt: null });
      return result({ ok: false, pending: true, terminal: false, status: 'pending', runId: run.runId,
        members, pendingTasks: members.filter((member) => member.pending), synthesis: null,
        synthesisCompleted: false, consensusAchieved: false, consensusVerdict: 'unknown',
        receiptId: rootReceipt.receiptId, nextAction: 'Collect the exact member tasks before requesting synthesis; no chair was dispatched.' });
    }
    const successes = members.filter(providerSucceeded);
    let synthesis = null;
    let synthesisAssessment = null;
    const memberEvidenceIncomplete = successes.some((member) =>
      member.inputTruncated || member.outputTruncated || member.route?.prompt_truncated);
    let synthesisInputRejected = false;
    if (args.mode === 'consensus' && successes.length >= 2 && !signal?.aborted && (deadlineAt === null || Date.now() < deadlineAt)) {
      const chairKind = args.synthesisProvider || successes[0].kind;
      if (!successes.some((member) => member.kind === chairKind)) {
        synthesis = { kind: chairKind, exitCode: -1, droppedOut: true, stdout: '', stderr: 'synthesisProvider must be one of the successful, policy-eligible committee members', failureClass: 'policy' };
      } else {
        const packet = successes.map((member) => `## ${member.kind} (${member.role})\n${member.stdout}`).join('\n\n');
        const synthesisPrompt = [
          'You are the read-only chair of a multi-provider committee.',
          'Assess actual agreement; successful text generation alone is not consensus. Preserve material disagreements, distinguish evidence from opinion, propose explicit gates, and do not claim implementation.',
          'Return JSON only with this schema:',
          '{"verdict":"agreement|mixed|disagreement","confidence":0.0,"agreements":["..."],"dissent":["..."],"recommendation":"..."}',
          '',
          `ORIGINAL TASK:\n${args.task}`,
          '',
          `MEMBER RESPONSES:\n${packet}`,
        ].join('\n');
        try {
          const entry = config[chairKind];
          const limits = promptTransportLimits(entry, entry.oneshot_safe || []);
          preparePrompt(synthesisPrompt, { ...limits,
            maxChars: limits.maxChars === null ? policy.committee.maxSynthesisChars : Math.min(limits.maxChars, policy.committee.maxSynthesisChars),
            policyPrefix: typeof entry.oneshot_safe_prompt_prefix === 'string' ? entry.oneshot_safe_prompt_prefix.trim() : '' });
        } catch (error) {
          synthesisInputRejected = true;
          synthesis = { kind: chairKind, exitCode: -1, droppedOut: true, stdout: '',
            stderr: error.message, failureClass: 'validation', validation: normalizeGenericValidation(error.validation),
            modelInvocation: false, physicalAttemptCount: 0, tokenUsageSource: 'not_invoked', inputTruncated: false };
        }
        if (!synthesisInputRejected) synthesis = await callProvider({
          kind: chairKind,
          prompt: synthesisPrompt,
          outputProfile: eligible.find(candidate => candidate.kind === chairKind)?.outputProfile || args.outputProfile,
          cwd: args.cwd,
          requiresWorkspaceAccess: args.requiresWorkspaceAccess, inlineEvidence: args.inlineEvidence,
          semanticMaxChars: policy.committee.maxSynthesisChars,
          timeoutMs: args.timeoutMs === undefined ? undefined : remainingTime(deadlineAt),
        collectionMs: remainingTime(deadlineAt),
          useCache: args.useCache,
          parentReceiptId: rootReceipt.receiptId,
          purpose: 'committee:chair',
          model: eligible.find((candidate) => candidate.kind === chairKind)?.model ?? undefined,
          execution: eligible.find((candidate) => candidate.kind === chairKind)?.execution ?? undefined,
          signal,
          providerBudget: args.providerBudget,
          taskTier: eligible.find((candidate) => candidate.kind === chairKind)?.execution ? undefined : route.classification.tier,
          modelTier: eligible.find((candidate) => candidate.kind === chairKind)?.execution ? undefined : modelTierForTaskTier(route.classification.tier),
          effort: args.effort,
          maxEffortOverride: args.maxEffortOverride,
        });
        if (synthesis?.pending) {
          run = writeRun({ ...run, status: 'pending', members, synthesis, deadlineAt: null });
          return result({ ok: false, pending: true, terminal: false, status: 'pending', runId: run.runId,
            members, synthesis, pendingTasks: [synthesis], synthesisCompleted: false, consensusAchieved: false,
            consensusVerdict: 'unknown', receiptId: rootReceipt.receiptId });
        }
        if (providerSucceeded(synthesis)) synthesisAssessment = parseChairAssessment(synthesis.stdout);
      }
    }
    const cancelled = !!signal?.aborted;
    const deadlineExceeded = !cancelled && deadlineAt !== null && Date.now() >= deadlineAt &&
      (successes.length < eligible.length || (args.mode === 'consensus' && !providerSucceeded(synthesis)));
    const synthesisCompleted = args.mode === 'consensus' && providerSucceeded(synthesis);
    // Any truncation on the way in or out — seat prompt clipping, the chair
    // packet, the provider's own prompt cap reported by the bridge, or the
    // sanitized stdout cap — means the committee did not see the whole task.
    const evidenceIncomplete = memberEvidenceIncomplete || synthesisInputRejected || !!synthesis?.outputTruncated || !!synthesis?.route?.prompt_truncated;
    const evidenceComplete = !evidenceIncomplete || args.acknowledgeTruncatedEvidence;
    const consensusMinConfidence = Number(policy.committee.consensusMinConfidence ?? 0.6);
    const allSeatsSucceeded = successes.length === eligible.length;
    const consensusAchieved = args.mode === 'consensus' && successes.length >= 2 && synthesisCompleted &&
      synthesisAssessment?.verdict === 'agreement' && synthesisAssessment.confidence >= consensusMinConfidence &&
      evidenceComplete;
    // "completed" means the whole committee ran on complete evidence. A chair
    // that merely produced text, a dropped seat, or clipped evidence is partial.
    // Acknowledging truncation permits a consensus claim; it does not make the
    // evidence complete, so the status stays partial either way.
    const status = cancelled ? 'cancelled'
      : deadlineExceeded ? (successes.length ? 'partial' : 'timed_out')
        : args.mode === 'consensus'
          ? (synthesisCompleted && synthesisAssessment && allSeatsSucceeded && !evidenceIncomplete
            ? 'completed'
            : successes.length ? 'partial' : 'failed')
          : (allSeatsSucceeded && !evidenceIncomplete ? 'completed' : successes.length ? 'partial' : 'failed');
    const consensusBlockedReasons = args.mode !== 'consensus' ? [] : [
      successes.length < 2 ? 'fewer than two successful independent members' : null,
      !synthesisCompleted ? 'chair seat did not return a usable response' : null,
      synthesisInputRejected ? 'complete chair input exceeded its limit; no chair invocation was made' : null,
      synthesisCompleted && !synthesisAssessment ? 'chair response was not a complete structured verdict' : null,
      synthesisAssessment && synthesisAssessment.verdict !== 'agreement' ? `chair verdict was ${synthesisAssessment.verdict}` : null,
      synthesisAssessment?.verdict === 'agreement' && synthesisAssessment.confidence < consensusMinConfidence
        ? `chair confidence ${synthesisAssessment.confidence} is below the policy floor ${consensusMinConfidence}` : null,
      memberEvidenceIncomplete && !args.acknowledgeTruncatedEvidence ? 'member evidence was truncated and acknowledgeTruncatedEvidence was not set' : null,
    ].filter(Boolean);
    run = writeRun({
      ...run,
      mode: `committee:${args.mode}`,
      status,
      taskHash: route.classification.taskHash,
      route,
      members,
      synthesis,
      synthesisAssessment,
      synthesisCompleted,
      synthesisInputRejected,
      consensusAchieved,
      consensusMinConfidence,
      consensusBlockedReasons,
      evidenceIncomplete,
      allSeatsSucceeded,
      truncatedEvidenceAcknowledged: args.acknowledgeTruncatedEvidence,
      parentReceiptId: rootReceipt.receiptId,
    });
    const finalReceipt = appendReceipt({ event: 'committee', parentReceiptId: rootReceipt.receiptId, routeId: route.routeId, runId: run.runId, status, successfulProviders: successes.map((item) => item.kind), synthesisCompleted, consensusAchieved, consensusVerdict: synthesisAssessment?.verdict || null, consensusConfidence: synthesisAssessment?.confidence ?? null, consensusMinConfidence, evidenceIncomplete });
    return result({
      ok: !cancelled && (args.mode === 'consensus' ? synthesisCompleted : successes.length > 0),
      status,
      cancelled,
      deadlineExceeded,
      synthesisCompleted,
      consensusAchieved,
      synthesisInputRejected,
      consensusVerdict: synthesisAssessment?.verdict || (args.mode === 'consensus' ? 'unknown' : 'not_requested'),
      consensusMinConfidence,
      consensusBlockedReasons,
      synthesisAssessment,
      evidenceIncomplete,
      allSeatsSucceeded,
      truncatedEvidenceAcknowledged: args.acknowledgeTruncatedEvidence,
      route,
      members,
      synthesis,
      runId: run.runId,
      runPersistenceError: run.receiptPersistenceError || null,
      receiptId: rootReceipt.receiptId,
      receiptPersistenceError: rootReceipt.receiptPersistenceError || finalReceipt.receiptPersistenceError || null,
    });
  }));

  server.registerTool('list_agents', {
    title: 'List AI agents and routing tags',
    description: 'List the configured AI providers (PowerShell excluded) with label, model, routing tags, autoRoute opt-in flag, and the last cached readiness snapshot. Never spawns readiness probes.',
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  }, safeHandler(async (_args, context) => result(await bridgeRequest('/api/agents', { signal: context?.mcpReq?.signal }))));

  server.registerTool('set_agent_tags', {
    title: 'Set an agent\'s routing tags',
    description: 'Replace the routing tags for one configured provider and persist them to cli-config.json. Tags are short lowercase labels such as coding, audit, search, or local.',
    inputSchema: z.object({
      providerId: z.string().min(1).max(64),
      tags: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,23}$/)).max(16),
    }),
    annotations: ACTION,
  }, safeHandler(async ({ providerId, tags }) => {
    const response = await bridgeRequest(`/api/agents/${encodeURIComponent(providerId)}/tags`, {
      method: 'POST',
      body: { tags },
      actionIdentity: true,
    });
    const receipt = appendReceipt({ event: 'agent_tags_update', provider: providerId, tags: response.tags, status: 'updated' });
    return result({ ...response, receiptId: receipt.receiptId });
  }));

  server.registerTool('broadcast', {
    title: 'Broadcast one prompt to many providers',
    description: 'Send the same prompt to every matching AI provider in one call. WARNING: this spends quota, credits, or local compute on MULTIPLE provider accounts at once — one broadcast can consume a seat of Claude, Codex, Gemini, Grok, and more simultaneously. Target by explicit providers, by a shared tag, or all:true; tag/all selection always skips opt-in autoRoute:false hosted seats unless they are named explicitly in providers. Calls run with dangerous:false through the same bounded one-shot path and receipts as ask_provider.',
    inputSchema: z.object({
      outputProfile: OUTPUT_PROFILE_SCHEMA.optional(),
      ...GROUNDING_FIELDS,
      prompt: z.string().min(1).max(100000),
      tag: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/).optional(),
      providers: z.array(z.string()).max(16).default([]),
      all: z.boolean().default(false),
      cwd: z.string().max(1000).optional(),
      timeoutMs: z.number().int().min(TIMEOUT_POLICY.minimumMs).optional().describe('check-in hint; never enforced'),
      providerBudget: PROVIDER_BUDGET_SCHEMA.nullish(),
      taskTier: z.enum(TASK_TIERS).optional(),
      modelTier: z.enum(MODEL_TIERS).optional(),
      model: z.string().min(1).max(160).optional(),
      execution: EXECUTION_SCHEMA.optional(),
      effort: z.enum(EFFORT_LEVELS).optional(),
      maxEffortOverride: z.boolean().default(false),
    }),
    annotations: { ...ACTION, openWorldHint: true },
  }, safeHandler(async ({ prompt, tag, providers, all, cwd, timeoutMs, providerBudget, effort, maxEffortOverride, taskTier, modelTier, model, execution, requiresWorkspaceAccess, inlineEvidence, outputProfile }, context) => {
    const response = await bridgeRequest('/api/broadcast', {
      method: 'POST',
      body: {
        prompt, tag, providers, all, cwd, timeoutMs, providerBudget, effort,
        requiresWorkspaceAccess, inlineEvidence, outputProfile,
        maxEffortOverride, taskTier, modelTier, model, execution, dangerous: false,
      },
      timeoutMs: TIMEOUT_POLICY.transportTimeoutMs(timeoutMs),
      signal: context?.mcpReq?.signal,
      actionIdentity: true,
    });
    const results = (response.results || []).map((member) => {
      const output = clip(member.output || '', 16000);
      return { ...member, output: output.text, outputChars: output.originalChars, outputTruncated: output.truncated };
    });
    const receipt = appendReceipt({
      event: 'broadcast',
      providers: response.targets || [],
      runId: response.runId || null,
      inputHash: stableHash(prompt),
      inputChars: prompt.length,
      status: response.status || 'unknown',
      succeededProviders: results.filter((member) => member.ok).map((member) => member.provider),
    });
    return result({ ...response, results, receiptId: receipt.receiptId });
  }));

  const resource = (name, uri, title, description, loader) => {
    server.registerResource(name, uri, { title, description, mimeType: 'application/json', cacheHint: { ttlMs: 5000, cacheScope: 'private' } }, async () => {
      try {
        return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(await loader(), null, 2) }] };
      } catch (error) {
        return {
          contents: [{
            uri,
            mimeType: 'application/json',
            text: JSON.stringify({ ok: false, error: error?.message || String(error) }, null, 2),
          }],
        };
      }
    });
  };
  resource('bridge-health', 'psbridge://health', 'Bridge health', 'Current singleton bridge health.', () => health());
  resource('context', 'psbridge://context', 'AI handoff context', 'Bounded current snapshot of providers, active work, sessions, collaborations, projects, runs, receipts, registry fingerprints, and the tools for retrieving more detail.', () => buildContextBundle({ includeSessionOutput: false, maxMessagesPerCollab: 4, recentRuns: 8, recentReceipts: 12, maxChars: 60000 }));
  resource('provider-index', 'psbridge://providers', 'Provider capability index', 'Operator-maintained provider registry with live readiness, provenance, receipts, references, and limitations.', async () => ({ providers: providerSummaries(await getDiagnostics()), qualificationPolicy: loadRoutingData().evidence.qualificationPolicy }));
  resource('routing-policy', 'psbridge://routing-policy', 'Routing policy', 'Deterministic tiers, budgets, and committee policy.', () => loadRoutingData().policy);
  resource('evidence-index', 'psbridge://evidence', 'Evidence index', 'Primary sources, candidates, benchmark families, and qualification boundaries.', () => loadRoutingData().evidence);
  resource('sessions', 'psbridge://sessions', 'Terminal sessions', 'Current bridge-owned terminal sessions.', () => bridgeRequest('/api/sessions'));
  resource('collabs', 'psbridge://collabs', 'Saved collaborations', 'Saved collaboration room summaries.', () => bridgeRequest('/api/collabs'));
  resource('runs', 'psbridge://runs', 'Recent MCP runs', 'Recent routing and committee run summaries.', () => ({ runs: listRuns(50) }));

  // ---- GitHub integration tools ------------------------------------------
  // Thin clients over /api/github/*. RelayBridge dictates the bump label and
  // reads history; the project repo's version-on-merge.yml Action owns the
  // actual tags/CHANGELOG/Releases. Nothing here can delete or move a tag.

  server.registerTool('github_repo_activity', {
    title: 'GitHub tracking activity',
    description: 'Recent GitHub-integration activity for enrolled repos: checkpoint commits, devlog entries, pushes, draft PRs, bump labels, skipped secrets, and dry-run plans, newest first.',
    inputSchema: z.object({ limit: z.number().int().min(1).max(200).default(50) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ limit }, context) => result(await bridgeRequest(`/api/github/activity?limit=${limit}`, { signal: context?.mcpReq?.signal }))));

  server.registerTool('github_list_versions', {
    title: 'List repo versions',
    description: 'Read the append-only version history of an enrolled repo from its GitHub tags (vX.Y.Z). GitHub is the source of truth; RelayBridge only mirrors it.',
    inputSchema: z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
    annotations: EXTERNAL_READ,
  }, safeHandler(async ({ repo }, context) => result(await bridgeRequest(`/api/github/versions?repo=${encodeURIComponent(repo)}`, { signal: context?.mcpReq?.signal }))));

  server.registerTool('github_show_version', {
    title: 'Show one version',
    description: 'Show commit, author, date, and diffstat for one vX.Y.Z tag of an enrolled repo.',
    inputSchema: z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), tag: z.string().regex(/^v\d+\.\d+\.\d+$/) }),
    annotations: EXTERNAL_READ,
  }, safeHandler(async ({ repo, tag }, context) => result(await bridgeRequest(`/api/github/versions/show?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`, { signal: context?.mcpReq?.signal }))));

  server.registerTool('github_checkout_version', {
    title: 'Roll back to a version (new branch)',
    description: 'Create a NEW local branch from a vX.Y.Z tag in an enrolled repo — the safe rollback path. Does NOT switch the working tree (returns the branch name to check out when ready), never force-resets, never deletes or moves tags.',
    inputSchema: z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), tag: z.string().regex(/^v\d+\.\d+\.\d+$/) }),
    annotations: ACTION,
  }, safeHandler(async ({ repo, tag }) => {
    const response = await bridgeRequest('/api/github/checkout-version', { method: 'POST', body: { repo, tag } });
    const receipt = appendReceipt({ event: 'github_checkout_version', status: 'branched', repo, tag, branch: response.branch });
    return result({ ...response, receiptId: receipt.receiptId });
  }));

  server.registerTool('github_track_run', {
    title: 'Track a working directory now',
    description: 'Manually run the GitHub tracking pass (checkpoint commit, devlog, optional push/draft-PR/label) for an enrolled repo working directory. Honors the repo\'s dryRun and autoPush settings; refuses to commit on the default branch. Tag the prompt/intent with #<issue> and bump:patch|minor|major to associate work.',
    inputSchema: z.object({
      cwd: z.string().min(1).max(1024),
      intent: z.string().max(4000).optional(),
      user: z.string().max(64).optional(),
    }),
    annotations: ACTION,
  }, safeHandler(async ({ cwd, intent, user }) => {
    const response = await bridgeRequest('/api/github/track', { method: 'POST', body: { cwd, intent, user } });
    const receipt = appendReceipt({ event: 'github_track_run', status: response.tracked ? 'tracked' : 'skipped', detail: response.reason || null });
    return result({ ...response, receiptId: receipt.receiptId });
  }));

  server.registerTool('github_link_issue', {
    title: 'How to link a run to an issue',
    description: 'Explains run-association tags. Include "#123" or "issue:123" in a prompt to link the run; "bump:patch|minor|major" or "version:X.Y.Z" to dictate the PR bump label that version-on-merge.yml turns into a real tag on merge.',
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  }, safeHandler(async () => result({
    tags: {
      issue: 'Put #123 or issue:123 anywhere in the prompt/intent.',
      bump: 'bump:patch (default) | bump:minor | bump:major — applied as a PR label.',
      setVersion: 'version:1.4.0 — applied as a set-version:1.4.0 PR label.',
    },
    contract: 'RelayBridge labels the PR; the project repo\'s version-on-merge.yml computes and tags the version on merge. Tags are append-only.',
  })));

  server.registerTool('github_onboard_repo', {
    title: 'Onboard a repo (one action)',
    description: 'Provision the full automation stack into a repo from the canonical templates: claim-on-start.yml, version-on-merge.yml, PR template, CONTRIBUTING snippet, bump labels, and RelayBridge enrollment with safe defaults (autoPush:false). Operates on a branch and opens a DRAFT PR — never merges, never changes branch protection.',
    inputSchema: z.object({
      name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      path: z.string().max(1024).optional(),
    }),
    annotations: ACTION,
  }, safeHandler(async ({ name, path: localPath }) => {
    const response = await bridgeRequest('/api/github/onboard', { method: 'POST', body: { name, path: localPath } });
    const receipt = appendReceipt({ event: 'github_onboard_repo', status: 'draft_pr_opened', repo: name, prNumber: response.prNumber ?? null });
    return result({ ...response, receiptId: receipt.receiptId });
  }));

  // ---- Async tasks --------------------------------------------------------

  // ---- Codex -> Claude staged workflow ----------------------------------
  // These tools deliberately mirror the durable REST state machine one phase
  // at a time.  The workflow ID is the correlation key; callers poll it rather
  // than replaying transcripts or guessing which background task finished.
  const workflowIdSchema = z.string().regex(/^wf_[a-z0-9]+_[a-f0-9]{12}$/);
  const markdownOrListSchema = z.union([
    z.string().min(1).max(24000),
    z.array(z.string().min(1).max(2000)).max(80),
  ]);
  const providerPreferencesSchema = z.object({
    planning: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)).max(16).optional(),
    implementation: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)).max(16).optional(),
    review: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)).max(16).optional(),
    revision: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)).max(16).optional(),
    finalReview: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)).max(16).optional(),
  }).strict();

  server.registerTool('start_codex_claude_pipeline', {
    title: 'Start a phase-gated Codex pipeline',
    description: 'Create one durable phase-gated run. Codex remains orchestrator and primary writer; no provider is called until research is submitted. Use list_pipelines first when duplicate work may already exist.',
    inputSchema: z.object({
      cwd: z.string().min(1).max(1024),
      objective: z.string().min(1).max(12000),
      constraints: markdownOrListSchema.optional(),
      nonGoals: markdownOrListSchema.optional(),
      fileScope: markdownOrListSchema.optional(),
      baseRevision: z.string().max(1024).optional(),
      acceptance: markdownOrListSchema,
      taskTier: z.enum(TASK_TIERS).default('standard'),
      permissionMode: z.enum(['safe', 'full']).optional(),
      acknowledgeFilesystemWrites: z.boolean().optional(),
      providerPreferences: providerPreferencesSchema.optional(),
      profile: z.enum(['codex-claude', 'codex-astra-ultra']).optional().describe('Explicit codex-astra-ultra pins every advisor to Codex/Astra/ultra and keeps all writes external; no Claude fallback.'),
    }),
    annotations: ACTION,
  }, safeHandler(async (input, context) => {
    const permissions = workflowPermissionDefaults(input);
    const response = await bridgeRequest('/api/workflows', {
      method: 'POST', body: { ...input, ...permissions }, signal: context?.mcpReq?.signal, actionIdentity: true,
    });
    return result(response);
  }));

  server.registerTool('list_pipelines', {
    title: 'List Codex-Claude pipelines',
    description: 'List bounded workflow summaries newest first. Check this before starting similar work so an active run is not duplicated.',
    inputSchema: z.object({
      phase: z.enum([
        'scoping', 'research_ready', 'planning', 'plan_ready', 'implementing',
        'implementation_ready', 'reviewing', 'review_ready', 'revising',
        'revision_ready', 'final_reviewing', 'complete', 'failed', 'cancelled',
      ]).optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ phase, limit }, context) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (phase) query.set('phase', phase);
    return result(await bridgeRequest(`/api/workflows?${query}`, { signal: context?.mcpReq?.signal }));
  }));

  server.registerTool('get_pipeline', {
    title: 'Get pipeline status',
    description: 'Read one workflow and its bounded artifacts without dispatching or settling provider work. Follow nextActions; active provider phases require the identity-gated reconcile_pipeline action.',
    inputSchema: z.object({
      runId: workflowIdSchema,
      includeArtifacts: z.boolean().default(true),
    }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ runId, includeArtifacts }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}?includeArtifacts=${includeArtifacts ? 'true' : 'false'}`,
    { signal: context?.mcpReq?.signal },
  ))));

  server.registerTool('reconcile_pipeline', {
    title: 'Reconcile and advance pipeline',
    description: 'Identity-gated status advance for an active workflow. It may settle finished provider work, repair a persisted handoff, or dispatch a due read-only provider retry and therefore can consume provider quota.',
    inputSchema: z.object({
      runId: workflowIdSchema,
      includeArtifacts: z.boolean().default(true),
    }),
    annotations: EXTERNAL_ACTION,
  }, safeHandler(async ({ runId, includeArtifacts }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/reconcile`, {
      method: 'POST', body: { includeArtifacts }, signal: context?.mcpReq?.signal, actionIdentity: true,
    },
  ))));

  server.registerTool('submit_pipeline_research', {
    title: 'Submit Codex research and dispatch planning',
    description: 'Store the compact Codex research brief, then queue one fresh read-only planning task using the persisted profile. Repeated calls are rejected by the phase gate.',
    inputSchema: z.object({
      runId: workflowIdSchema,
      markdown: z.string().min(1).max(100000),
    }),
    annotations: EXTERNAL_ACTION,
  }, safeHandler(async ({ runId, markdown }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/research`, {
      method: 'POST', body: { actor: 'codex', markdown }, signal: context?.mcpReq?.signal, actionIdentity: true,
    },
  ))));

  server.registerTool('claim_pipeline_implementation', {
    title: 'Claim the Codex implementation lease',
    description: 'After planning is ready, give Codex the one writer lease for this canonical workspace. Preserve the returned lease token until completion or renewal.',
    inputSchema: z.object({
      runId: workflowIdSchema,
      actor: z.enum(['codex', 'claude']).default('codex'),
      leaseMs: z.number().int().min(60000).max(86400000).optional(),
    }),
    annotations: ACTION,
  }, safeHandler(async ({ runId, leaseMs, actor }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/implementation/claim`, {
      method: 'POST', body: { actor, ...(leaseMs == null ? {} : { leaseMs }) },
      signal: context?.mcpReq?.signal, actionIdentity: true,
    },
  ))));

  server.registerTool('start_pipeline_implementation', {
    title: 'Start the managed Claude implementation writer',
    description: 'From an accepted plan in a full-permission workflow, queue one Claude initial writer under the exclusive workspace lease. Complex/critical writers request heavy/high; other writers request standard/medium. This is not per-file filesystem confinement. Fable is never a writer.',
    inputSchema: z.object({
      runId: workflowIdSchema,
      leaseMs: z.number().int().min(60000).max(86400000).optional(),
    }).strict(),
    annotations: DESTRUCTIVE,
  }, safeHandler(async ({ runId, leaseMs }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/implementation/start`, {
      method: 'POST', body: { ...(leaseMs === undefined ? {} : { leaseMs }) },
      signal: context?.mcpReq?.signal, actionIdentity: true,
    },
  ))));

  server.registerTool('complete_pipeline_implementation', {
    title: 'Complete Codex implementation and dispatch review',
    description: 'Release Codex\'s writer lease, store exact changed-file and verification evidence, and queue one fresh read-only review using the persisted profile.',
    inputSchema: z.object({
      runId: workflowIdSchema,
      actor: z.enum(['codex', 'claude']).default('codex'),
      leaseToken: z.string().regex(/^[a-f0-9]{64}$/),
      markdown: z.string().min(1).max(100000),
    }),
    annotations: EXTERNAL_ACTION,
  }, safeHandler(async ({ runId, leaseToken, markdown, actor }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/implementation/complete`, {
      method: 'POST', body: { actor, leaseToken, markdown },
      signal: context?.mcpReq?.signal, actionIdentity: true,
    },
  ))));

  server.registerTool('start_pipeline_revision', {
    title: 'Transfer the writer lease to Claude revision',
    description: 'For accepted review findings in a full-permission workflow, queue one Claude revision as the exclusive writer. Complex/critical writers request heavy/high; other writers request standard/medium. Fable is never a writer.',
    inputSchema: z.object({
      runId: workflowIdSchema,
      leaseMs: z.number().int().min(60000).max(86400000).optional(),
      ownedLease: z.boolean().optional().describe('Require a deployment-qualified execution owner; unsupported providers refuse before dispatch.'),
    }),
    annotations: DESTRUCTIVE,
  }, safeHandler(async ({ runId, leaseMs, ownedLease }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/revision/start`, {
      method: 'POST', body: { ...(leaseMs == null ? {} : { leaseMs }), ...(ownedLease === undefined ? {} : { ownedLease }) },
      signal: context?.mcpReq?.signal, actionIdentity: true,
    },
  ))));

  server.registerTool('start_pipeline_final_review', {
    title: 'Dispatch the fresh final review',
    description: 'After an approved review or completed revision, queue an independent read-only final review in a fresh session.',
    inputSchema: z.object({ runId: workflowIdSchema }),
    annotations: EXTERNAL_ACTION,
  }, safeHandler(async ({ runId }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/final-review/start`, {
      method: 'POST', body: {}, signal: context?.mcpReq?.signal, actionIdentity: true,
    },
  ))));

  server.registerTool('claim_pipeline_revision', {
    title: 'Claim the external Codex revision lease',
    description: 'For accepted revision findings in a full-permission workflow, claim the existing exclusive writer lease without dispatching a provider. Keep the returned token for completion or renewal.',
    inputSchema: z.object({ runId: workflowIdSchema, leaseMs: z.number().int().min(60000).max(86400000).optional() }),
    annotations: ACTION,
  }, safeHandler(async ({ runId, leaseMs }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/revision/claim`, {
      method: 'POST', body: { actor: 'codex', ...(leaseMs == null ? {} : { leaseMs }) },
      signal: context?.mcpReq?.signal, actionIdentity: true,
    },
  ))));

  server.registerTool('complete_pipeline_revision', {
    title: 'Complete the external Codex revision',
    description: 'Validate the external writer token, store revision evidence, and release that lease. A fresh final review remains required; this action does not approve or merge anything.',
    inputSchema: z.object({ runId: workflowIdSchema, leaseToken: z.string().regex(/^[a-f0-9]{64}$/), markdown: z.string().min(1).max(100000) }),
    annotations: ACTION,
  }, safeHandler(async ({ runId, leaseToken, markdown }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/revision/complete`, {
      method: 'POST', body: { actor: 'codex', leaseToken, markdown },
      signal: context?.mcpReq?.signal, actionIdentity: true,
    },
  ))));

  server.registerTool('retry_failed_pipeline_provider', {
    title: 'Retry a failed read-only pipeline provider',
    description: 'Recover an older terminal workflow only when its last planning/review task has typed transient failure evidence such as a rate limit, timeout, overload, or bridge interruption. Confirm an interrupted provider process is gone before calling. Writer failures and semantic failures remain terminal; retries are bounded.',
    inputSchema: z.object({ runId: workflowIdSchema }),
    annotations: EXTERNAL_ACTION,
  }, safeHandler(async ({ runId }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/provider/retry`, {
      method: 'POST', body: { actor: 'codex' }, signal: context?.mcpReq?.signal, actionIdentity: true,
    },
  ))));

  server.registerTool('renew_pipeline_writer_lease', {
    title: 'Renew the Codex writer lease',
    description: 'Extend a live Codex implementation lease without changing ownership or phase.',
    inputSchema: z.object({
      runId: workflowIdSchema,
      leaseToken: z.string().regex(/^[a-f0-9]{64}$/),
      leaseMs: z.number().int().min(60000).max(86400000).optional(),
    }),
    annotations: ACTION,
  }, safeHandler(async ({ runId, leaseToken, leaseMs }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/lease/renew`, {
      method: 'POST',
      body: { actor: 'codex', leaseToken, ...(leaseMs == null ? {} : { leaseMs }) },
      signal: context?.mcpReq?.signal,
      actionIdentity: true,
    },
  ))));

  server.registerTool('cancel_pipeline', {
    title: 'Cancel a Codex-Claude pipeline',
    description: 'Cancel a workflow and its queued provider task. A running Claude writer is not cancelled until it exits because releasing its lease early would permit overlapping writers. expiredExternalOwnership intentionally cancels an expired, unbound external Codex writer bound to its exact revision and lease fingerprint; it does not prove the writer process stopped.',
    inputSchema: z.object({
      runId: workflowIdSchema,
      reason: z.string().min(1).max(2000).optional(),
      leaseToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      expiredExternalOwnership: z.object({
        acknowledged: z.literal(true),
        revision: z.number().int().min(1),
        mode: z.enum(['external', 'legacy_absent']),
        actor: z.literal('codex'),
        cwdSha256: z.string().regex(/^[a-f0-9]{64}$/),
        leaseTokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
        acquiredAt: z.number().int().min(0),
        expiresAt: z.number().int().min(0),
      }).strict().optional(),
    }),
    annotations: DESTRUCTIVE,
  }, safeHandler(async ({ runId, reason, leaseToken, expiredExternalOwnership }, context) => result(await bridgeRequest(
    `/api/workflows/${encodeURIComponent(runId)}/cancel`, {
      method: 'POST',
      body: {
        actor: 'codex', ...(reason ? { reason } : {}), ...(leaseToken ? { leaseToken } : {}),
        ...(expiredExternalOwnership ? { expiredExternalOwnership } : {}),
      },
      signal: context?.mcpReq?.signal,
      actionIdentity: true,
    },
  ))));

  for (const spec of [
    { name: 'create_request', schema: requestContract.create, path: () => '/api/requests' },
    { name: 'link_request_workflow', schema: requestContract.link.extend({ requestId: requestContract.id }), path: (id) => `/api/requests/${encodeURIComponent(id)}/workflows` },
    { name: 'record_requirement_evidence', schema: requestContract.evidence.extend({ requestId: requestContract.id }), path: (id) => `/api/requests/${encodeURIComponent(id)}/evidence` },
  ]) {
    server.registerTool(spec.name, {
      title: spec.name.replaceAll('_', ' '),
      description: 'Record a bounded, attributed requirement assertion. Evidence refers to an immutable revision; this is never verified acceptance and does not advance workflows.',
      inputSchema: spec.schema, annotations: ACTION,
    }, safeHandler(async (input, context) => {
      const { requestId, ...rest } = input;
      return result(await bridgeRequest(spec.path(requestId), { method: 'POST',
        body: spec.name === 'create_request' ? input : rest, actionIdentity: true, signal: context?.mcpReq?.signal }));
    }));
  }
  server.registerTool('get_request', {
    title: 'Read requirement assertions', description: 'Read request evidence and optional revision-specific coverage. Assertions are attributed claims, not automatic approval.',
    inputSchema: z.object({ requestId: requestContract.id, revision: requestContract.revision.optional() }).strict(), annotations: READ_ONLY,
  }, safeHandler(async ({ requestId, revision }, context) => result(await bridgeRequest(
    `/api/requests/${encodeURIComponent(requestId)}${revision ? `?revision=${revision}` : ''}`, { signal: context?.mcpReq?.signal }))));
  server.registerTool('list_requests', {
    title: 'List requirement requests', description: 'List bounded request-ledger summaries; queued, implemented and verified are distinct states.',
    inputSchema: z.object({}).strict(), annotations: READ_ONLY,
  }, safeHandler(async (_input, context) => result(await bridgeRequest('/api/requests', { signal: context?.mcpReq?.signal }))));

  const continuityIdSchema = z.string().regex(/^ct_[a-f0-9]{24}$/);
  const continuityCheckpointSchema = z.object(Object.fromEntries(
    ['decisions', 'completed', 'pending', 'files', 'tests', 'nextActions', 'baseRevision']
      .map((key) => [key, z.string().max(12000).optional()]))).strict();
  const continuityOwnerFields = { ownerToken: z.string().regex(/^[a-f0-9]{64}$/), epoch: z.number().int().min(1),
    checkpoint: continuityCheckpointSchema };
  server.registerTool('allocated_credit_status', { title: 'Read included API credit readiness',
    description: 'Read Auto (default), Off or Manual preference and the requested 2% subscription → included credit → reserve policy. Automatic switching is unavailable until provider-enforced grant-only funding exists. No API call, credential value, billing change or purchase.',
    inputSchema: z.object({}).strict(), annotations: READ_ONLY,
  }, safeHandler(async () => result(await bridgeRequest('/api/allocated-credit'))));
  server.registerTool('set_allocated_credit_mode', { title: 'Set included-credit preference',
    description: 'Persist Auto (default), Off or Manual only on explicit selection. Manual requires subscription or included_api_credit; Auto/Off take no target. This is a preference, not an enable switch: API dispatch and automatic switching remain unavailable. Does not change quota protection, running jobs or billing.',
    inputSchema: z.object({ mode: z.enum(['auto', 'off', 'manual']),
      manualTarget: z.enum(['subscription', 'included_api_credit']).nullable().optional() }).strict(), annotations: ACTION,
  }, safeHandler(async (input) => result(await bridgeRequest('/api/settings/allocated-credit', { method: 'PUT', body: input, actionIdentity: true }))));
  server.registerTool('get_continuity_settings', { title: 'Read usage protection settings',
    description: 'Read default-on quota reserve, automatic handoff and dynamic supervision settings without invoking a model.',
    inputSchema: z.object({}).strict(), annotations: READ_ONLY,
  }, safeHandler(async () => result(await bridgeRequest('/api/settings/continuity'))));
  server.registerTool('set_continuity_settings', { title: 'Set usage protection and supervision',
    description: 'Persist usage protection, reserve (2–5 percent), automatic handoff, dynamic supervision and bounded low-tier assessments. Disabled protection does not erase checkpoints or quota evidence.',
    inputSchema: z.object({ usageProtection: z.boolean().optional(), reservePercent: z.number().min(2).max(5).optional(),
      autoHandoff: z.boolean().optional(), dynamicSupervision: z.boolean().optional(), assessorEnabled: z.boolean().optional() }).strict(), annotations: ACTION,
  }, safeHandler(async (input) => result(await bridgeRequest('/api/settings/continuity', { method: 'PUT', body: input, actionIdentity: true }))));
  server.registerTool('native_usage', { title: 'Read native subscription allowance',
    description: 'Read applicable native quota windows, reset, source, freshness and measured percentage depletion. Unknown is not a remaining allowance estimate.',
    inputSchema: z.object({}).strict(), annotations: READ_ONLY,
  }, safeHandler(async () => result(await bridgeRequest('/api/usage/native'))));
  server.registerTool('refresh_native_usage', { title: 'Refresh native allowance without generation',
    description: 'Request a bounded native Codex account RPC, rate-limited to once per minute. No thread, turn, model call or credential read. Claude data is supplied by its passive stream/statusline.',
    inputSchema: z.object({}).strict(), annotations: ACTION,
  }, safeHandler(async () => result(await bridgeRequest('/api/usage/native/refresh', { method: 'POST', body: {}, actionIdentity: true, timeoutMs: 90000 }))));
  server.registerTool('register_coordinator', { title: 'Register a project coordinator and durable handoff',
    description: 'Register once per canonical workspace. External mode continuously checkpoints a cooperating host agent; managed mode launches a bounded read-only delegator through the task queue. For retryable external registration, generate and retain ownerToken before the call and retry with identical inputs. Preserve specific project provider/model restrictions. Managed delegation does not grant write permission.',
    inputSchema: z.object({ cwd: z.string().min(1).max(1024), objective: z.string().min(1).max(12000),
      constraints: z.string().max(12000).optional(), fileScope: z.array(z.string().max(500)).max(128).optional(),
      kind: z.string().min(1).max(64), allowedProviders: z.array(z.string().min(1).max(64)).min(1).max(8),
      model: z.string().min(1).max(160).optional(), accountId: z.string().min(1).max(100).optional(),
      mode: z.enum(['external', 'managed']).default('external'), modelTier: z.enum(['light', 'standard', 'heavy']).default('standard'),
      effort: z.enum(EFFORT_LEVELS).default('medium'), workflowId: workflowIdSchema.optional(), checkpoint: continuityCheckpointSchema.optional(),
      ownerToken: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(), annotations: EXTERNAL_ACTION,
  }, safeHandler(async (input) => result(await bridgeRequest('/api/continuity', { method: 'POST', body: input, actionIdentity: true }))));
  server.registerTool('list_coordinators', { title: 'List durable project coordinators',
    description: 'Read current coordinator, handoff state and ownership generation; status reads never dispatch successors or assessors.',
    inputSchema: z.object({}).strict(), annotations: READ_ONLY,
  }, safeHandler(async () => result(await bridgeRequest('/api/continuity'))));
  server.registerTool('get_coordinator', { title: 'Read one project handoff',
    description: 'Read the complete durable checkpoint and task references by continuity id, without resuming work.',
    inputSchema: z.object({ id: continuityIdSchema }).strict(), annotations: READ_ONLY,
  }, safeHandler(async ({ id }) => result(await bridgeRequest(`/api/continuity/${id}`))));
  server.registerTool('checkpoint_coordinator', { title: 'Save current coordinator decisions and progress',
    description: 'Persist completed/pending work, decisions, files, tests and next actions throughout the project. Retain ownerToken and epoch. If state is awaiting_owner_release, stop new work and prepare to yield before allowance runs out.',
    inputSchema: z.object({ id: continuityIdSchema, ...continuityOwnerFields }).strict(), annotations: ACTION,
  }, safeHandler(async ({ id, ...input }) => result(await bridgeRequest(`/api/continuity/${id}/checkpoint`, { method: 'POST', body: input, actionIdentity: true }))));
  server.registerTool('checkpoint_and_yield', { title: 'Checkpoint and explicitly release the current coordinator',
    description: 'Use only after this host agent and every owned writer have stopped new work. Persist the handoff and explicit release evidence; optionally release an unfinished external pipeline writer using its exact lease token. The bridge cannot stop or change the model of your host chat. A permitted managed successor may be dispatched after release.',
    inputSchema: z.object({ id: continuityIdSchema, ...continuityOwnerFields,
      releaseEvidence: z.string().min(1).max(2000), writerLeaseToken: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(), annotations: EXTERNAL_ACTION,
  }, safeHandler(async ({ id, ...input }) => result(await bridgeRequest(`/api/continuity/${id}/yield`, { method: 'POST', body: input, actionIdentity: true }))));
  server.registerTool('resume_from_checkpoint', { title: 'Take over a released project as an external coordinator',
    description: 'Acquire a new ownership generation after the previous coordinator has physically settled or explicitly released. Requires an originally permitted comparable provider with verified fresh headroom. Supply a new caller-held ownerToken plus expectedEpoch for safe identical retries after a lost response. Omitted model/account retain the current route when kind is unchanged. Returns the durable document and new owner token; does not change this host chat model or grant a writer lease.',
    inputSchema: z.object({ id: continuityIdSchema, kind: z.string().min(1).max(64),
      model: z.string().min(1).max(160).optional(), accountId: z.string().min(1).max(100).optional(),
      ownerToken: z.string().regex(/^[a-f0-9]{64}$/).optional(), expectedEpoch: z.number().int().min(1).optional() }).strict(), annotations: ACTION,
  }, safeHandler(async ({ id, ...input }) => result(await bridgeRequest(`/api/continuity/${id}/resume`, { method: 'POST', body: input, actionIdentity: true }))));

  server.registerTool('list_funding_profiles', {
    title: 'List private organization/project profiles', description: 'Read references, revisions and selection. Profiles do not qualify credits or activate an API transport.',
    inputSchema: z.object({}), annotations: READ_ONLY,
  }, safeHandler(async () => result(await bridgeRequest('/api/funding-profiles'))));
  server.registerTool('set_funding_profile', {
    title: 'Save a funding profile', description: 'Save metadata and a reserved credential reference only. expectedRevision is the current storeRevision; no keys or funding assertions are accepted.',
    inputSchema: z.object({ profile: z.unknown(), expectedRevision: z.number().int().nonnegative() }), annotations: ACTION,
  }, safeHandler(async input => result(await bridgeRequest('/api/funding-profiles', { method: 'POST', body: input, actionIdentity: true }))));
  server.registerTool('remove_funding_profile', {
    title: 'Remove a funding profile', description: 'Remove one profile with a store revision check; does not remove credentials or change provider logins.',
    inputSchema: z.object({ profileId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/), expectedRevision: z.number().int().nonnegative() }), annotations: ACTION,
  }, safeHandler(async ({ profileId, expectedRevision }) => result(await bridgeRequest(`/api/funding-profiles/${encodeURIComponent(profileId)}`, {
    method: 'DELETE', body: { expectedRevision }, actionIdentity: true }))));
  server.registerTool('select_funding_profile', {
    title: 'Select organization/project for new funded requests', description: 'Set or clear the profile default with a store revision check. Existing queued tasks keep their accepted binding.',
    inputSchema: z.object({ profileId: z.string().nullable(), expectedRevision: z.number().int().nonnegative() }), annotations: ACTION,
  }, safeHandler(async input => result(await bridgeRequest('/api/settings/funding-selection', { method: 'PUT', body: input, actionIdentity: true }))));
  server.registerTool('preview_funding_route', {
    title: 'Preview API eligibility and explicit subscription fallback', description: 'No model call. Included API execution remains blocked without provider-enforced grant-only spending. route authorized_prepaid is allowed only with the owner\'s private prepaid permit for one OpenAI profile (read-only API agent, not grant-only, provider hard cap can lag; no purchase, reload or renewal). Subscription fallback still needs normal admission.',
    inputSchema: z.object({ kind: z.enum(['claude', 'codex']), funding: z.unknown(), expectedAccountId: z.string().optional() }), annotations: READ_ONLY,
  }, safeHandler(async input => result(await bridgeRequest('/api/funding-route/preview', { method: 'POST', body: input, actionIdentity: true }))));

  // Unified runs: the request is forwarded unchanged (unknown keys included) so
  // the bridge applies exactly the validation the CLI and HTTP API get.
  // Server-internal fields such as unifiedRun or reserveRelease are refused there.
  const UNIFIED_RUN_ID = z.string().regex(/^ur_[a-f0-9]{24}$/);
  server.registerTool('unified_run_create', {
    title: 'Start a unified run across listed native segments',
    description: 'Carry one objective across the listed native accounts (each with accountId, model and effort; accountId "default" is the existing login). dangerous=true needs acknowledgeFilesystemWrites=true and edits the workspace. advisoryFileScope is shown to the provider but is NOT enforced (writeBoundary advisory_unenforced); exact allowedWritePaths contracts are refused. API segments are read-only and blocked unless grant-only funding is verified; owner-authorized prepaid never applies to unified runs.',
    inputSchema: z.object({
      objective: z.string().min(1).max(20000),
      constraints: z.string().max(12000).optional(),
      advisoryFileScope: z.array(z.string().min(1).max(500)).max(128).optional(),
      cwd: z.string().max(1000).optional(),
      title: z.string().max(120).optional(),
      dangerous: z.boolean().optional(),
      acknowledgeFilesystemWrites: z.boolean().optional(),
      segments: z.array(z.unknown()).min(1).max(8),
    }).passthrough(),
    annotations: { ...DESTRUCTIVE, openWorldHint: true },
  }, safeHandler(async (input, context) => result(await bridgeRequest('/api/unified-runs', {
    method: 'POST', body: input, actionIdentity: true, signal: context?.mcpReq?.signal }))));
  server.registerTool('unified_run_status', {
    title: 'Read a unified run',
    description: 'Read state, segments and writer_diff_summary. Reading may advance a run whose segment has settled. An uncertain writer segment reports workspaceReconciliation with a workspaceEffectsDigest for unified_run_link.',
    inputSchema: z.object({ runId: UNIFIED_RUN_ID }).strict(), annotations: ACTION,
  }, safeHandler(async ({ runId }, context) => result(await bridgeRequest(`/api/unified-runs/${encodeURIComponent(runId)}`, {
    signal: context?.mcpReq?.signal }))));
  server.registerTool('unified_run_resume', {
    title: 'Resume a waiting unified run',
    description: 'Retry a run waiting for quota or for a writer. A terminal run returns its record without any new submit or model call. An uncertain segment is refused; use unified_run_link.',
    inputSchema: z.object({ runId: UNIFIED_RUN_ID }).passthrough(), annotations: { ...ACTION, openWorldHint: true },
  }, safeHandler(async ({ runId, ...body }, context) => result(await bridgeRequest(`/api/unified-runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST', body, actionIdentity: true, signal: context?.mcpReq?.signal }))));
  server.registerTool('unified_run_link', {
    title: 'Continue after an uncertain unified segment',
    description: 'Start exactly one new segment after an uncertain one, only once it is physically settled. A writer run needs the current workspaceEffectsDigest from unified_run_status; confirmDuplicateBillingRisk=true is required when a call may have been sent.',
    inputSchema: z.object({ runId: UNIFIED_RUN_ID, workspaceEffectsDigest: z.string().max(128).optional(),
      confirmDuplicateBillingRisk: z.boolean().optional() }).passthrough(), annotations: { ...DESTRUCTIVE, openWorldHint: true },
  }, safeHandler(async ({ runId, ...body }, context) => result(await bridgeRequest(`/api/unified-runs/${encodeURIComponent(runId)}/link`, {
    method: 'POST', body, actionIdentity: true, signal: context?.mcpReq?.signal }))));

  server.registerTool('unified_run_cancel', {
    title: 'Cancel a unified run safely',
    description: 'Cancel a unified run only when no segment can be running: a waiting run, a segment still queued and never started (verified by its exact intent), or a segment already physically settled. A running, uncertain or unrecorded segment is refused, never stopped or replayed. Cancelled runs never auto-start pending work.',
    inputSchema: z.object({ runId: UNIFIED_RUN_ID }).strict(), annotations: { ...DESTRUCTIVE, openWorldHint: false },
  }, safeHandler(async ({ runId }, context) => result(await bridgeRequest(`/api/unified-runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST', body: {}, actionIdentity: true, signal: context?.mcpReq?.signal }))));

  server.registerTool('submit_task', {
    title: 'Submit a background task',
    description: 'Queue a prompt to a provider and return a task id IMMEDIATELY without waiting for the run. Use for work longer than a chat turn, or when the result should be collectable later from a different surface. Link a collab id to append the result to that shared thread.',
    inputSchema: z.object({
      expectedAccountId: z.string().min(1).max(100).optional(),
      deliveryMode: z.literal('queued').optional().describe('Return a sanitized pending/result handle; taskId must be caller-known for retry without duplicate execution.'),
      taskId: z.string().regex(/^t_[A-Za-z0-9_]{1,120}$/).optional(),
      outputProfile: OUTPUT_PROFILE_SCHEMA.optional(),
      ...GROUNDING_FIELDS,
      continuityId: z.string().regex(/^ct_[a-f0-9]{24}$/).optional(),
      continuityEpoch: z.number().int().min(1).optional(),
      kind: z.string().min(1).max(64), prompt: z.string().min(1).max(100000),
      collab: z.string().max(64).optional(), title: z.string().max(120).optional(),
      cwd: z.string().max(1024).optional(), user: z.string().max(64).optional(),
      timeoutMs: z.number().int().min(TIMEOUT_POLICY.minimumMs).optional().describe('check-in hint; never enforced'),
      providerBudget: PROVIDER_BUDGET_SCHEMA.nullish(),
      notBefore: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      dependsOn: z.array(z.string().regex(/^t_[A-Za-z0-9_]+$/)).max(64).optional(),
      requirementIds: z.array(z.string().min(1).max(120)).max(64).optional(),
      correlation: z.object(Object.fromEntries(['requestId', 'runId', 'invocationId', 'attemptId', 'contractId', 'delegationId']
        .map((key) => [key, z.string().min(1).max(200).optional()]))).strict().optional(),
        taskTier: z.enum(['utility', 'standard', 'complex', 'critical']).optional(),
      modelTier: z.enum(['light', 'standard', 'heavy']).optional(),
      model: z.string().min(1).max(160).optional(),
      execution: EXECUTION_SCHEMA.optional(),
      effort: z.enum(EFFORT_LEVELS).optional(),
      maxEffortOverride: z.boolean().default(false),
      groundingOverride: z.boolean().default(false),
    }),
    annotations: ACTION,
  }, safeHandler(async (input, context) => {
    if (input.deliveryMode === 'queued' && !input.taskId) throw new Error('queued delivery requires a caller-known taskId');
    const response = await bridgeRequest('/api/tasks', { method: 'POST', body: { ...input, source: 'mcp' },
      actionIdentity: true, signal: context?.mcpReq?.signal });
    const receipt = appendReceipt({ event: 'submit_task', status: response.status || 'queued', taskId: response.taskId || response.id, provider: input.kind });
    return result({ ...response, receiptId: receipt.receiptId });
  }));

  server.registerTool('get_task_result', {
    title: 'Collect a sanitized queued result',
    description: 'Read a pending or persisted result by its exact task id without dispatch, retry or acknowledgement. The returned result hash binds the sanitized bytes; completion and delivery acknowledgement are distinct.',
    inputSchema: z.object({ id: z.string().regex(/^t_[A-Za-z0-9_]{1,120}$/) }), annotations: READ_ONLY,
  }, safeHandler(async ({ id }, context) => result(await bridgeRequest(`/api/tasks/${encodeURIComponent(id)}/result`, {
    signal: context?.mcpReq?.signal,
  }))));

  server.registerTool('ack_task_result', {
    title: 'Acknowledge exact queued result bytes',
    description: 'Record that the caller collected this store and result hash. Idempotent; never approves the answer, releases a writer, or replays the task.',
    inputSchema: z.object({ id: z.string().regex(/^t_[A-Za-z0-9_]{1,120}$/), receiptStoreId: z.string().regex(/^[a-f0-9]{64}$/),
      sha256: z.string().regex(/^[a-f0-9]{64}$/) }), annotations: ACTION,
  }, safeHandler(async ({ id, ...body }, context) => result(await bridgeRequest(`/api/tasks/${encodeURIComponent(id)}/result/ack`, {
    method: 'POST', body, actionIdentity: true, signal: context?.mcpReq?.signal,
  }))));

  server.registerTool('get_task', {
    title: 'Get a task result',
    description: 'Fetch one task by id: status (queued/running/done/failed/cancelled/interrupted), full result text, exit code, route and usage. Poll this to collect work submitted earlier from any surface.',
    inputSchema: z.object({ id: z.string().regex(/^t_[A-Za-z0-9_]+$/) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ id }, context) => result(await bridgeRequest(`/api/tasks/${encodeURIComponent(id)}`, { signal: context?.mcpReq?.signal }))));

  server.registerTool('list_tasks', {
    title: 'List tasks',
    description: 'List recent tasks newest-first with status and timing, optionally filtered by collab thread or status.',
    inputSchema: z.object({
      collab: z.string().max(64).optional(),
      status: z.enum(['queued','running','done','failed','cancelled','interrupted']).optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ collab, status, limit }, context) => {
    const q = new URLSearchParams();
    if (collab) q.set('collab', collab);
    if (status) q.set('status', status);
    q.set('limit', String(limit));
    return result(await bridgeRequest(`/api/tasks?${q.toString()}`, { signal: context?.mcpReq?.signal }));
  }));

  server.registerTool('cancel_task', {
    title: 'Cancel a task',
    description: 'Cancel a queued task so it never runs, or mark a running task cancelled so its result is not recorded.',
    inputSchema: z.object({ id: z.string().regex(/^t_[A-Za-z0-9_]+$/) }),
    annotations: ACTION,
  }, safeHandler(async ({ id }) => {
    const response = await bridgeRequest(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} });
    const receipt = appendReceipt({ event: 'cancel_task', status: response.status, taskId: id });
    return result({ ...response, receiptId: receipt.receiptId });
  }));

  server.registerTool('provider_cooldowns', {
    title: 'Which seats are rate limited right now',
    description: 'Seats currently in cooldown after a 429 or overload, with how long is left, why, and whether the window came from the provider\'s Retry-After or our backoff. A readiness probe only proves authentication — this is the quota picture, and it is shared by every client and survives a bridge restart.',
    inputSchema: z.object({}),
    annotations: READ_ONLY,
  }, safeHandler(async (_args, context) => result(await bridgeRequest('/api/cooldowns', { signal: context?.mcpReq?.signal }))));

  // ---- Fuel gauge / usage ------------------------------------------------

  server.registerTool('usage_gauges', {
    title: 'Fuel gauges for every seat',
    description: 'Per quota-seat fuel with provider aliases: percent remaining, burn rate (tokens/hour), projected hours to empty, runs, tokens and shadow cost, plus fleet balance. Provider/model receipts remain separate. Basis is disclosed as vendor_observed, operator_observed, configured estimate, metered, or unmetered; observations include provenance and expiry.',
    inputSchema: z.object({ windowMs: z.number().int().min(60000).max(2592000000).default(86400000) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ windowMs }, context) => result(await bridgeRequest(`/api/usage/gauges?windowMs=${windowMs}`, { signal: context?.mcpReq?.signal }))));

  server.registerTool('usage_totals', {
    title: 'Token and cost totals',
    description: 'Aggregate tokens and runs, with cost split into shadowCostUsd (what subscription runs WOULD have cost at list API rates — the value the plans return) and meteredCostUsd (what actually billed).',
    inputSchema: z.object({ windowMs: z.number().int().min(60000).max(2592000000).default(86400000) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ windowMs }, context) => result(await bridgeRequest(`/api/usage/totals?windowMs=${windowMs}`, { signal: context?.mcpReq?.signal }))));

  server.registerTool('usage_advise', {
    title: 'Which seat should take this work',
    description: 'Given a task tier and capable seats, re-ranks them so the fleet drains evenly and says whether the tier can be safely downgraded to save budget. Never downgrades high-stakes or explicitly-requested work, never below utility. Advisory only — capability wins over economy.',
    inputSchema: z.object({
      tier: z.enum(['deterministic','utility','standard','complex','critical']).default('standard'),
      candidates: z.array(z.object({ seat: z.string().min(1).max(64), rank: z.number().optional(), costClass: z.string().max(24).optional() })).max(20),
      highStakes: z.boolean().default(false),
      explicitProvider: z.boolean().default(false),
      explicitSeat: z.string().min(1).max(64).optional(),
    }),
    annotations: READ_ONLY,
  }, safeHandler(async (input, context) => result(await bridgeRequest('/api/usage/advise', { method: 'POST', body: input, signal: context?.mcpReq?.signal }))));

  server.registerTool('fuel_gauge', {
    title: 'Capacity this bridge can actually observe',
    description: 'Queue depth, active local runs per provider, configured concurrency limits, provider-reported token usage where the provider reports it authoritatively, and recognized vendor quota or rate-limit signals. Fields outside this bridge\'s view are reported as explicit unknowns. This is NOT account-wide real-time quota and never claims to be: usage from other machines, browser sessions, or teammates is invisible here.',
    inputSchema: z.object({ windowMs: z.number().int().min(60000).max(2592000000).default(86400000) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ windowMs }, context) => result(await bridgeRequest(`/api/fuel?windowMs=${windowMs}`, { signal: context?.mcpReq?.signal }))));

  // ---- Delegation and the incident inbox ---------------------------------

  server.registerTool('delegate_tasks', {
    title: 'Delegate a batch of tasks under explicit contracts',
    description: 'Classify and rank several tasks, pick the CHEAPEST capable provider for each, and queue them under a handoff contract naming owned files, cwd, base SHA, tier, model/effort, tool policy, budget, done-when and non-goals. Work queues when capacity is unavailable rather than failing. Overlapping owned files are rejected: exactly one writer per path.',
    inputSchema: z.object({
      tasks: z.array(z.object({
        prompt: z.string().min(1).max(100000),
        objective: z.string().max(4000).optional(),
        title: z.string().max(120).optional(),
        cwd: z.string().max(1024).optional(),
        ...GROUNDING_FIELDS,
        model: z.string().min(1).max(160).optional(),
        modelTier: z.enum(MODEL_TIERS).optional(),
        execution: EXECUTION_SCHEMA.optional(),
        maxEffortOverride: z.boolean().optional(),
        timeoutMs: z.number().int().min(TIMEOUT_POLICY.minimumMs).optional().describe('check-in hint; never enforced'),
        baseSha: z.string().min(1).max(80),
        ownedFiles: z.array(z.string().min(1).max(400)).min(1).max(200),
        doneWhen: z.array(z.string().min(1).max(2000)).min(1).max(40),
        nonGoals: z.array(z.string().max(2000)).max(40).optional(),
        constraints: z.array(z.string().max(2000)).max(40).optional(),
        taskTier: z.enum(['deterministic','utility','standard','complex','critical']).optional(),
        effort: z.enum(EFFORT_LEVELS).optional(),
        kind: z.string().max(64).optional(),
        priority: z.number().int().min(0).max(100).optional(),
        dangerous: z.boolean().default(false),
        acknowledgeFilesystemWrites: z.boolean().default(false),
        providerBudget: PROVIDER_BUDGET_SCHEMA.nullish(),
        toolPolicy: z.object({
          allow: z.array(z.string().max(120)).max(64).optional(),
          deny: z.array(z.string().max(120)).max(64).optional(),
        }).optional(),
        // Accepted only so the bridge can refuse them; Zod would strip them otherwise.
        ...Object.fromEntries(['funding', 'expectedAccountId', ...fundingRouting.FUNDING_ALIASES].map(key => [key, z.unknown().optional()])),
      })).min(1).max(50),
      requestId: z.string().max(200).optional(),
      actor: z.string().max(64).optional(),
      baseSha: z.string().max(80).optional(),
      cwd: z.string().max(1024).optional(),
    }),
    annotations: ACTION,
  }, safeHandler(async (input, context) => {
    const response = await bridgeRequest('/api/delegate', { method: 'POST', body: input, signal: context?.mcpReq?.signal });
    const receipt = appendReceipt({ event: 'delegate_tasks', status: response.status, delegationId: response.delegationId });
    return result({ ...response, receiptId: receipt.receiptId });
  }));

  server.registerTool('get_delegation', {
    title: 'Resume a delegation from any surface',
    description: 'Fetch one delegation by id and refresh every entry against the task queue: contract, correlation ids (request/invocation/attempt/task/receipt), current status, outcome and any pending escalation. This is how another surface picks up delegated work without repeating it.',
    inputSchema: z.object({ id: z.string().regex(/^dlg_[A-Za-z0-9_]+$/) }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ id }, context) => result(await bridgeRequest(`/api/delegations/${encodeURIComponent(id)}`, { signal: context?.mcpReq?.signal }))));

  server.registerTool('list_delegations', {
    title: 'List delegations',
    description: 'Recent delegation batches newest-first with per-entry status counts, including how many entries are waiting on an escalation decision.',
    inputSchema: z.object({
      status: z.enum(['active','awaiting_escalation','settled']).optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ status, limit }, context) => {
    const q = new URLSearchParams();
    if (status) q.set('status', status);
    q.set('limit', String(limit));
    return result(await bridgeRequest(`/api/delegations?${q.toString()}`, { signal: context?.mcpReq?.signal }));
  }));

  server.registerTool('record_delegation_outcome', {
    title: 'Record what a delegated task actually produced',
    description: 'Accept a delegated result, or report observed evidence that it was wrong, empty, partial or failed. Only observed evidence opens an escalation — never "this looked hard". The escalation is created pending; it does not re-dispatch anything until it is approved.',
    inputSchema: z.object({
      id: z.string().regex(/^dlg_[A-Za-z0-9_]+$/),
      taskRef: z.string().min(1).max(120),
      classification: z.enum(['accepted','wrong_result','empty_result','partial_result','failed_result']),
      observed: z.string().max(4000).optional(),
      blockedWithout: z.string().max(2000).optional(),
      kinds: z.array(z.enum(['file_scope','tool_policy','task_tier','model_tier','effort','budget','permission','cwd'])).max(8).optional(),
      attemptsMade: z.number().int().min(0).max(20).optional(),
      actor: z.string().max(64).optional(),
      receiptId: z.string().max(200).optional(),
    }),
    annotations: ACTION,
  }, safeHandler(async ({ id, ...body }) => {
    const response = await bridgeRequest(`/api/delegations/${encodeURIComponent(id)}/outcome`, { method: 'POST', body });
    const receipt = appendReceipt({ event: 'record_delegation_outcome', status: body.classification, delegationId: id });
    return result({ ...response, receiptId: receipt.receiptId });
  }));

  server.registerTool('decide_delegation_escalation', {
    title: 'Approve or deny a pending escalation',
    description: 'The human/delegator gate. Approving widens the contract into a NEW contract with its own id and lineage and requeues the task; denying stops it. Raising task tier, model tier, or write permission requires approverKind=human — a model may never approve its own escalation.',
    inputSchema: z.object({
      id: z.string().regex(/^dlg_[A-Za-z0-9_]+$/),
      taskRef: z.string().min(1).max(120),
      approved: z.boolean(),
      approver: z.string().min(1).max(120),
      approverKind: z.enum(['human','delegator']),
      provider: z.string().max(64).optional(),
      note: z.string().max(2000).optional(),
    }),
    annotations: ACTION,
  }, safeHandler(async ({ id, ...body }) => {
    const response = await bridgeRequest(`/api/delegations/${encodeURIComponent(id)}/escalation`, { method: 'POST', body });
    const receipt = appendReceipt({ event: 'decide_delegation_escalation', status: body.approved ? 'approved' : 'denied', delegationId: id });
    return result({ ...response, receiptId: receipt.receiptId });
  }));

  server.registerTool('list_incidents', {
    title: 'Incidents where a phase produced no usable verdict',
    description: 'Sanitized, deduplicated reports of runs that returned output but no verdict marker, returned nothing, or blocked — each with its exact request, invocation, attempt, task and receipt ids, a classification, and an occurrence count. Raw provider output is never stored; only a digest and a length.',
    inputSchema: z.object({
      status: z.enum(['open','acknowledged']).optional(),
      classification: z.enum(['no_verdict','blocked_verdict','empty_output','plan_not_ready','revision_not_applied','contract_escalation','delegation_escalation']).optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    annotations: READ_ONLY,
  }, safeHandler(async ({ status, classification, limit }, context) => {
    const q = new URLSearchParams();
    if (status) q.set('status', status);
    if (classification) q.set('classification', classification);
    q.set('limit', String(limit));
    return result(await bridgeRequest(`/api/incidents?${q.toString()}`, { signal: context?.mcpReq?.signal }));
  }));

  server.registerTool('acknowledge_incident', {
    title: 'Acknowledge an incident',
    description: 'Mark one incident as handled so it stops surfacing as open. Acknowledging does not retry anything.',
    inputSchema: z.object({
      id: z.string().regex(/^inc_[A-Za-z0-9_]+$/),
      actor: z.string().max(120).optional(),
      note: z.string().max(2000).optional(),
    }),
    annotations: ACTION,
  }, safeHandler(async ({ id, ...body }) => result(await bridgeRequest(`/api/incidents/${encodeURIComponent(id)}/ack`, { method: 'POST', body }))));

  return server;
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  console.error(`[RelayBridge-mcp] stdio adapter ${PACKAGE.version} -> ${BASE_URL.href}`);
  serveStdio(() => buildServer());
  if (process.send) process.send({ type: 'relaybridge_adapter_ready' });
}
