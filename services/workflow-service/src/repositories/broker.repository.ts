import { randomUUID } from 'node:crypto';
import { connect, type ChannelModel, type ConfirmChannel, type ConsumeMessage, type Message } from 'amqplib';
import { consumeWithRetry, declareTopology, eventExchange, type Subscription } from '@skillpass/shared';
import { log } from '../http/logging.js';

const projection: Subscription = {
  name: 'workflow', routingKey: 'certificate.issued', additionalRoutingKeys: ['certificate.replaced', 'delivery.status_updated'],
};
const feedKeys = [
  'batch.#', 'certificate.issued', 'certificate.replaced', 'certificate.revoked',
  'certificate.correction_approved', 'delivery.status_updated',
];

function report(event: string, error: unknown) {
  log('warn', event, { message: error instanceof Error ? error.message : String(error) });
}

export function brokerRepository(
  url: string,
  retryDelayMs: number,
  onProjection: (message: ConsumeMessage) => Promise<void>,
  onFeed: (message: ConsumeMessage) => Promise<void>,
) {
  let pending: Promise<{ connection: ChannelModel; publisher: ConfirmChannel }> | undefined;
  let stopped = false;

  function start() {
    if (stopped) return Promise.reject(new Error('RabbitMQ connection is stopping'));
    if (pending) return pending;
    const opening = open();
    pending = opening;
    void opening.catch(() => { if (pending === opening) pending = undefined; });
    return opening;

    async function open() {
      const connection = await connect(url, { timeout: 2000 });
      connection.on('error', error => report('rabbitmq.connection', error));
      connection.once('close', () => { if (pending === opening) pending = undefined; });
      const reconnect = () => { void connection.close().catch(() => undefined); };
      try {
        const publisher = await connection.createConfirmChannel();
        publisher.on('error', error => report('rabbitmq.publisher', error));
        publisher.once('close', reconnect);
        await declareTopology(publisher, projection, retryDelayMs);

        const consumer = await consumeWithRetry(connection, projection, onProjection, 3,
          error => report('rabbitmq.projection', error));
        consumer.once('close', reconnect);

        const feed = await connection.createChannel();
        feed.on('error', error => report('rabbitmq.feed', error));
        feed.once('close', reconnect);
        const { queue } = await feed.assertQueue('', { exclusive: true, durable: false, autoDelete: true });
        for (const key of feedKeys) await feed.bindQueue(queue, eventExchange, key);
        await feed.prefetch(1);
        await feed.consume(queue, message => {
          if (!message) {
            reconnect();
            return;
          }
          void onFeed(message).catch(error => report('rabbitmq.broadcast_failed', error)).finally(() => {
            try { feed.ack(message); } catch { reconnect(); }
          });
        }, { noAck: false });
        return { connection, publisher };
      } catch (error) {
        await connection.close().catch(() => undefined);
        throw error;
      }
    }
  }

  return {
    async check() { await start(); },
    async publish(row: { id: string; eventType: string; correlationId: string; envelope: unknown }) {
      const { publisher, connection } = await start();
      await new Promise<void>((resolve, reject) => {
        const token = randomUUID();
        let wasReturned = false;
        let completed = false;
        const onReturn = (message: Message) => {
          if (message.properties.headers?.['skillpass-publish-token'] === token) wasReturned = true;
        };
        const timer = setTimeout(() => {
          finish(new Error('RabbitMQ publisher confirm timed out'));
          void connection.close().catch(() => undefined);
        }, 2500);
        function finish(error?: Error | null) {
          if (completed) return;
          completed = true;
          clearTimeout(timer);
          publisher.off('return', onReturn);
          if (error || wasReturned) reject(error ?? new Error('RabbitMQ did not route the event'));
          else resolve();
        }
        publisher.on('return', onReturn);
        try {
          publisher.publish(eventExchange, row.eventType, Buffer.from(JSON.stringify(row.envelope)), {
            persistent: true, mandatory: true, contentType: 'application/json', messageId: row.id,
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
      const session = await pending?.catch(() => undefined);
      await session?.connection.close().catch(() => undefined);
    },
  };
}
