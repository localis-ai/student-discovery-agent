import { z } from 'zod';

/**
 * Typed blocks của response chat. Nguồn: docs/openapi/schemas/typed-blocks.yaml.
 * Mọi block đều `.passthrough()`: field mới của cùng version được bỏ qua, không làm hỏng render.
 */

/** ID ổn định từ backend: chữ/số đầu, sau đó `._-`. */
export const idSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

const blockBase = {
  block_id: idSchema,
  schema_version: z.literal(1),
};

export const textBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('text'),
    content: z.string().min(1),
  })
  .passthrough();

/** Markdown của Agent (danh sách, đậm…); runtime đã chặn HTML/ảnh, UI vẫn render qua ChatMarkdown. */
export const markdownBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('markdown'),
    content: z.string().min(1),
  })
  .passthrough();

export const assessmentOptionSchema = z
  .object({ id: idSchema, label: z.string().min(1) })
  .passthrough();

/**
 * v1: đúng 6 câu (`total` = 6). v2 (adaptive, `riasec.mean.bounds.v2`): số câu nằm trong
 * [`min_total`, `max_total`] và `total` chỉ có khi engine đã chốt.
 */
export const assessmentProgressSchema = z
  .object({
    completed: z.number().int().min(0),
    total: z.number().int().min(1).nullable(),
    min_total: z.number().int().min(1).optional(),
    max_total: z.number().int().min(1).optional(),
  })
  .passthrough();

export type AssessmentProgress = z.infer<typeof assessmentProgressSchema>;

/**
 * "Tiến độ 3/6" khi đã biết tổng. Khi engine còn đang quyết định số câu thì chỉ hiện số thứ tự
 * câu đang hỏi ("Câu 4"): dạng "13/12–15" dễ đọc thành vượt quá số câu.
 */
export function progressLabel(progress: AssessmentProgress, type?: string): string {
  const { min_total: min, max_total: max } = progress;
  const total = progress.total ?? (min && min === max ? min : null);
  if (type === 'personality_deep_dive' && total) {
    return `Câu ${Math.min(progress.completed + 1, total)}/${total}`;
  }
  if (total) return `Tiến độ ${progress.completed}/${total}`;
  return `Câu ${progress.completed + 1}`;
}

// Câu hỏi/làm rõ có v1 (6 câu), v2 (adaptive) và v3 (deep dive); cùng field, khác progress.
const assessmentBlockBase = {
  block_id: idSchema,
  schema_version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
};

export const assessmentQuestionBlockSchema = z
  .object({
    ...assessmentBlockBase,
    type: z.literal('assessment_question'),
    activity_id: idSchema,
    question_id: idSchema,
    title: z.string().min(1),
    options: z.array(assessmentOptionSchema).min(2),
    progress: assessmentProgressSchema,
  })
  .passthrough();

export const clarificationCandidateSchema = z
  .object({
    id: idSchema,
    option_id: idSchema,
    label: z.string().min(1),
  })
  .passthrough();

export const assessmentClarificationBlockSchema = z
  .object({
    ...assessmentBlockBase,
    type: z.literal('assessment_clarification'),
    activity_id: idSchema,
    proposal_id: idSchema,
    question_id: idSchema,
    activity_revision: z.number().int().min(0),
    title: z.string().min(1),
    candidates: z.array(clarificationCandidateSchema).min(1),
    progress: assessmentProgressSchema,
  })
  .passthrough();

export const houseSchema = z
  .object({
    house_id: idSchema,
    name: z.string().min(1),
    theme_ref: idSchema,
    mascot_ref: idSchema,
  })
  .passthrough();

export const personalityCardDataSchema = z
  .object({
    display_name: z.string().min(1),
    house: houseSchema,
    strengths: z.array(z.string().min(1)).min(1),
    tendencies: z.array(z.string().min(1)).min(1),
    career_groups: z.array(z.string().min(1)).min(1),
    quote: z.string().min(1),
    is_demo: z.boolean(),
  })
  .passthrough();

export const personalityCardBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('personality_card'),
    activity_id: idSchema,
    result_id: idSchema,
    result_revision: z.number().int().min(1),
    data: personalityCardDataSchema,
  })
  .passthrough();

/** Kiểu nhập của một trường hồ sơ (chat-blocks.md). */
export const profileInputKindSchema = z.enum([
  'enum',
  'multi_enum',
  'province',
  'subject_list',
  'score',
  'subject_scores',
  'text',
  'certificate_list',
]);

export const profileInputSchema = z
  .object({
    kind: profileInputKindSchema,
    options: z.array(z.object({ value: z.string(), label: z.string() }).passthrough()).optional(),
  })
  .passthrough();

export const profileConfirmationFieldSchema = z
  .object({
    field_key: z.string().min(1),
    label: z.string().min(1),
    value: z.unknown(),
    display: z.string(),
    attributes: z.record(z.string(), z.unknown()).optional(),
    input: profileInputSchema,
  })
  .passthrough();

export const profileConfirmationBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('profile_confirmation'),
    proposal_id: idSchema,
    fields: z.array(profileConfirmationFieldSchema).min(1),
    actions: z.array(z.enum(['confirm', 'edit', 'skip'])),
  })
  .passthrough();

export const profileReviewItemSchema = profileConfirmationFieldSchema.extend({
  proposal_id: idSchema,
});

export const profileReviewBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('profile_review'),
    step: z.enum(['career_explore', 'university_match', 'report', 'handoff']),
    lead: z.string().min(1),
    items: z.array(profileReviewItemSchema).min(1),
    actions: z.array(z.enum(['confirm', 'edit'])),
  })
  .passthrough();

