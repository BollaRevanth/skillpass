import { useEffect, useState } from 'react';

export type Service = 'workflow' | 'issuance' | 'verification';
export type Role = 'centre' | 'district_officer' | 'quality_officer' | 'state_office' | 'candidate';
export type Session = { token: string; user: { id: string; name: string; email: string; role: Role } };

export const gateway = (service: Service, path: string) => '/gateway/' + service + '/api' + path;

export class RequestError extends Error {
  constructor(public status: number, public details: unknown) {
    const fields = details && typeof details === 'object' ? details as { message?: string; code?: string } : {};
    super(fields.message ?? fields.code?.toLowerCase().replaceAll('_', ' ') ?? 'Request failed (HTTP ' + status + ')');
  }
}

export async function request(service: Service, path: string, options: {
  token?: string; method?: 'GET' | 'POST' | 'PUT'; data?: unknown; signal?: AbortSignal;
} = {}) {
  const { token, method = 'GET', data, signal } = options;
  const json = data !== undefined && !(data instanceof FormData);
  return fetch(gateway(service, path), {
    method, signal,
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    },
    body: json ? JSON.stringify(data) : data instanceof FormData ? data : undefined,
  });
}

export async function json<T>(service: Service, path: string, options?: Parameters<typeof request>[2]): Promise<T> {
  const response = await request(service, path, options);
  const data: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw new RequestError(response.status, data);
  return data as T;
}

export function useResource<T>(service: Service, path: string | undefined, token: string, revision: number) {
  const [result, setResult] = useState<{ path?: string; data?: T; error?: string }>({});
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    void json<T>(service, path, { token, signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ path, data });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ path, error: messageFor(error) });
    });
    return () => controller.abort();
  }, [service, path, token, revision]);

  if (!path || result.path !== path) return { data: undefined, error: undefined, loading: Boolean(path) };
  return { data: result.data, error: result.error, loading: false };
}

export function messageFor(error: unknown) {
  return error instanceof Error ? error.message : 'The request could not be completed';
}

export function useLiveEvents(token: string, changed: () => void, onUnauthorized: () => void) {
  const [status, setStatus] = useState<'Connecting' | 'Live' | 'Reconnecting'>('Connecting');
  useEffect(() => {
    const controller = new AbortController();
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let notify: ReturnType<typeof setTimeout> | undefined;

    async function connect() {
      try {
        const response = await request('workflow', '/events/stream', { token, signal: controller.signal });
        if (response.status === 401) {
          onUnauthorized();
          return;
        }
        if (!response.ok || !response.body) throw new Error('Live feed disconnected');
        if (controller.signal.aborted) return;
        setStatus('Live');
        changed();
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let frames = '';
        while (!controller.signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          frames += chunk.value;
          let boundary = frames.indexOf('\n\n');
          while (boundary !== -1) {
            const frame = frames.slice(0, boundary);
            frames = frames.slice(boundary + 2);
            if (frame.startsWith('id:') && notify === undefined) {
              notify = setTimeout(() => { notify = undefined; changed(); }, 250);
            }
            boundary = frames.indexOf('\n\n');
          }
        }
      } catch {
        // Refresh the latest snapshot when the stream reconnects.
      }
      if (!controller.signal.aborted) {
        setStatus('Reconnecting');
        reconnect = setTimeout(() => void connect(), 1500);
      }
    }
    void connect();
    return () => { controller.abort(); clearTimeout(reconnect); clearTimeout(notify); };
  }, [token, changed, onUnauthorized]);
  return status;
}
