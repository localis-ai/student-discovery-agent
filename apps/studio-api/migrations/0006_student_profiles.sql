CREATE TABLE IF NOT EXISTS product.student_profiles (
  owner_id TEXT PRIMARY KEY,
  profile_revision INTEGER NOT NULL DEFAULT 1 CHECK (profile_revision >= 1),
  personality_status TEXT NOT NULL DEFAULT 'none' CHECK (personality_status IN ('none', 'current', 'updating')),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS product.student_profile_fields (
  owner_id TEXT NOT NULL REFERENCES product.student_profiles(owner_id) ON DELETE CASCADE,
  field_key TEXT NOT NULL,
  value JSONB NOT NULL,
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  source TEXT NOT NULL CHECK (source IN ('student_confirmed', 'student_form', 'assessment')),
  field_revision INTEGER NOT NULL DEFAULT 1 CHECK (field_revision >= 1),
  catalog_version TEXT NOT NULL,
  proposal_id TEXT,
  conversation_id TEXT,
  confirmed_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
  PRIMARY KEY (owner_id, field_key)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS product.profile_proposals (
  proposal_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  response_id TEXT NOT NULL,
  target_step TEXT CHECK (target_step IS NULL OR target_step IN ('career_explore', 'university_match', 'report', 'handoff', 'enrichment')),
  fields JSONB NOT NULL,
  base_field_revisions JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'skipped', 'expired', 'superseded')),
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
  resolved_at TIMESTAMP WITH TIME ZONE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS profile_proposals_owner_conv_status_idx
  ON product.profile_proposals (owner_id, conversation_id, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS product.profile_skip_markers (
  owner_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
  PRIMARY KEY (owner_id, conversation_id, field_key)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS product.student_contacts (
  owner_id TEXT PRIMARY KEY,
  phone_e164 TEXT NOT NULL CHECK (phone_e164 ~ '^\+84(3|5|7|8|9)\d{8}$'),
  verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('unverified', 'verified')),
  verified_at TIMESTAMP WITH TIME ZONE,
  age_group TEXT NOT NULL CHECK (age_group IN ('under_16', '16_17', '18_plus')),
  guardian_confirmed BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
  CONSTRAINT student_contacts_guardian_check CHECK (age_group <> 'under_16' OR guardian_confirmed)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS product.consent_records (
  consent_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('grant', 'withdraw')),
  policy_version TEXT NOT NULL,
  scopes TEXT[] NOT NULL DEFAULT '{}',
  age_group TEXT,
  guardian_confirmed BOOLEAN,
  source TEXT NOT NULL CHECK (source IN ('chat', 'profile_screen')),
  conversation_id TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS consent_records_owner_created_idx
  ON product.consent_records (owner_id, created_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS product.contact_invitations (
  invitation_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('assessment_completed', 'school_suggested', 'fee_answered', 'repeated_interest', 'student_requested')),
  proactive BOOLEAN NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'shown' CHECK (outcome IN ('shown', 'opened', 'submitted', 'dismissed')),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
  resolved_at TIMESTAMP WITH TIME ZONE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS contact_invitations_conversation_idx
  ON product.contact_invitations (conversation_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS product.profile_deliveries (
  delivery_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('profile.updated', 'consent.withdrawn')),
  profile_revision INTEGER NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
  last_error TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
  sent_at TIMESTAMP WITH TIME ZONE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS profile_deliveries_status_next_idx
  ON product.profile_deliveries (status, next_attempt_at);
