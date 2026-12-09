import { serve } from '@hono/node-server';
import { createApp } from './app';
import { closeProductDatabase } from './infrastructure/db/client';
import { startProfileDispatcher } from './modules/student-profile/outbox-runner';

const port = Number(process.env.PORT ?? 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535');

const server = serve({ fetch: createApp().fetch, port, hostname: '0.0.0.0' });
// Partner webhook outbox: boot scan + every 30 s + kicks after commits (no-op unless PROFILE_WEBHOOK_ENABLED=true).
const stopProfileDispatcher = startProfileDispatcher();
const shutdown = () => {
  const dispatcherStopped = stopProfileDispatcher();
  server.close(() => {
    void dispatcherStopped
      .then(() => closeProductDatabase())
      .catch((error: unknown) => {
        console.error('Failed to close Product database', error);
        process.exitCode = 1;
      });
  });
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
