'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./subscription-usage');

const PREFERENCE_MODES = Object.freeze(['auto', 'off', 'manual']);
const MANUAL_TARGETS = Object.freeze(['subscription', 'included_api_credit']);
const DEFAULT_PREFERENCE = Object.freeze({ mode: 'auto', manualTarget: null, source: 'default', updatedAt: null });

function preferenceError(code, message) { return Object.assign(new Error(message), { code }); }

function validateCreditPreference(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['mode', 'manualTarget'].includes(key))
    || !Object.hasOwn(input, 'mode') || !PREFERENCE_MODES.includes(input.mode)
    || (input.mode === 'manual' ? !MANUAL_TARGETS.includes(input.manualTarget)
      : input.manualTarget != null)) {
    // Never echo supplied field names or values: a mistaken input may be a key.
    throw preferenceError('invalid_credit_preference', 'Use auto or off without a target, or manual with subscription or included_api_credit.');
  }
  return { mode: input.mode, manualTarget: input.mode === 'manual' ? input.manualTarget : null };
}

function createCreditPreferences({ dataDir } = {}) {
  const file = path.join(dataDir, 'preference.json');
  let current = { ...DEFAULT_PREFERENCE };
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error('invalid store');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!saved || Array.isArray(saved) || saved.schemaVersion !== 1
      || Object.keys(saved).some((key) => !['schemaVersion', 'mode', 'manualTarget', 'updatedAt'].includes(key))
      || typeof saved.updatedAt !== 'string' || new Date(saved.updatedAt).toISOString() !== saved.updatedAt) throw new Error('invalid store');
    current = { ...validateCreditPreference({ mode: saved.mode, manualTarget: saved.manualTarget }), source: 'stored', updatedAt: saved.updatedAt };
  } catch (error) {
    if (error.code !== 'ENOENT') current = { mode: 'off', manualTarget: null, source: 'invalid_store', updatedAt: null, storeError: 'invalid_preference_store' };
  }
  return {
    get: () => ({ ...current }),
    set(input) {
      const next = { ...validateCreditPreference(input), source: 'stored', updatedAt: new Date().toISOString() };
      try { atomicWrite(file, { schemaVersion: 1, mode: next.mode, manualTarget: next.manualTarget, updatedAt: next.updatedAt }); }
      catch { throw preferenceError('credit_preference_write_failed', 'Could not persist credit preference; the previous preference remains in use.'); }
      current = next;
      return { ...current };
    },
  };
}

function effectiveCreditRoute(preference, ownerAttested = []) {
  const invalid = preference.source === 'invalid_store';
  const apiSelected = preference.mode === 'manual' && preference.manualTarget === 'included_api_credit';
  if (!invalid && ownerAttested.length && (preference.mode === 'auto' || apiSelected)) {
    return {
      route: apiSelected ? 'included_api_credit' : 'subscription_then_included_api_credit', automationAvailable: true, dispatchAllowed: true,
      blockedReason: null, ownerAttested: [...ownerAttested],
      detail: `Owner-attested included API credit for ${ownerAttested.join(', ')}. Requests with funding route included_api_credit run the API agent until the provider reports the credit exhausted; unified runs switch to it at the 2% subscription threshold. Ordinary subscription admission is unchanged.`,
    };
  }
  return {
    route: apiSelected ? 'blocked' : 'subscription_only', automationAvailable: false, dispatchAllowed: false,
    blockedReason: invalid ? 'invalid_preference_store' : preference.mode === 'auto' || apiSelected ? 'grant_only_funding_unverified' : null,
    detail: invalid ? 'Invalid preference store; credit fallback is off until an explicit setting repairs it.'
      : preference.mode === 'auto' ? 'Auto selected; automatic switching unavailable. Ordinary subscription admission is unchanged.'
        : apiSelected ? 'Selected included API route is blocked. No work is dispatched or attributed to API credits; ordinary subscription admission is unchanged.'
          : preference.mode === 'off' ? 'Credit fallback is off; ordinary subscription admission is unchanged.'
            : 'Manual subscription selected; ordinary subscription admission is unchanged.',
  };
}

