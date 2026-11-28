import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { verifyHmacSha256 } from '@skillpass/shared';
import {
  modes, providers, type Mode, type Provider, type ProviderConfig, type ProviderLog, type ProviderStateRepository,
} from '../repositories/provider-state.repository.js';

type ReceiveResult = { status: number; body: object } | { disconnect: true };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function createMockProviderService(state: ProviderStateRepository, webhookSecret: string) {
  return {
    getConfig: state.getConfig,
    getLogs: state.getLogs,
    configure(value: unknown) {
      if (!isObject(value) || Object.keys(value).length === 0) return null;
      const updates: Partial<Record<Provider, ProviderConfig>> = {};
      for (const [provider, patch] of Object.entries(value)) {
        if (!providers.includes(provider as Provider) || !isObject(patch) ||
            Object.keys(patch).length === 0 ||
            Object.keys(patch).some(key => !['mode', 'timeoutMs', 'failureRate'].includes(key))) return null;

        const name = provider as Provider;
        const { mode, timeoutMs, failureRate } = { ...state.getConfig()[name], ...patch };
        if (!modes.includes(mode as Mode) || typeof timeoutMs !== 'number' ||
            !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 ||
            typeof failureRate !== 'number' || !Number.isFinite(failureRate) ||
            failureRate < 0 || failureRate > 1) return null;

        updates[name] = { mode: mode as Mode, timeoutMs, failureRate };
      }

      return state.configure(updates);
    },
    async receive(
      provider: Provider,
      body: unknown,
      signature: string | undefined,
      correlationId: string,
      signal: AbortSignal,
      webhookHeaders: { eventId?: string; timestamp?: string },
    ): Promise<ReceiveResult> {
      const receivedAt = new Date().toISOString();
      const { mode, timeoutMs, failureRate } = state.getConfig()[provider];
      const log = (outcome: ProviderLog['outcome'], payload?: Record<string, unknown>) => {
        const signedRequest = provider === 'webhook' && outcome === 'accepted' && signature && Buffer.isBuffer(body)
          ? { signature, rawBody: body.toString('utf8'), ...webhookHeaders }
          : undefined;
        state.append({ provider, receivedAt, correlationId, outcome, payload, signedRequest });
      };

      if (mode === 'offline') {
        log('offline');
        return { disconnect: true };
      }

      let payload: unknown = body;
      if (provider === 'webhook') {
        if (!Buffer.isBuffer(body) || !verifyHmacSha256(body, signature, webhookSecret)) {
          log('invalid_signature');
          return { status: 401, body: { error: 'Invalid webhook signature' } };
        }
        try {
          payload = JSON.parse(body.toString('utf8'));
        } catch {
          payload = null;
        }
      }
      if (!isObject(payload) ||
          (provider !== 'webhook' && (!nonEmptyString(payload.to) || !nonEmptyString(payload.message)))) {
        log('invalid_payload');
        return { status: 400, body: { error: provider === 'webhook' ? 'Expected a JSON object' : 'Expected to and message strings' } };
      }

      if (mode === 'timeout') {
        log('timeout', payload);
        await setTimeout(timeoutMs, undefined, { signal });
        return { status: 504, body: { error: 'Simulated provider timeout' } };
      }
      if (mode === 'failure' || Math.random() < failureRate) {
        log('failure', payload);
        return { status: 503, body: { error: 'Simulated provider failure' } };
      }

      log('accepted', payload);
      return { status: 202, body: { accepted: true, receiptId: randomUUID() } };
    },
  };
}

export type MockProviderService = ReturnType<typeof createMockProviderService>;
