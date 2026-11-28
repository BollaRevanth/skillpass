import { randomUUID } from 'node:crypto';

export interface EventEnvelope<TType extends string = string, TPayload = unknown> {
  eventId: string;
  eventType: TType;
  version: number;
  occurredAt: string;
  correlationId: string;
  producer: 'workflow-service' | 'issuance-service' | 'verification-service';
  payload: TPayload;
}

export const correlationIdHeader = 'X-Correlation-Id';

export function getCorrelationId(value?: string): string {
  return value && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : randomUUID();
}

export function createEvent<TType extends string, TPayload>(
  producer: EventEnvelope['producer'],
  eventType: TType,
  payload: TPayload,
  correlationId?: string,
): EventEnvelope<TType, TPayload> {
  return {
    eventId: randomUUID(),
    eventType,
    version: 1,
    occurredAt: new Date().toISOString(),
    correlationId: getCorrelationId(correlationId),
    producer,
    payload,
  };
}
