import { limitLogin } from '@/modules/auth/login-limit';
import { login } from '@/modules/auth/auth.service';
import { loginSchema } from '@/modules/auth/auth.schemas';
import { setAuthCookiesOn } from '@/modules/auth/cookies';
import { getProductDatabase } from '@/infrastructure/db/client';
import { readStrictJsonBody } from '@/http/json-body';
import { withHandler } from '@/http/handler';
import { success } from '@/http/response';


export const handlePost = withHandler(async (req, ctx) => {
  const input = loginSchema.parse(await readStrictJsonBody(req));
  const db = getProductDatabase();
  const succeeded = await limitLogin(db, req, `user:${input.email}`);
  const result = await login(db, input);
  await succeeded();
  return setAuthCookiesOn(success(result.data, ctx), { access: result.data.access_token, refresh: result.refresh_token, sessionMaxAge: result.session_max_age });
});
