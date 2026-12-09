import { getProfileWebhookEnv } from '@/config/env';
import { dispatch, type DispatchDeps } from './outbox';

/**
 * In-process dispatcher loop (research R7, T058): one scan at boot, one every 30 s, plus a kick after each request
 * that may have queued a delivery. Started only by the server entry (main.ts), never by createApp(), so tests and
 * scripts never spawn timers. Runs are serialized: a kick during a run schedules exactly one more run.
 */
export const DISPATCH_INTERVAL_MS = 30_000;

let timer: NodeJS.Timeout | undefined;
let running: Promise<void> | undefined;
let rerun = false;
let deps: DispatchDeps = {};

/** True when the webhook is enabled and its configuration is complete (admin "chưa cấu hình" warning). */
export function webhookConfigured(): boolean {
  try {
    return getProfileWebhookEnv().enabled;
  } catch {
    return false;
  }
}

function run(): void {
  if (running) {
    rerun = true;
    return;
  }
  running = dispatch(deps)
    .then(() => undefined)
    .catch((error: unknown) => {
      // Never the URL, payload or secret: the error name/message of a DB or config fault only.
      console.error('profile webhook dispatch failed', error instanceof Error ? error.name : 'Error');
    })
    .finally(() => {
      running = undefined;
      if (rerun && timer) {
        rerun = false;
        run();
      }
    });
}

/** Runs a dispatch soon after a commit; no-op when the dispatcher is not started (disabled, tests, scripts). */
export function kickDispatcher(): void {
  if (timer) setImmediate(run);
}

/**
 * Starts the loop when PROFILE_WEBHOOK_ENABLED=true and the configuration is valid; otherwise logs why and leaves
 * deliveries pending. Returns a stop function that clears the timer and waits for an in-flight run.
 */
export function startProfileDispatcher(options: { intervalMs?: number; deps?: DispatchDeps } = {}): () => Promise<void> {
  let enabled = false;
  try {
    enabled = getProfileWebhookEnv().enabled;
    if (!enabled) console.info('profile webhook disabled (PROFILE_WEBHOOK_ENABLED!=true): deliveries stay pending');
  } catch (error) {
    console.error('profile webhook not started:', error instanceof Error ? error.message : 'invalid configuration');
  }
  if (!enabled || timer) return stopProfileDispatcher;
  deps = options.deps ?? {};
  timer = setInterval(run, options.intervalMs ?? DISPATCH_INTERVAL_MS);
  timer.unref();
  run();
  return stopProfileDispatcher;
}

export async function stopProfileDispatcher(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = undefined;
  rerun = false;
  await running;
}
