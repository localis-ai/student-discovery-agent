/** What the student types themselves: a chat form submit and the profile screen edit. */
import { ProductError } from '@/http/errors';
import type { ProductExecutor } from '@/infrastructure/db/client';
import { catalog as defaultCatalog } from './catalog';
import type { ProfileInteractionHandler, SubmitProfileFormPayload } from './interaction.schemas';
import { isStudentEditable } from './presentation';
import { invalidValue } from './profile-errors';
import { groupValues } from './profile-values';
import { checkProfileRevision, writeFormValues, type ProfileWriteResult } from './profile-writes';
import { lockOwnerProfile } from './student-profile.repository';

/**
 * `submit_profile_form`: the student typed the values (source `student_form`). Forms have no stored row; the
 * submit is validated by field key (student-editable catalog fields only) and every value is normalized.
 * Attribute keys sit flat in `values` next to their field; an attribute without its field in the same submit
 * attaches to the stored value (422 attribute_without_value when there is none).
 */
export const submitForm: ProfileInteractionHandler<SubmitProfileFormPayload> = async (tx, ctx, payload) => {
  groupValues(payload.values); // unknown keys fail before the lock
  await lockOwnerProfile(tx, ctx.ownerId);
  await checkProfileRevision(tx, ctx.ownerId, payload.expected_profile_revision);
  const result = await writeFormValues(tx, { ownerId: ctx.ownerId, actor: 'student', conversationId: ctx.conversationId, values: payload.values });
  return { action: 'submit_profile_form', ...result };
};

export interface PatchProfileInput {
  expected_profile_revision?: number;
  set?: Record<string, unknown>;
  clear?: string[];
}

const NOT_EDITABLE_MESSAGE = 'Phần tính cách được tạo từ bài trắc nghiệm nên bạn không sửa hoặc xóa trực tiếp được nhé.';

/**
 * Profile screen edit (US5, FR-040): `set` values (attributes flat, as in chat forms) and `clear` keys, source
 * `student_form`, one revision bump. Personality keys -> 422 VAL_INVALID_REQUEST with a friendly message; unknown keys ->
 * 422 VAL_INVALID_PROFILE_VALUE; a key both set and cleared -> 422. Revision mismatch -> 409 CONFLICT_REVISION.
 */
export async function patchProfile(tx: ProductExecutor, ownerId: string, input: PatchProfileInput): Promise<ProfileWriteResult> {
  const set = input.set ?? {};
  const clear = input.clear ?? [];
  if (Object.keys(set).length === 0 && clear.length === 0) {
    throw new ProductError(422, 'VAL_INVALID_REQUEST', 'Bạn chưa thay đổi gì để lưu.', false, { reason: 'empty_patch' });
  }
  const notEditable = (key: string) => {
    const def = defaultCatalog.getField(key);
    return def !== undefined && !isStudentEditable(def);
  };
  for (const key of [...Object.keys(set), ...clear]) {
    if (notEditable(key)) {
      throw new ProductError(422, 'VAL_INVALID_REQUEST', NOT_EDITABLE_MESSAGE, false, { field_key: key, reason: 'personality_read_only' });
    }
  }
  for (const key of clear) if (!defaultCatalog.hasField(key)) throw invalidValue('unknown profile field', key);
  const setParents = new Set(groupValues(set).keys());
  for (const key of clear) {
    if (setParents.has(key)) throw invalidValue('set_and_clear', key);
  }
  await lockOwnerProfile(tx, ownerId);
  await checkProfileRevision(tx, ownerId, input.expected_profile_revision);
  return writeFormValues(tx, { ownerId, actor: 'student', conversationId: null, values: set, clear });
}
