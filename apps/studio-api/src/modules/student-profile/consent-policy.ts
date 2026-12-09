// Static JSON import: inlined by esbuild at build time, like the profile catalogs.
import consentPolicyJson from '../../../../../contracts/catalogs/consent-policy.json';

export const CONSENT_SCOPES = ['contact', 'profile', 'personality', 'interests'] as const;
export type ConsentScope = (typeof CONSENT_SCOPES)[number];

/** The consent text the student agrees to (FR-024/FR-026). Only the current version can be granted. */
export interface ConsentPolicy {
  policy_version: string;
  /** Not yet approved by legal; the UI may show a "bản nháp" marker. */
  draft: boolean;
  /** Scopes offered by default; `contact` is always required. */
  scopes: ConsentScope[];
  /** 1-2 sentences for the chat contact_form block (`policy.summary`). */
  summary: string;
  text_markdown: string;
}

function load(raw: unknown): ConsentPolicy {
  const p = raw as Partial<ConsentPolicy>;
  const ok = typeof p.policy_version === 'string' && p.policy_version.length > 0
    && typeof p.draft === 'boolean'
    && typeof p.summary === 'string' && p.summary.length > 0
    && typeof p.text_markdown === 'string' && p.text_markdown.length > 0
    && Array.isArray(p.scopes) && p.scopes.includes('contact')
    && p.scopes.every((s) => (CONSENT_SCOPES as readonly string[]).includes(s));
  if (!ok) throw new Error('contracts/catalogs/consent-policy.json is invalid');
  return Object.freeze({ ...p, scopes: Object.freeze([...p.scopes!]) }) as ConsentPolicy;
}

export const currentConsentPolicy: ConsentPolicy = load(consentPolicyJson);

/** Compact form carried in the runtime snapshot so the runtime can fill a contact_form block itself. */
export const consentSnapshot = (policy: ConsentPolicy = currentConsentPolicy) =>
  ({ policy_version: policy.policy_version, summary: policy.summary, scopes: [...policy.scopes] });
