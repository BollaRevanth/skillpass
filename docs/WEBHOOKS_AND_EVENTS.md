# Webhooks and events

RabbitMQ traffic uses the topic exchange `skillpass.events`. The verification service makes the outbound partner webhook calls. The HTTP body is a small notification derived from a RabbitMQ event. It has its own fields and carries the originating event ID.

## Partner webhook contract

Partners with a configured `webhookUrl` and `webhookSecret` receive lifecycle notifications for certificate numbers they previously looked up through the authenticated bulk API. A public lookup does not register a partner. Verification creates at most one delivery record per partner and originating event ID. There is no issued-certificate webhook.

The sender uses HTTP `POST` to the partner's registered URL.

| Header | Value |
| --- | --- |
| `Content-Type` | `application/json` |
| `X-SkillPass-Signature` | `sha256=` followed by the hex HMAC-SHA256 digest of the exact UTF-8 request body. Use the partner's webhook secret as the HMAC key. |
| `X-SkillPass-Timestamp` | Unix seconds as a decimal string. The signed JSON body contains the same `timestamp` string. A new attempt gets a fresh timestamp. |
| `X-SkillPass-Event-Id` | UUID of the originating event, equal to the signed body's `eventId` and stable across retries. |
| `X-Correlation-Id` | Correlation ID propagated from the original workflow operation. |

### Revocation

```json
{
  "eventId": "c94b6ad5-6580-4189-b81b-5e402660262b",
  "eventType": "certificate.revoked",
  "certNumber": "NSM-2026-E20BC0C7FE0647A8849A98EE236437C0",
  "occurredAt": "2026-11-28T07:10:05.000Z",
  "timestamp": "1795849810"
}
```

`occurredAt` comes from the event envelope. The internal revocation reason, officer ID, and `revokedAt` field are excluded from the webhook body.

### Replacement

```json
{
  "eventId": "71f59ece-712a-45aa-b340-2362675647e7",
  "eventType": "certificate.replaced",
  "certNumber": "NSM-2026-E20BC0C7FE0647A8849A98EE236437C0",
  "replacedByCertNumber": "NSM-2026-E5E05C869D8D4A609224F4459EFEED88",
  "occurredAt": "2026-11-28T07:12:31.000Z",
  "timestamp": "1795849955"
}
```

For replacements the webhook's `certNumber` is the **old** certificate. In the underlying RabbitMQ `certificate.replaced` event, `payload.certNumber` is the **new** certificate and `payload.replacesCertNumber` is the old one. Recipients are selected from lookups for the old number.

Any HTTP 2xx acknowledges delivery. An offline endpoint, timeout, redirect, or non-2xx response schedules another attempt. The default request timeout is 1,500 ms. Default retry delays are 1, 2, 4, 8, 16, 32, and then 60 seconds per subsequent attempt. The broker delay is a lower bound on observed elapsed time because it excludes processing and outbox polling. Each retry preserves the originating event ID. A receiver should durably deduplicate by its partner identity and event ID before applying side effects.

## Verify the signature in Node.js

The verifier below follows [the shared implementation](../packages/shared/src/signatures.ts). It accepts either a bare hex signature or the literal `sha256=` prefix. Capture the raw request bytes before parsing JSON. Whitespace changes or re-serialization will change the signature.

Save this example as `receiver.cjs`, set `WEBHOOK_SECRET` to the configured partner secret, and run `node receiver.cjs`. Point the partner's webhook URL at the listener's reachable `/webhook/receive` path.

```js
const { createHmac, timingSafeEqual } = require('node:crypto');
const { createServer } = require('node:http');

const secret = process.env.WEBHOOK_SECRET;
if (!secret) throw new Error('Set WEBHOOK_SECRET');

function verifyHmacSha256(rawBody, signature, key) {
  const hex = signature?.replace(/^sha256=/, '');
  if (!hex || !/^[a-f0-9]{64}$/i.test(hex)) return false;

  const actual = Buffer.from(hex, 'hex');
  const expected = createHmac('sha256', key).update(rawBody).digest();
  return timingSafeEqual(actual, expected);
}

createServer(async (req, res) => {
  const reply = status => {
    res.writeHead(status);
    res.end();
  };
  if (req.method !== 'POST' || req.url !== '/webhook/receive') return reply(404);
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 64 * 1024) {
        reply(413);
        return;
      }
      chunks.push(chunk);
    }

    const rawBody = Buffer.concat(chunks);
    const signature = req.headers['x-skillpass-signature'];
    if (typeof signature !== 'string' || !verifyHmacSha256(rawBody, signature, secret)) {
      return reply(401);
    }

    const event = JSON.parse(rawBody.toString('utf8'));
    if (!event || !['certificate.revoked', 'certificate.replaced'].includes(event.eventType) ||
        typeof event.eventId !== 'string' || typeof event.timestamp !== 'string' ||
        event.eventId !== req.headers['x-skillpass-event-id'] ||
        event.timestamp !== req.headers['x-skillpass-timestamp']) {
      return reply(400);
    }

    // Persist or deduplicate the verified event before acknowledging in a real receiver.
    console.log(event.eventId, event.eventType, event.certNumber);
    reply(204);
  } catch {
    if (!res.headersSent) reply(400);
  }
}).listen(8080);
```

## RabbitMQ envelope

Every published row uses this envelope from [the shared event type](../packages/shared/src/events.ts). The publisher uses `eventType` as the initial routing key. AMQP `messageId` and header `eventId` equal `eventId`. AMQP `correlationId` and header `correlationId` equal the envelope correlation ID. A retry of the same outbox publication retains its envelope. A separately scheduled delivery attempt has its own job ID and retains the correlation ID.