export const profileFormAttributeSchema = z
  .object({ key: z.string().min(1), label: z.string().min(1), kind: z.string().min(1) })
  .passthrough();

export const profileFormFieldSchema = z
  .object({
    field_key: z.string().min(1),
    label: z.string().min(1),
    input: profileInputSchema,
    attributes: z.array(profileFormAttributeSchema).optional(),
  })
  .passthrough();

export const profileFormBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('profile_form'),
    form_id: idSchema,
    reason: z.string().optional(),
    fields: z.array(profileFormFieldSchema).min(1),
    actions: z.array(z.enum(['submit', 'skip'])),
  })
  .passthrough();

export const contactInviteBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('contact_invite'),
    invitation_id: idSchema,
    benefit: z.string().min(1),
    actions: z.array(z.enum(['open_form', 'dismiss'])),
  })
  .passthrough();

export const contactAgeGroupSchema = z.enum(['under_16', '16_17', '18_plus']);

export const contactFormBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('contact_form'),
    invitation_id: idSchema.optional(),
    prefill_phone: z.string().optional(),
    policy: z
      .object({
        policy_version: z.string().min(1),
        summary: z.string(),
        scopes: z.array(z.string().min(1)),
      })
      .passthrough(),
    age_groups: z.array(contactAgeGroupSchema).min(1),
  })
  .passthrough();

const nicheSchema = z.object({ niche_id: z.string().min(1), name: z.string().min(1) }).passthrough();

export const occupationListBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('occupation_list'),
    title: z.string().min(1),
    items: z
      .array(
        z
          .object({
            occupation_id: z.string().min(1),
            name: z.string().min(1),
            one_liner: z.string(),
            niches: z.array(nicheSchema).optional(),
          })
          .passthrough(),
      )
      .min(1),
    max_select: z.number().int().min(1),
    selected_ids: z.array(z.string()).optional(),
  })
  .passthrough();

export const occupationCardBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('occupation_card'),
    occupation_id: z.string().min(1),
    title: z.string().min(1),
    parents: z.array(z.string()).optional(),
    sections: z.array(z.object({ key: z.string(), label: z.string(), markdown: z.string() }).passthrough()),
    niches: z.array(nicheSchema).optional(),
    notice: z.string().optional(),
  })
  .passthrough();

export const majorChoicesBlockSchema = z
  .object({
    ...blockBase,
    type: z.literal('major_choices'),
    title: z.string().min(1),
    items: z
      .array(
        z
          .object({
            major_id: z.string().min(1),
            name: z.string().min(1),
            summary: z.string(),
            ihrd_offered: z.boolean(),
          })
          .passthrough(),
      )
      .min(1),
    max_select: z.number().int().min(1),
    selected_ids: z.array(z.string()).optional(),
  })
  .passthrough();

/** Các block UI hiểu. Thêm loại mới = thêm schema ở đây và một nhánh trong BlockRenderer. */
export const knownBlockSchema = z.discriminatedUnion('type', [
  textBlockSchema,
  markdownBlockSchema,
  assessmentQuestionBlockSchema,
  assessmentClarificationBlockSchema,
  personalityCardBlockSchema,
  profileConfirmationBlockSchema,
  profileReviewBlockSchema,
  profileFormBlockSchema,
  contactInviteBlockSchema,
  contactFormBlockSchema,
  majorChoicesBlockSchema,
  occupationListBlockSchema,
  occupationCardBlockSchema,
]);

export type TextBlock = z.infer<typeof textBlockSchema>;
export type MarkdownBlock = z.infer<typeof markdownBlockSchema>;
export type AssessmentQuestionBlock = z.infer<typeof assessmentQuestionBlockSchema>;
export type AssessmentClarificationBlock = z.infer<typeof assessmentClarificationBlockSchema>;
export type PersonalityCardBlock = z.infer<typeof personalityCardBlockSchema>;
export type ProfileConfirmationBlock = z.infer<typeof profileConfirmationBlockSchema>;
export type ProfileReviewBlock = z.infer<typeof profileReviewBlockSchema>;
export type ProfileFormBlock = z.infer<typeof profileFormBlockSchema>;
export type ContactInviteBlock = z.infer<typeof contactInviteBlockSchema>;
export type ContactFormBlock = z.infer<typeof contactFormBlockSchema>;
export type MajorChoicesBlock = z.infer<typeof majorChoicesBlockSchema>;
export type OccupationListBlock = z.infer<typeof occupationListBlockSchema>;
export type OccupationCardBlock = z.infer<typeof occupationCardBlockSchema>;
export type KnownBlock = z.infer<typeof knownBlockSchema>;

/**
 * Block sau khi kiểm tra. `unsupported` là block có type/version không hỗ trợ
 * hoặc sai schema: UI hiển thị thông báo không tương thích, không làm hỏng trang (FR-UI-01).
 */
export type RenderableBlock =
  | { kind: 'known'; block: KnownBlock }
  | { kind: 'unsupported'; blockId: string | null; type: string | null };

export function parseBlock(raw: unknown): RenderableBlock {
  const result = knownBlockSchema.safeParse(raw);
  if (result.success) return { kind: 'known', block: result.data };

  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    kind: 'unsupported',
    blockId: typeof obj.block_id === 'string' ? obj.block_id : null,
    type: typeof obj.type === 'string' ? obj.type : null,
  };
}
