import { log } from '../http/logging.js';

export function runWorker(name: string, intervalMs: number, run: () => Promise<unknown>) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void>;

  async function tick() {
    try {
      await run();
    } catch (error) {
      log('warn', 'worker.failed', { worker: name, message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (!stopped) timer = setTimeout(() => { active = tick(); }, intervalMs);
    }
  }

  active = tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
  };
}
