export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(name + ' is required');
  return value;
}

export function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(name + ' must be a positive 32-bit integer');
  return value;
}

export function poll(task: () => Promise<void>, delayMs: number) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current = run();
  async function run() {
    try { await task(); } catch (error) { console.warn(error instanceof Error ? error.message : String(error)); }
    if (!stopped) timer = setTimeout(() => { current = run(); }, delayMs);
  }
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await current;
  };
}

export function maskCandidateName(fullName: string): string {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return fullName.trim().split(/\s+/u).filter(Boolean).map(word => {
    const first = segmenter.segment(word)[Symbol.iterator]().next().value?.segment ?? '';
    return first + '***';
  }).join(' ');
}
