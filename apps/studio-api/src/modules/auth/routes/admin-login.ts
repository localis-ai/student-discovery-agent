import { getProductDatabase } from '@/infrastructure/db/client';
import { limitLogin } from '@/modules/auth/login-limit';
import { adminLogin } from '@/modules/auth/auth.service';
import { adminLoginSchema } from '@/modules/auth/auth.schemas';
import { clearAuthCookiesOn, setAuthCookiesOn } from '@/modules/auth/cookies';
import { readStrictJsonBody } from '@/http/json-body';
import { withHandler } from '@/http/handler';
import { success } from '@/http/response';


// Admin gets an access token only; any user refresh cookie is deleted so it cannot
// silently restore a user session.
export const handlePost = withHandler(async (req, ctx) => {
  const input = adminLoginSchema.parse(await readStrictJsonBody(req));
  const succeeded = await limitLogin(getProductDatabase(), req, `admin:${input.username}`);
  const data = await adminLogin(input);
  await succeeded();
  return clearAuthCookiesOn(setAuthCookiesOn(success(data, ctx), { access: data.access_token }), ['refresh']);
});
