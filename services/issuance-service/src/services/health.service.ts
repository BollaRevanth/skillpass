export type DependencyChecks = Record<string, () => Promise<void>>;

export async function checkHealth(checks: DependencyChecks) {
  const results = await Promise.all(Object.entries(checks).map(async ([name, check]) => {
    try {
      await check();
      return [name, 'up'] as const;
    } catch {
      return [name, 'down'] as const;
    }
  }));

  return {
    ok: results.every(([, state]) => state === 'up'),
    dependencies: Object.fromEntries(results),
  };
}
