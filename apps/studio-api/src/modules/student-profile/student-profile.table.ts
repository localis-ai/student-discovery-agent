import { boolean, index, integer, jsonb, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';
import { productSchema } from '@/infrastructure/db/product-schema';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** `product.student_profiles` - one row per anonymous owner, created lazily on first write. */
export const studentProfiles = productSchema.table('student_profiles', {
  owner_id: text('owner_id').primaryKey(),
  profile_revision: integer('profile_revision').notNull().default(1),
  personality_status: text('personality_status').notNull().default('none'),
  created_at: ts('created_at').defaultNow().notNull(),
  updated_at: ts('updated_at').defaultNow().notNull(),
});

/** `product.student_profile_fields` - one confirmed, normalized value per (owner, field_key). */
export const studentProfileFields = productSchema.table(
  'student_profile_fields',
  {
    owner_id: text('owner_id').notNull().references(() => studentProfiles.owner_id, { onDelete: 'cascade' }),
    field_key: text('field_key').notNull(),
    value: jsonb('value').$type<unknown>().notNull(),
    attributes: jsonb('attributes').$type<Record<string, unknown>>().notNull().default({}),
    source: text('source').notNull(),
    field_revision: integer('field_revision').notNull().default(1),
    catalog_version: text('catalog_version').notNull(),
    proposal_id: text('proposal_id'),
    conversation_id: text('conversation_id'),
    confirmed_at: ts('confirmed_at').defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.owner_id, t.field_key] })],
);

/** `product.profile_proposals` - fields the assistant proposed, pending student confirmation. */
export const profileProposals = productSchema.table(
  'profile_proposals',
  {
    proposal_id: text('proposal_id').primaryKey(),
    owner_id: text('owner_id').notNull(),
    conversation_id: text('conversation_id').notNull(),
    response_id: text('response_id').notNull(),
    target_step: text('target_step'),
    fields: jsonb('fields').$type<unknown[]>().notNull(),
    base_field_revisions: jsonb('base_field_revisions').$type<Record<string, number>>().notNull().default({}),
    status: text('status').notNull().default('pending'),
    expires_at: ts('expires_at').notNull(),
    created_at: ts('created_at').defaultNow().notNull(),
    resolved_at: ts('resolved_at'),
  },
  (t) => [index('profile_proposals_owner_conv_status_idx').on(t.owner_id, t.conversation_id, t.status)],
);

/** `product.profile_skip_markers` - fields the student declined to answer in a conversation. */
export const profileSkipMarkers = productSchema.table(
  'profile_skip_markers',
  {
    owner_id: text('owner_id').notNull(),
    conversation_id: text('conversation_id').notNull(),
    field_key: text('field_key').notNull(),
    created_at: ts('created_at').defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.owner_id, t.conversation_id, t.field_key] })],
);

/** `product.student_contacts` - at most one phone (E.164) per owner; replaced on re-entry. */
export const studentContacts = productSchema.table('student_contacts', {
  owner_id: text('owner_id').primaryKey(),
  phone_e164: text('phone_e164').notNull(),
  verification_status: text('verification_status').notNull().default('unverified'),
  verified_at: ts('verified_at'),
  age_group: text('age_group').notNull(),
  guardian_confirmed: boolean('guardian_confirmed').notNull().default(false),
  updated_at: ts('updated_at').defaultNow().notNull(),
});

/** `product.consent_records` - immutable grant/withdraw log. */
export const consentRecords = productSchema.table(
  'consent_records',
  {
    consent_id: text('consent_id').primaryKey(),
    owner_id: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    policy_version: text('policy_version').notNull(),
    scopes: text('scopes').array().notNull().default([]),
    age_group: text('age_group'),
    guardian_confirmed: boolean('guardian_confirmed'),
    source: text('source').notNull(),
    conversation_id: text('conversation_id'),
    created_at: ts('created_at').defaultNow().notNull(),
  },
  (t) => [index('consent_records_owner_created_idx').on(t.owner_id, t.created_at)],
);

/** `product.contact_invitations` - each time the chat offered (or the student requested) contact capture. */
export const contactInvitations = productSchema.table(
  'contact_invitations',
  {
    invitation_id: text('invitation_id').primaryKey(),
    owner_id: text('owner_id').notNull(),
    conversation_id: text('conversation_id').notNull(),
    turn_index: integer('turn_index').notNull(),
    trigger: text('trigger').notNull(),
    proactive: boolean('proactive').notNull(),
    outcome: text('outcome').notNull().default('shown'),
    created_at: ts('created_at').defaultNow().notNull(),
    resolved_at: ts('resolved_at'),
  },
  (t) => [index('contact_invitations_conversation_idx').on(t.conversation_id)],
);

/** `product.profile_deliveries` - outbox of profile exports / consent withdrawals to the partner. */
export const profileDeliveries = productSchema.table(
  'profile_deliveries',
  {
    delivery_id: text('delivery_id').primaryKey(),
    owner_id: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    profile_revision: integer('profile_revision').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    next_attempt_at: ts('next_attempt_at').defaultNow().notNull(),
    last_error: text('last_error'),
    created_at: ts('created_at').defaultNow().notNull(),
    sent_at: ts('sent_at'),
  },
  (t) => [index('profile_deliveries_status_next_idx').on(t.status, t.next_attempt_at)],
);
