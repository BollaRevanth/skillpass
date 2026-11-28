import { createHash } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';

async function seed() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required');
  const apiKey = process.env.DEMO_PARTNER_API_KEY ?? 'skillpass-demo-partner-key-2026';
  const webhookSecret = process.env.MOCK_WEBHOOK_SECRET ?? 'skillpass_mock_webhook';
  const webhookUrl = process.env.DEMO_PARTNER_WEBHOOK_URL ?? 'http://mock-providers:4004/webhook/receive';
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
    const partnerId = '8e449047-f6ee-4c4e-b65f-8764fa32f273';
    const data = { keyHash: createHash('sha256').update(apiKey).digest('hex'), webhookSecret, webhookUrl, rateLimitPerMinute: 60 };
    await prisma.partnerApiKey.upsert({ where: { partnerId }, create: { partnerId, ...data }, update: data });
    console.log(JSON.stringify({ event: 'seed.partner_completed', partnerId }));
  } finally {
    await prisma.$disconnect();
  }
}

void seed().catch(error => { console.error(error); process.exitCode = 1; });
