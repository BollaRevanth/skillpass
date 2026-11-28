import { randomUUID } from 'node:crypto';
import { connect, type ChannelModel, type ConfirmChannel, type ConsumeMessage, type Message } from 'amqplib';
import { consumeWithRetry, declareTopology, eventExchange, inboxName, type Subscription } from './broker.js';

export type { ConsumeMessage } from 'amqplib';

export interface OutboxMessage {
  id: string;
  eventType: string;
  correlationId: string;
  envelope: unknown;
}

interface Consumer {
  subscription: Subscription;
  prefetch: number;
  handle(message: ConsumeMessage): Promise<void>;
  backoffMs?: readonly number[];
  maxRetries?: number;
}

export function retryRoutingKey(queue: string, tier: number): string {
  return queue + '.backoff.' + tier;
}

export function jobTransport(url: string, retryDelayMs: number, consumers: Consumer[]) {
  type Session = { connection: ChannelModel; channel: ConfirmChannel };
  let session: Promise<Session> | undefined;
  let stopped = false;
  const report = (error: unknown) => console.warn(error instanceof Error ? error.message : String(error));

  function start(): Promise<Session> {
    if (stopped) return Promise.reject(new Error('RabbitMQ transport is shutting down'));
    if (session) return session;
    const opening = open();
    session = opening;
    void opening.catch(() => { if (session === opening) session = undefined; });
    return opening;

    async function open(): Promise<Session> {
      const connection = await connect(url, { timeout: 2000 });
      connection.on('error', report);
      connection.once('close', () => { if (session === opening) session = undefined; });
      const reconnect = () => { void connection.close().catch(() => undefined); };
      try {
        const channel = await connection.createConfirmChannel();
        channel.on('error', report);
        channel.once('close', reconnect);
        for (const item of consumers) {
          await declareTopology(channel, item.subscription, retryDelayMs);
          const inbox = inboxName(item.subscription);
          for (const [tier, delay] of (item.backoffMs ?? []).entries()) {
            const key = retryRoutingKey(inbox, tier);
            await channel.assertQueue(key, { durable: true, arguments: {
              'x-queue-type': 'quorum', 'x-message-ttl': delay,
              'x-dead-letter-exchange': 'skillpass.redelivery', 'x-dead-letter-routing-key': inbox,
            } });
            await channel.bindQueue(key, eventExchange, key);
          }
        }
        for (const item of consumers) {
          const consumer = await consumeWithRetry(connection, item.subscription, item.handle, item.maxRetries ?? 3, report, item.prefetch);
          consumer.once('close', reconnect);
        }
        return { connection, channel };
      } catch (error) {
        await connection.close().catch(() => undefined);
        throw error;
      }
    }
  }

  return {
    async check() { await start(); },
    async publish(row: OutboxMessage) {
      const { connection, channel } = await start();
      await new Promise<void>((resolve, reject) => {
        const token = randomUUID();
        let returned = false;
        let settled = false;
        const onReturn = (message: Message) => {
          if (message.properties.headers?.['skillpass-publish-token'] === token) returned = true;
        };
        const timer = setTimeout(() => {
          finish(new Error('RabbitMQ confirm timed out'));
          void connection.close().catch(() => undefined);
        }, 2500);
        function finish(error?: Error | null) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          channel.off('return', onReturn);
          if (error || returned) reject(error ?? new Error('No queue is bound for ' + row.eventType));
          else resolve();
        }
        channel.on('return', onReturn);
        try {
          channel.publish(eventExchange, row.eventType, Buffer.from(JSON.stringify(row.envelope)), {
            mandatory: true, persistent: true, contentType: 'application/json', messageId: row.id,
            type: row.eventType, correlationId: row.correlationId,
            headers: { eventId: row.id, correlationId: row.correlationId, 'skillpass-publish-token': token },
          }, finish);
        } catch (error) {
          finish(error instanceof Error ? error : new Error('RabbitMQ publish failed'));
        }
      });
    },
    async close() {
      stopped = true;
      const opened = await session?.catch(() => undefined);
      await opened?.connection.close().catch(() => undefined);
    },
  };
}
