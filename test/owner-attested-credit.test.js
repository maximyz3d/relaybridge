'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OWNER_ATTESTED_ENV, ownerAttestedProviders, ownerAttestedAdapters } = require('../lib/owner-attested-credit');
const { createQualificationAuthority } = require('../lib/api-agent-qualification');
const { resolveFundingRoute, isApiDecision } = require('../lib/funding-routing');
const { allocatedCreditStatus } = require('../lib/allocated-credit');

const profile = {
  id: 'claude-max', provider: 'claude', label: 'Claude Max', revision: 1,
  subscription: { kind: 'claude', accountId: 'acct-main' },
  organization: { ref: 'org-main', label: 'Main' }, project: null,
  credentialRef: { type: 'reserved_env', name: 'RELAYBRIDGE_ANTHROPIC_CREDIT_API_KEY' },
  creditPeriod: { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' },
};
const snapshot = { storeState: 'valid', storeRevision: 1, selected: { profileId: profile.id, profileRevision: 1 }, profiles: [profile] };
const credentialSourceFor = () => () => ({ value: 'test-key', fingerprint: 'fp-test' });
const resolve = (authority, now = Date.parse('2026-11-15T00:00:00.000Z')) => resolveFundingRoute({
  envelope: { route: 'included_api_credit', fallback: 'none' }, snapshot, kind: 'claude', entry: {},
  preference: { mode: 'auto' }, qualificationAuthority: authority, credentialSourceFor, now });

test('opt-in parsing accepts only known providers and dedupes', () => {
  assert.deepEqual(ownerAttestedProviders({}), []);
  assert.deepEqual(ownerAttestedProviders({ [OWNER_ATTESTED_ENV]: '' }), []);
  assert.deepEqual(ownerAttestedProviders({ [OWNER_ATTESTED_ENV]: 'Claude, openai claude bogus' }), ['claude', 'openai']);
  assert.deepEqual(Object.keys(ownerAttestedAdapters({ [OWNER_ATTESTED_ENV]: 'claude' })), ['claude']);
});

test('without opt-in included credit stays blocked', () => {
  const decision = resolve(createQualificationAuthority({ adapters: ownerAttestedAdapters({}) }));
  assert.equal(decision.actual, 'none');
  assert.equal(decision.blockedReason, 'grant_only_funding_unverified');
  assert.equal(isApiDecision(decision), false);
});

test('opted-in provider qualifies included credit inside the credit period', () => {
  const decision = resolve(createQualificationAuthority({ adapters: ownerAttestedAdapters({ [OWNER_ATTESTED_ENV]: 'claude' }) }));
  assert.equal(decision.actual, 'included_api_credit');
  assert.equal(decision.apiDispatchAllowed, true);
  assert.equal(decision.qualification.qualificationId, 'owner_attested:claude:2026-11-01');
  assert.equal(isApiDecision(decision), true);
});

test('opt-in for another provider does not qualify this one, and the period still applies', () => {
  const other = resolve(createQualificationAuthority({ adapters: ownerAttestedAdapters({ [OWNER_ATTESTED_ENV]: 'openai' }) }));
  assert.equal(other.actual, 'none');
  const expired = resolve(createQualificationAuthority({ adapters: ownerAttestedAdapters({ [OWNER_ATTESTED_ENV]: 'claude' }) }),
    Date.parse('2026-12-02T00:00:00.000Z'));
  assert.equal(expired.blockedReason, 'grant_expired');
});

test('without a profileId each seat kind binds its own profile', () => {
  const openaiProfile = { ...profile, id: 'openai-credit', provider: 'openai', subscription: { kind: 'codex', accountId: 'acct-main' },
    credentialRef: { type: 'reserved_env', name: 'RELAYBRIDGE_OPENAI_CREDIT_API_KEY' } };
  const both = { ...snapshot, profiles: [profile, openaiProfile] };
  const authority = createQualificationAuthority({ adapters: ownerAttestedAdapters({ [OWNER_ATTESTED_ENV]: 'claude,openai' }) });
  const run = (kind) => resolveFundingRoute({ envelope: { route: 'included_api_credit', fallback: 'none' }, snapshot: both, kind, entry: {},
    preference: { mode: 'auto' }, qualificationAuthority: authority, credentialSourceFor, now: Date.parse('2026-11-15T00:00:00.000Z') });
  assert.equal(run('claude').requested.profileId, 'claude-max');
  assert.equal(run('codex').requested.profileId, 'openai-credit');
  assert.equal(run('codex').identity.provider, 'openai');
});

test('seat aliases translate to concrete API models; resolveApiModel stays exact', () => {
  const { apiModelForSeatAlias, resolveApiModel } = require('../lib/api-agent-wire');
  assert.equal(apiModelForSeatAlias('claude', 'sonnet'), 'claude-sonnet-5-5');
  assert.equal(apiModelForSeatAlias('claude', 'opus'), 'claude-opus-5-5');
  assert.equal(apiModelForSeatAlias('claude', 'claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(apiModelForSeatAlias('openai', 'sonnet'), 'sonnet');
  assert.equal(apiModelForSeatAlias('claude', 'toString'), 'toString');
  assert.equal(resolveApiModel('claude', apiModelForSeatAlias('claude', 'sonnet')).apiModel, 'claude-sonnet-5-5');
  assert.throws(() => resolveApiModel('claude', 'sonnet'), { code: 'api_model_unmapped' });
});

test('status reports owner attestation and stays unchanged without it', () => {
  const env = { RELAYBRIDGE_ANTHROPIC_CREDIT_API_KEY: 'x' };
  const plain = allocatedCreditStatus(env, { mode: 'auto', manualTarget: null, source: 'default', updatedAt: null }, snapshot);
  assert.equal(plain.mode, 'readiness_only');
  assert.equal(plain.providers.claude.dispatchAllowed, false);
  assert.equal(plain.fundingProfiles.profiles[0].dispatchAllowed, false);
  const attested = allocatedCreditStatus(env, { mode: 'auto', manualTarget: null, source: 'default', updatedAt: null }, snapshot, null, null, ['claude']);
  assert.equal(attested.mode, 'owner_attested');
  assert.equal(attested.providers.claude.fundingVerification, 'owner_attested');
  assert.equal(attested.providers.claude.dispatchAllowed, true);
  assert.equal(attested.providers.openai.dispatchAllowed, false);
  assert.equal(attested.effective.route, 'subscription_then_included_api_credit');
  assert.equal(attested.fundingProfiles.profiles[0].dispatchAllowed, true);
  const off = allocatedCreditStatus(env, { mode: 'off', manualTarget: null, source: 'stored', updatedAt: null }, snapshot, null, null, ['claude']);
  assert.equal(off.effective.dispatchAllowed, false);
  const noKey = allocatedCreditStatus({}, { mode: 'auto', manualTarget: null, source: 'default', updatedAt: null }, snapshot, null, null, ['claude']);
  assert.equal(noKey.providers.claude.blockedReason, 'api_credential_unbound');
});
