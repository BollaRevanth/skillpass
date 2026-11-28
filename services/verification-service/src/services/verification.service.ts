import { createHash } from 'node:crypto';
import type { ConsumeMessage } from '@skillpass/shared';
import { z } from 'zod';
import type { Prisma, PrismaClient, VerificationRecord } from '../generated/prisma/client.js';
import { outgoing } from '../repositories/outbox.repository.js';
import type { createRedisRepository } from '../repositories/redis.repository.js';
import { verificationRepository, type VerificationTx } from '../repositories/verification.repository.js';
import { certificateEvent, certificateEvents, envelope, verifiedMask, webhookQueue, type WebhookNotice } from './events.js';

const publicResult = z.object({
  certNumber: z.string(),
  status: z.enum(['VALID', 'REVOKED', 'REPLACED', 'NOT_FOUND']),
  candidateNameMasked: z.string().nullable().optional(),
  courseName: z.string().nullable().optional(),
  issuedAt: z.string().nullable().optional(),
  revokedAt: z.string().nullable().optional(),
  valid: z.boolean(),
  replacedByCertNumber: z.string().nullable().optional(),
  ruleVersion: z.number().nullable().optional(),
  sha256Hash: z.string().nullable().optional(),
});
const cachedResult = z.object({ revision: z.string(), result: publicResult });
type PublicResult = z.output<typeof publicResult>;

function toPublic(certNumber: string, row?: VerificationRecord): PublicResult {
  if (!row) return { certNumber, status: 'NOT_FOUND', valid: false };
  const status = row.status === 'active' ? 'VALID' : row.status === 'revoked' ? 'REVOKED' : 'REPLACED';
  return {
    certNumber, status, valid: status === 'VALID', candidateNameMasked: row.candidateNameMasked ? verifiedMask(row.candidateNameMasked) : null,
    courseName: row.courseName, issuedAt: row.issuedAt?.toISOString() ?? null, revokedAt: row.revokedAt?.toISOString() ?? null,
    replacedByCertNumber: status === 'REPLACED' ? row.replacedByCertNumber : undefined,
    ruleVersion: row.ruleVersion, sha256Hash: row.sha256Hash,
  };
}

function decodeCache(raw: string | null | undefined, revision: string, certNumber: string): PublicResult | undefined {
  if (!raw) return;
  try {
    const { result, revision: version } = cachedResult.parse(JSON.parse(raw));
    if (version !== revision || result.certNumber !== certNumber) return;
    if (result.candidateNameMasked) result.candidateNameMasked = verifiedMask(result.candidateNameMasked);
    return result;
  } catch {
    return;
  }
}

export function verificationService(prisma: PrismaClient, redis: ReturnType<typeof createRedisRepository>) {
  const repo = verificationRepository(prisma);
  const memory = new Map<string, number[]>();
  const minute = 60_000;

  async function resolve(tx: VerificationTx, numbers: string[]) {
    const unique = [...new Set(numbers)];
    const revision = await repo.revision(tx, false);
    const cache = await redis.cachedMany(unique).catch(() => []);
    const results = new Map<string, PublicResult>();
    const misses = unique.filter((number, index) => {
      const hit = decodeCache(cache[index], revision, number);
      if (hit) results.set(number, hit);
      return !hit;
    });

    if (misses.length) {
      const found = new Map((await repo.records(tx, misses)).map(row => [row.certNumber, row]));
      const entries = misses.map(certNumber => {
        const result = toPublic(certNumber, found.get(certNumber));
        results.set(certNumber, result);
        return { certNumber, value: { revision, result } };
      });
      await redis.cacheMany(entries).catch(() => undefined);
    }
    return numbers.map(number => results.get(number)!);
  }

  async function queueNotices(tx: VerificationTx, notice: WebhookNotice, correlationId: string) {
    const partners = await repo.interestedPartners(tx, notice.certNumber);
    if (!partners.length) return;
    const deliveries = await tx.webhookDelivery.createManyAndReturn({
      data: partners.map(({ partnerId }) => ({ partnerId, eventId: notice.eventId, eventType: notice.eventType, certNumber: notice.certNumber })),
      skipDuplicates: true, select: { id: true },
    });
    if (deliveries.length) await tx.outboxEvent.createMany({ data: deliveries.map(({ id }) =>
      outgoing(webhookQueue, { deliveryId: id, attempt: 1, notice }, correlationId)) });
  }

  return {
    single(number: string) {
      return repo.transaction(async tx => (await resolve(tx, [number]))[0]!);
    },
    bulk(partnerId: string, numbers: string[]) {
      return repo.transaction(async tx => {
        const results = await resolve(tx, numbers);
        await repo.lookups(tx, partnerId, [...new Set(numbers)]);
        return results;
      });
    },
    authenticate(key: string) {
      return repo.partner(createHash('sha256').update(key).digest('hex'));
    },
    async limit(partnerId: string, max: number) {
      const primary = await redis.checkPartnerLimit(partnerId, max).catch(() => null);
      const now = Date.now();
      const hits = (memory.get(partnerId) ?? []).filter(at => at > now - minute);
      const waitUntil = hits[hits.length - max];
      const fallback = hits.length < max
        ? { allowed: true, retryAfterMs: 0 }
        : { allowed: false, retryAfterMs: Math.max(1, (waitUntil ?? now) + minute - now) };
      const result = primary ?? fallback;
      if (result.allowed) hits.push(now);
      memory.set(partnerId, hits);
      return result;
    },
    async consume(message: ConsumeMessage) {
      const raw = message.content.toString('utf8');
      const value = JSON.parse(raw) as Prisma.InputJsonObject;
      const kind = envelope.parse(value).eventType;
      if (!certificateEvents.some(eventType => eventType === kind)) return;
      const event = certificateEvent(value);
      const invalidated = await repo.transaction(async tx => {
        await repo.revision(tx, true);
        // The immutable log records duplicates. The processed-id insert gates projection and side effects.
        if (!await repo.append(tx, event, value, raw)) return [];
        const keys = await repo.project(tx, event);
        if (event.kind === 'certificate.revoked' || (event.kind === 'certificate.replaced' && event.oldNumber)) {
          const notice: WebhookNotice = event.kind === 'certificate.revoked'
            ? { eventId: event.eventId, eventType: event.kind, certNumber: event.certNumber, occurredAt: event.occurredAt }
            : { eventId: event.eventId, eventType: event.kind, certNumber: event.oldNumber!,
                replacedByCertNumber: event.certNumber, occurredAt: event.occurredAt };
          await queueNotices(tx, notice, event.correlationId);
        }
        await repo.advanceRevision(tx);
        return keys;
      });
      await Promise.all(invalidated.map(key => redis.invalidateRecord(key).catch(() => undefined)));
    },
    async rebuild() {
      const result = await repo.transaction(async tx => {
        await repo.revision(tx, true);
        await repo.truncate(tx);
        let cursor = 0n;
        let replayed = 0;
        const seen = new Set<string>();
        for (;;) {
          const page = await repo.logPage(tx, cursor);
          if (!page.length) break;
          for (const row of page) {
            cursor = row.sequence;
            if (seen.has(row.eventId)) continue;
            await repo.project(tx, certificateEvent(row.envelope));
            seen.add(row.eventId);
            replayed++;
          }
        }
        const { revision } = await repo.advanceRevision(tx);
        return { replayed, revision: revision.toString() };
      }, 120_000);
      const cacheCleared = await redis.clearVerificationCache().then(() => true).catch(() => false);
      return { ...result, cacheCleared };
    },
  };
}