// This is a readiness contract, not a billing adapter. A key, screenshot,
// estimated budget or operator assertion cannot enforce grant-only spending.
// Dispatch stays blocked unless the owner attests to their billing setup via
// RELAYBRIDGE_INCLUDED_CREDIT_OWNER_ATTESTED (lib/owner-attested-credit.js).
const CREDIT_SECRET_NAMES = Object.freeze([
  'RELAYBRIDGE_ANTHROPIC_CREDIT_API_KEY',
  'RELAYBRIDGE_OPENAI_CREDIT_API_KEY',
]);
const POLICY = Object.freeze({
  thresholdPercent: 2,
  order: Object.freeze(['subscription', 'included_api_credit', 'subscription_reserve', 'stop']),
  reserveRelease: 'only_after_provider_verified_included_credit_exhaustion',
  allowPurchasedCredits: false,
  allowAutoReload: false,
  allowInvoicedUsage: false,
});
const PROVIDERS = Object.freeze({
  claude: Object.freeze({
    environmentVariableName: CREDIT_SECRET_NAMES[0],
    keysUrl: 'https://platform.claude.com/settings/keys',
    eligibleSurface: 'independently_run_api_key_claude_print_or_agent_sdk',
    limitation: 'Cowork and interactive Claude Code extra usage are separate from API credits.',
  }),
  openai: Object.freeze({
    environmentVariableName: CREDIT_SECRET_NAMES[1],
    keysUrl: 'https://platform.openai.com/api-keys',
    eligibleSurface: 'separate_openai_api_agent_required',
    limitation: 'Codex API-key usage is excluded from the linked ChatGPT API-credit benefit.',
  }),
});

function creditSetup(provider) {
  if (!Object.hasOwn(PROVIDERS, provider)) throw new Error('credit setup requires claude or openai');
  const info = PROVIDERS[provider];
  return { provider, ...info, activationAvailable: false, steps: [
    `Open ${info.keysUrl} and sign in yourself; select the organization linked to the subscription.`,
    'Create a restricted API key in that organization only when needed. Save it in a private local secret store; never paste it into chat, prompts, logs or the repository.',
    `The reserved variable ${info.environmentVariableName} is isolated from provider children and does not activate API usage.`,
    'Verify included credit balance and expiry, purchased balance, auto-reload and invoicing. No provider offers enforced grant-only funding. With auto-reload off and no purchased balance, the owner may list this provider in RELAYBRIDGE_INCLUDED_CREDIT_OWNER_ATTESTED in the bridge environment to run included_api_credit until the provider refuses.',
    info.limitation,
  ] };
}

