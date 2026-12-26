import { getProductDatabase } from '@/infrastructure/db/client';
import { readStrictJsonBody } from '@/http/json-body';
import { ProductError } from '@/http/errors';
import { withHandler } from '@/http/handler';
import { requireAdmin } from '@/modules/auth/auth.service';
import { success } from '@/http/response';
import { versionCreateSchema } from '@/modules/versions/versions.schemas';
import { createVersion, getCurrentVersion } from '@/modules/versions/versions.service';


export const handleGet = withHandler(async (_req, ctx) => {
  const current = await getCurrentVersion(getProductDatabase());
  if (!current) throw new ProductError(404, 'RES_VERSION_NOT_FOUND', 'No current version');
  return success(current, ctx);
});

export const handlePost = withHandler(async (req, ctx) => {
  await requireAdmin(req);
  const input = versionCreateSchema.parse(await readStrictJsonBody(req));
  return success(await createVersion(getProductDatabase(), input), ctx, 201);
});
