import { randomUUID } from 'node:crypto';
import { connect, type Channel, type ChannelModel, type ConsumeMessage, type Message } from 'amqplib';

export const eventExchange = 'skillpass.events';
const retryExchange = 'skillpass.retry';
const redeliveryExchange = 'skillpass.redelivery';

export interface Subscription {
  name: string;
  routingKey: string;
  additionalRoutingKeys?: readonly string[];
  queueName?: string;
}

export function inboxName(subscription: Subscription): string {
  return subscription.queueName ?? 'skillpass.' + subscription.name + '.inbox';
}

export async function declareTopology(
  channel: Channel,
  subscription: Subscription | undefined,
  retryDelayMs: number,
): Promise<void> {
  await channel.assertExchange(eventExchange, 'topic', { durable: true });
  if (!subscription) return;

  const inbox = inboxName(subscription);
  const retry = 'skillpass.' + subscription.name + '.retry';
  await channel.assertExchange(retryExchange, 'direct', { durable: true });
  await channel.assertExchange(redeliveryExchange, 'direct', { durable: true });

  await channel.assertQueue(inbox, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-dead-letter-exchange': retryExchange,
      'x-dead-letter-routing-key': retry,
    },
  });
  await channel.assertQueue(retry, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-message-ttl': retryDelayMs,
      'x-dead-letter-exchange': redeliveryExchange,
      'x-dead-letter-routing-key': inbox,
    },
  });
  await channel.assertQueue(inbox + '.parking', {
    durable: true,
    arguments: { 'x-queue-type': 'quorum' },
  });

  await channel.bindQueue(inbox, redeliveryExchange, inbox);
  await channel.bindQueue(retry, retryExchange, retry);
  await channel.bindQueue(inbox, eventExchange, subscription.routingKey);
  for (const key of subscription.additionalRoutingKeys ?? []) {
    await channel.bindQueue(inbox, eventExchange, key);
  }
}

// Used when a business handler is attached. Duplicate deliveries still require an idempotent handler.
export async function consumeWithRetry(
  connection: ChannelModel,
  subscription: Subscription,
  handle: (message: ConsumeMessage) => Promise<void>,
  maxRetries = 3,
  onError: (error: unknown) => void = console.error,
  prefetch = 8,
): Promise<Channel> {
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) throw new RangeError('Invalid retry limit');
  const inbox = inboxName(subscription);
  const channel = await connection.createConfirmChannel();
  channel.on('error', onError);
  await channel.prefetch(prefetch);
  await channel.consume(inbox, message => {
    if (!message) {
      void channel.close().catch(() => undefined);
      return;
    }
    void settle(message).catch(error => {
      onError(error);
      // Closing the channel returns outstanding unacknowledged deliveries to the broker.
      void channel.close().catch(() => undefined);
    });
  }, { noAck: false });
  return channel;

  async function settle(message: ConsumeMessage): Promise<void> {
    try {
      await handle(message);
    } catch (error) {
      const deaths: unknown = message.properties.headers?.['x-death'];
      const rejection = Array.isArray(deaths)
        ? deaths.find(entry => entry?.queue === inbox && entry.reason === 'rejected')
        : undefined;
      if (Number(rejection?.count ?? 0) < maxRetries) {
        channel.nack(message, false, false);
        return;
      }

      onError(error);
      await new Promise<void>((resolve, reject) => {
        const publishToken = randomUUID();
        let returned = false;
        const onReturn = (reply: Message) => {
          if (reply.properties.headers?.['skillpass-parking-token'] === publishToken) returned = true;
        };
        channel.on('return', onReturn);
        channel.sendToQueue(inbox + '.parking', message.content, {
          ...message.properties,
          headers: { ...message.properties.headers, 'skillpass-parking-token': publishToken },
          mandatory: true,
          persistent: true,
          expiration: undefined,
        }, error => {
          channel.off('return', onReturn);
          if (error || returned) reject(error ?? new Error('Parking queue was unavailable'));
          else resolve();
        });
      });
    }
    channel.ack(message);
  }
}

export function createBrokerProbe(
  url: string,
  subscription?: Subscription,
  retryDelayMs = 5000,
): { check: () => Promise<void>; close: () => Promise<void> } {
  let connecting: Promise<ChannelModel> | undefined;
  let current: ChannelModel | undefined;

  async function open(): Promise<ChannelModel> {
    const connection = await connect(url, { timeout: 2000 });
    connection.on('close', () => {
      if (current === connection) {
        current = undefined;
        connecting = undefined;
      }
    });
    connection.on('error', error => console.error('RabbitMQ connection:', error));
    try {
      const channel = await connection.createChannel();
      channel.on('error', error => console.error('RabbitMQ topology channel:', error));
      await declareTopology(channel, subscription, retryDelayMs);
      await channel.close();
      current = connection;
      return connection;
    } catch (error) {
      await connection.close().catch(() => undefined);
      throw error;
    }
  }

  return {
    async check() {
      await (connecting ??= open().catch(error => {
        connecting = undefined;
        throw error;
      }));
    },
    async close() {
      if (!connecting) return;
      const connection = await connecting.catch(() => undefined);
      await connection?.close().catch(() => undefined);
    },
  };
}