// `prepaid` is the secret-free summary of the owner's private prepaid permit
// (lib/prepaid-authorization.js summarize). It changes only the prepaid view;
// every grant-only field below stays as it was.
// What a provider would have to expose for a grant-only guarantee, and does not.
const GRANT_EVIDENCE_MISSING = Object.freeze({
  openai: Object.freeze(['per_request_funding_source', 'remaining_credit_grant_balance_for_project_key',
    'grant_vs_purchased_split_in_cost_reports (Admin cost reports are post-hoc)']),
  claude: Object.freeze(['promotional_vs_purchased_balance', 'per_request_funding_source',
    'real_time_funding_source (Admin usage and cost reports are post-hoc)']),
});
const grantEvidence = (provider) => ({ state: 'unavailable', missing: [...(GRANT_EVIDENCE_MISSING[provider] ?? GRANT_EVIDENCE_MISSING.claude)] });
// `ownerAttested` lists providers the owner opted into through
// RELAYBRIDGE_INCLUDED_CREDIT_OWNER_ATTESTED (lib/owner-attested-credit.js).
// Empty, every field below is exactly the readiness-only contract.
function allocatedCreditStatus(env = process.env, preference = DEFAULT_PREFERENCE, profiles = null, prepaid = null, promotional = null, ownerAttested = []) {
  const promotionalValid = promotional?.state === 'valid';
  const prepaidValid = prepaid?.state === 'valid';
  const attested = Array.isArray(ownerAttested) ? ownerAttested.filter(p => Object.hasOwn(PROVIDERS, p)) : [];
  const keyPresent = (info) => typeof env[info.environmentVariableName] === 'string' && !!env[info.environmentVariableName].trim();
  return { mode: attested.length ? 'owner_attested' : 'readiness_only', automationAvailable: attested.length > 0, policy: POLICY,
    ...(profiles ? { fundingProfiles: { storeState: profiles.storeState, storeRevision: profiles.storeRevision, selected: profiles.selected,
      profiles: profiles.profiles.map(p => ({ id: p.id, provider: p.provider, revision: p.revision,
        dispatchAllowed: attested.includes(p.provider) && !!p.credentialRef && !!p.creditPeriod && keyPresent(PROVIDERS[p.provider]) })) } } : {}),
    preference: { ...preference }, effective: effectiveCreditRoute(preference, attested),
    subscriptionAdmission: 'unchanged',
    providers: Object.fromEntries(Object.entries(PROVIDERS).map(([provider, info]) => [provider, attested.includes(provider) ? {
      ...info, apiKeyPresent: keyPresent(info),
      fundingVerification: 'owner_attested', dispatchAllowed: keyPresent(info),
      providerConfirmedGrantEvidence: grantEvidence(provider),
      blockedReason: keyPresent(info) ? null : 'api_credential_unbound',
    } : {
      ...info, apiKeyPresent: keyPresent(info),
      fundingVerification: 'unavailable', dispatchAllowed: false,
      providerConfirmedGrantEvidence: grantEvidence(provider),
      blockedReason: 'grant_only_funding_unverified',
    }])),
    apiTransport: prepaidValid ? 'owner_authorized_prepaid_supervised' : attested.length ? 'owner_attested_included_credit' : 'implemented_not_activated',
    detail: attested.length
      ? `Owner-attested included API credit is active for ${attested.join(', ')} (RELAYBRIDGE_INCLUDED_CREDIT_OWNER_ATTESTED). The API agent runs until the provider reports the credit exhausted. This relies on the owner keeping auto-reload off and no purchased balance in the linked organization; RelayBridge does not verify billing. No automatic purchase or billing mutation is implemented.`
      : 'The 2% switching order is recorded, not active. Keys or local configuration cannot enable it. A read-only API agent transport exists but no provider is qualified, so it is never dispatched. No automatic purchase or billing mutation is implemented.',
    ...(prepaid ? { prepaidAuthorization: { ...prepaid },
      prepaidDetail: prepaidValid
        ? 'An owner-authorized prepaid permit allows the explicit authorized_prepaid route for one OpenAI profile until it expires. It is not grant-only. Spending is bounded only by the provider hard cap, whose enforcement can lag and overshoot; there is no local spend accounting and spend from other clients is not seen. No purchase, reload or renewal is performed.'
        : 'No valid owner-authorized prepaid permit; the authorized_prepaid route is blocked.' } : {}),
    ...(promotional ? { promotionalAuthorization: { ...promotional },
      promotionalTransport: promotionalValid ? 'owner_authorized_promotional_supervised' : 'implemented_not_activated',
      promotionalDetail: promotionalValid
        ? 'A supervised, short-lived owner-authorized promotional permit allows the explicit authorized_promotional route for one Claude profile, read-only one-shot runs only, until it expires. It is not grant-only: Anthropic spends promotional credit first, but that order is not billing isolation and purchased balance is not authorized yet can be charged on overshoot. Spending is bounded only by the provider monthly cap, whose enforcement can lag; there is no local spend accounting, and other clients and dashboard changes are not monitored. No purchase, reload or renewal is performed.'
        : 'No valid owner-authorized promotional permit; the authorized_promotional route is blocked.' } : {}),
  };
}

// Reject both the reserved route names and explicit funding claims. Do not let
// generic CLI/HTTP configuration silently turn an unqualified credit route on.
function assertNoAllocatedCreditDispatch(kind, entry = {}, request = {}) {
  const claimsCredit = (value) => value?.funding_route === 'allocated_api_credit'
    || value?.billing_mode === 'allocated_credit_only';
  const keyBindings = [entry?.api_key_env, entry?.credential_env,
    ...(Array.isArray(entry?.api_key_env_aliases) ? entry.api_key_env_aliases : [])];
  const usesReservedKey = keyBindings.some((name) => typeof name === 'string'
    && CREDIT_SECRET_NAMES.includes(name.toUpperCase()));
  if (['claude_credit', 'openai_responses_credit'].includes(kind) || claimsCredit(entry) || claimsCredit(request) || usesReservedKey) {
    const error = new Error('Allocated-credit dispatch is blocked: provider-enforced grant-only funding is unavailable. See docs/ALLOCATED-CREDIT.md.');
    error.code = 'allocated_credit_unavailable';
    throw error;
  }
}

module.exports = { CREDIT_SECRET_NAMES, POLICY, PREFERENCE_MODES, MANUAL_TARGETS, validateCreditPreference,
  createCreditPreferences, allocatedCreditStatus, creditSetup, assertNoAllocatedCreditDispatch };
