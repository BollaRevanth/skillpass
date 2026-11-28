export const providers = ['whatsapp', 'sms', 'webhook'] as const;
export type Provider = typeof providers[number];
export const modes = ['healthy', 'failure', 'timeout', 'offline'] as const;
export type Mode = typeof modes[number];

export interface ProviderConfig {
  mode: Mode;
  timeoutMs: number;
  failureRate: number;
}

export interface ProviderLog {
  provider: Provider;
  receivedAt: string;
  correlationId: string;
  outcome: 'accepted' | 'failure' | 'timeout' | 'offline' | 'invalid_signature' | 'invalid_payload';
  payload?: Record<string, unknown>;
  signedRequest?: { signature: string; timestamp?: string; eventId?: string; rawBody: string };
}

export function createProviderStateRepository() {
  const defaults: ProviderConfig = { mode: 'healthy', timeoutMs: 5000, failureRate: 0 };
  let config = { whatsapp: defaults, sms: defaults, webhook: defaults };
  const logs: ProviderLog[] = [];
  return {
    getConfig: () => config,
    configure(updates: Partial<Record<Provider, ProviderConfig>>) {
      config = { ...config, ...updates };
      return config;
    },
    append(log: ProviderLog) {
      if (logs.length >= 500) logs.shift();
      logs.push(log);
    },
    getLogs: () => [...logs],
  };
}

export type ProviderStateRepository = ReturnType<typeof createProviderStateRepository>;
