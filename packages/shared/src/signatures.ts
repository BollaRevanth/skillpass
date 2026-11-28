import { createHmac, timingSafeEqual } from 'node:crypto';

export function signHmacSha256(body: Buffer | string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export function verifyHmacSha256(
  body: Buffer | string,
  signature: string | undefined,
  secret: string,
): boolean {
  const hex = signature?.replace(/^sha256=/, '');
  if (!hex || !/^[a-f0-9]{64}$/i.test(hex)) return false;

  return timingSafeEqual(
    Buffer.from(hex, 'hex'),
    Buffer.from(signHmacSha256(body, secret), 'hex'),
  );
}
