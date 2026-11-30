'use strict';

// Owner-attested included API credit.
//
// Neither Anthropic nor OpenAI exposes per-request funding source or a
// grant-versus-purchased balance, so a provider-enforced grant-only guarantee
// cannot be obtained. Both providers do stop serving requests once the monthly
// included credit is used up, provided the organization has no purchased
// balance and auto-reload is off. The owner may attest to that configuration
// by listing providers in RELAYBRIDGE_INCLUDED_CREDIT_OWNER_ATTESTED in the
// bridge's own environment (systemd EnvironmentFile or shell), for example
// `claude` or `claude,openai`. Each listed provider then gets a qualification
// adapter, so `included_api_credit` dispatches until the provider itself
// reports the credit exhausted (funding_exhausted / account_credit_low).
//
// Only the bridge environment, read once at startup, can opt in. HTTP, MCP,
// settings and request bodies still cannot supply a qualification. The
// attestation is the owner's: RelayBridge does not verify billing settings.

const OWNER_ATTESTED_ENV = 'RELAYBRIDGE_INCLUDED_CREDIT_OWNER_ATTESTED';
const PROVIDERS = Object.freeze(['claude', 'openai']);
const LIMITATIONS = Object.freeze([
  'Owner attestation, not provider-enforced grant-only funding.',
  'Spending stops only when the provider refuses the request; purchased balance or auto-reload in the organization would be charged.',
  'Spend by other clients or keys in the organization is not seen.',
]);

function ownerAttestedProviders(env = process.env) {
  const raw = typeof env?.[OWNER_ATTESTED_ENV] === 'string' ? env[OWNER_ATTESTED_ENV] : '';
  return Object.freeze([...new Set(raw.toLowerCase().split(/[\s,]+/).filter(p => PROVIDERS.includes(p)))]);
}

function ownerAttestedAdapters(env = process.env) {
  const adapters = {};
  for (const provider of ownerAttestedProviders(env)) {
    adapters[provider] = ({ profile }) => {
      const start = profile?.creditPeriod?.start;
      if (typeof start !== 'string' || !start) return { qualified: false, reason: 'credit_period_missing' };
      return { qualified: true, qualificationId: `owner_attested:${provider}:${start.slice(0, 10)}` };
    };
  }
  return Object.freeze(adapters);
}

module.exports = { OWNER_ATTESTED_ENV, LIMITATIONS, ownerAttestedProviders, ownerAttestedAdapters };
