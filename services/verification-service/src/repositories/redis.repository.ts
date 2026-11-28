import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';

const windowMs = 60_000;

// Use the Redis clock and make pruning, counting, and admitting one atomic operation.
const admit = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
local count = redis.call('ZCARD', KEYS[1])
if count >= limit then
  local oldest = redis.call('ZRANGE', KEYS[1], count - limit, count - limit, 'WITHSCORES')
  return {0, 0, tonumber(oldest[2]) + window - now}
end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], window)
return {1, limit - count - 1, 0}
`;

export function createRedisRepository(url: string) {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: { connectTimeout: 2000 },
  });
  client.on('error', error => console.error('Redis connection:', error));

  return {
    start() {
      void client.connect().catch(error => console.error('Redis startup:', error));
    },
    async check() {
      await client.withAbortSignal(AbortSignal.timeout(1500)).ping();
    },
    close() {
      if (client.isOpen) client.destroy();
    },
    async getCachedRecord(certNumber: string): Promise<unknown> {
      const value = await client.get('skillpass:verification:record:' + certNumber);
      return value === null ? null : JSON.parse(value);
    },
    async cacheRecord(certNumber: string, record: unknown, ttlSeconds: number): Promise<void> {
      await client.set('skillpass:verification:record:' + certNumber, JSON.stringify(record), { EX: ttlSeconds });
    },
    async invalidateRecord(certNumber: string): Promise<void> {
      await client.del('skillpass:verification:record:' + certNumber);
    },
    async checkPartnerLimit(partnerId: string, limit: number) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Partner limit must be a positive integer');
      const [allowed, remaining, retryAfterMs] = await client.eval(admit, {
        keys: ['skillpass:verification:limit:' + partnerId],
        arguments: [String(windowMs), String(limit), randomUUID()],
      }) as [number, number, number];
      return { allowed: allowed === 1, remaining, retryAfterMs };
    },
  };
}