```json
{
  "eventId": "7901edec-9d9e-490e-bcc6-524e840cd8f5",
  "eventType": "batch.status_updated",
  "version": 1,
  "occurredAt": "2026-11-28T07:09:30.000Z",
  "correlationId": "demo-review-4",
  "producer": "workflow-service",
  "payload": {
    "batchId": "61bbfce1-d92a-45c9-a1a6-da1254ba6df6",
    "status": "quality_review",
    "stage": "district_review"
  }
}
```

## Cross-service event catalogue

Fields below are case-sensitive. Optional fields appear only where stated. HTTP requests for revocation and correction finish after the workflow transaction commits. Their downstream effects appear after the consumer projects or applies the event.

| Event or routing key | Producer | Consumers | Payload contract |
| --- | --- | --- | --- |
| `batch.status_updated` | Workflow | Workflow SSE feed | `batchId`, `status`. Optional `stage` is the review stage that made the decision. Optional `approvals` is `1` after the first district approval. Optional `reason` is an SLA outcome, one of `reassigned`, `escalated_to_state`, or `state_escalation_exhausted`. |
| `batch.approved` | Workflow | Issuance, Workflow SSE feed | `batchId`, `status: "approved"`, `centreId`, `courseId`, `courseName`, `ruleVersionId`, numeric `ruleVersion`, `candidates` array. Each selected candidate has `candidateId`, `candidateName`, `candidateEmail`, and boolean `overrideFlag`. Only qualified candidates appear, including state overrides. |
| `certificate.revoked` | Workflow | Issuance, Verification, Workflow SSE feed | `certNumber`, `candidateId`, `batchId`, `status: "revocation_requested"`, `reason`, `revokedBy`, `revokedAt` as an ISO timestamp. Verification projects `REVOKED` and schedules eligible webhooks. |
| `certificate.correction_approved` | Workflow | Issuance, Workflow SSE feed | `correctionId`, `certNumber` (old), `candidateId`, `batchId`, `status: "approved"`, `correctedName`, `approvedBy`. Verification's wildcard binding can receive this command and ignores it. |
| `certificate.issued` | Issuance | Verification, Workflow certificate projection and SSE feed | `certNumber`, `candidateId`, `batchId`, `courseId`, `candidateNameMasked`, `courseName`, numeric `ruleVersion`, `ruleVersionId`, `sha256Hash`, `issuedAt` as an ISO timestamp, `status: "active"`. |
| `certificate.replaced` | Issuance | Verification, Workflow certificate projection and SSE feed | Same fields as `certificate.issued` for the replacement, plus `replacesCertNumber` for the old certificate. Verification updates the old record and schedules eligible webhooks for its number. |
| `delivery.status_updated` | Issuance | Workflow SSE feed. Its durable inbox also receives and acknowledges it. | `certNumber`, `batchId`, `candidateId`, `channel` (`whatsapp` or `sms`), `attempt` (1–4 per channel), `status` (`succeeded` or `failed`), booleans `willRetry` and `willFallback`. |

### Internal work messages

| Routing key / event type | Producer and consumer | Payload |
| --- | --- | --- |
| `issuance.generate_cert` | Issuance | `batchId`, `courseId`, `courseName`, `ruleVersionId`, numeric `ruleVersion`, `candidateId`, `candidateName`, `candidateEmail` from workflow, `approvedAt` copied from the approval envelope. The worker also accepts optional `candidatePhone` from compatible producers. |
| `issuance.deliver_cert` | Issuance | `certNumber`, `channel` and `attempt`. First WhatsApp attempt and first SMS fallback use this key. |
| `issuance.deliver_cert.backoff.{0..2}` | Issuance | Same delivery shape with the next attempt. Default queue TTLs are 1, 2 and 4 seconds. |
| `verification.partner_webhook` | Verification | `deliveryId`, `attempt` (starts at 1), `notice` with `eventId`, `eventType`, `certNumber`, `occurredAt` and, for replacements, `replacedByCertNumber`. The delivery worker adds `timestamp` when making the HTTP call. |
| `verification.partner_webhook.backoff.{0..6}` | Verification | Same webhook job shape with the next attempt. Default queue TTLs follow the retry schedule above. |

- The durable inboxes are `skillpass.workflow.inbox`, `skillpass.issuance.inbox` and `skillpass.verification.inbox`. The verification inbox binds `certificate.#` and projects only issued, revoked and replaced facts. The exact worker queues are `issuance.generate_cert`, `issuance.deliver_cert` and `verification.partner_webhook`.
- The direct exchanges `skillpass.retry` and `skillpass.redelivery` implement rejection and TTL redelivery. Unexpected consumer errors use the subscription retry queue and are parked after the configured retry count (three retries by default). Delivery and webhook business retries use their named TTL queues, which dead-letter to the intended worker queue. These broker hops do not add business event types.
- Verification stores the parsed event and its original JSON text in the immutable log before projection in the same transaction. The processed-event gate prevents a repeat projection or webhook for a duplicate ID. Rebuild replays the log in ascending sequence order, deduplicates by ID and creates no webhook jobs.
- `GET /api/events/stream` is an authenticated, live-only workflow SSE feed. It sends a `ready` event and subsequent events filtered by audience. A message's SSE ID is `eventId` and its event name is `eventType`. The SSE JSON carries `eventId`, `eventType`, `correlationId`, `occurredAt` and a limited `payload` containing only relevant values from `batchId`, `certNumber`, `status`, `channel`, `replacesCertNumber` and `replacedByCertNumber`. Refresh the read API after reconnecting.
