/** `GET /admin/student-profiles/stats` (contracts/openapi/public/student-profile-api.yaml). */
export interface StudentProfileStats {
  profiles: number;
  with_phone: number;
  with_consent: number;
  field_counts: Record<string, number>;
}

export type ExportFormat = 'csv' | 'json';

/** Dates are `YYYY-MM-DD` from the date inputs; `updated_to` covers that whole day. */
export interface ExportRange { updated_from?: string; updated_to?: string }

export type DeliveryStatus = 'pending' | 'sent' | 'failed';
export type DeliveryKind = 'profile.updated' | 'consent.withdrawn';

/** One row of `GET /admin/profile-deliveries`; never carries the payload (it holds the phone number). */
export interface ProfileDelivery {
  delivery_id: string;
  kind: DeliveryKind;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
  profile_revision: number;
  student_ref: string;
}

export interface DeliveryPage { items: ProfileDelivery[]; webhook_configured: boolean }
export interface DeliveryPageMeta { pagination?: { next_cursor: string | null; has_more: boolean } }
