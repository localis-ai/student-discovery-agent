import type { Context, Hono } from 'hono';
import { capturePeer } from './rate-limit';
import { honoHandler } from '@/http/handler';
import { handlePost as LoginPost } from './routes/login';
import { handlePost as RegisterPost } from './routes/register';
import { handlePost as RefreshPost } from './routes/refresh';
import { handlePost as LogoutPost } from './routes/logout';
import { handlePost as AdminLoginPost } from './routes/admin-login';
import { handleGet as sessionGet } from './routes/session';

export function registerAuthRoutes(app: Hono): void {
  app.get('/api/v1/auth/session', honoHandler(sessionGet));
  // Throttled routes need the socket peer to tell callers apart.
  const withPeer = (handle: ReturnType<typeof honoHandler>) => (ctx: Context) => {
    capturePeer(ctx);
    return handle(ctx, async () => {});
  };
  app.post('/api/v1/auth/login', withPeer(honoHandler(LoginPost)));
  app.post('/api/v1/auth/register', withPeer(honoHandler(RegisterPost)));
  app.post('/api/v1/auth/refresh', honoHandler(RefreshPost));
  app.post('/api/v1/auth/logout', honoHandler(LogoutPost));
  app.post('/api/v1/admin/auth/login', withPeer(honoHandler(AdminLoginPost)));
}
