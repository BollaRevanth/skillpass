# SkillPass

SkillPass provides certificate approval, PDF issuance and delivery, public and partner verification, and a React workspace for each demo role.

```sh
docker compose up --build -d
```

The workflow, issuance, verification, and mock-provider services expose `/health` on localhost ports 4001 through 4004, respectively. The client is on 5173 and RabbitMQ management is on 15672. PostgreSQL, Redis, and AMQP stay on the Compose network. Compose uses the local defaults in `.env.example` unless you set overrides in `.env` or the shell. PostgreSQL creates the three databases and their separate owners on the first start of its data volume. Each database service applies its Prisma migrations before serving traffic.

## Mock providers

- `POST /whatsapp/send` and `POST /sms/send` accept JSON with `to` and `message` strings. Success returns HTTP 202 and a receipt ID.
- `POST /webhook/receive` accepts a JSON object and verifies `X-SkillPass-Signature` against the exact request bytes using `MOCK_WEBHOOK_SECRET`. Send a hex HMAC-SHA256 digest with an optional `sha256=` prefix.
- `GET /admin/config` reads the current settings. `POST /admin/config` applies a partial update. For example, `{"sms":{"mode":"failure"},"webhook":{"mode":"timeout","timeoutMs":1500}}`.
- Each provider supports `healthy`, `failure` (HTTP 503), `timeout` (delay then HTTP 504), and `offline` (connection closed). Set `failureRate` between 0 and 1 for intermittent HTTP 503s in healthy mode.
- `GET /admin/logs` returns the latest 500 provider attempts. Settings and logs live in memory and reset on restart.

## Tests

```sh
npm ci
npm test
```

`npm test` builds the workspace and runs the Vitest suite. Docker must be running. The suite creates a fresh Compose project with separate ports and volumes, seeds it, and removes it after the run. It exercises the full 75-candidate delivery path, duplicate replay, service outages, signed webhook recovery, database and Redis rebuild, and the UI's API proxy and SSE connection.

## Browser workspace

Start Compose, run `npm run seed`, and open [http://localhost:5173](http://localhost:5173). The role selector fills in a demo account. Use **Switch role** to sign in as another account, or open [Public verify](http://localhost:5173/verify) without signing in.

- Training centres upload a CSV, review row errors in the browser, and submit or resubmit batches.
- District and quality officers review pending batches and schedule leave delegations.
- State officers publish course rule versions, record overrides, decide final approvals and name corrections, and revoke certificates.
- Candidates review and download their PDFs and request name corrections.

The earlier `npm run test:compose`, `npm run test:workflow`, and `npm run test:certificates` commands still target the default running demo stack.

## Workflow API

```sh
npm run seed
npm run test:workflow
```

The seed is rerunnable. Demo email addresses use `@skillpass.test` with the local parts `centre`, `district1`, `district2`, `district3`, `quality`, `state`, `candidate1`, and `candidate2`. All use `SkillPass-demo-2026` unless `DEMO_PASSWORD` is configured. The seed registers the verification partner with the SHA-256 hash of `DEMO_PARTNER_API_KEY` and the webhook secret used by the mock receiver.

- `POST /api/auth/login` accepts `email` and `password`. Use the returned `token` as a bearer token. Public `POST /api/auth/register` accepts `name`, `email`, and `password` and provisions candidate accounts. Staff and training centres are provisioned administratively.
- `POST /api/courses` accepts `{code,name,rules}`. `POST /api/courses/:id/rules` accepts the rules object directly. The fields are `minAttendance`, `minMarks`, `requiresPractical`, and `minPracticalMarks`. New uploads pin the latest version and resubmissions keep the upload's version.
- `POST /api/batches` accepts JSON `{courseId,rows}`, raw `text/csv` with `?courseId=…`, or multipart with `courseId` and a CSV `file`. The row keys are `candidateEmail,candidateName,attendance,marks,practicalMarks`. Scores run from 0 to 100 with up to two decimals. Missing practical marks fail qualification only when practicals are required. Each upload accepts 1–2,000 rows. Error rows are one-based and `row: 0` identifies upload metadata or the CSV header. A new roster email provisions a candidate profile without login credentials. Existing candidate profiles keep their registered names.
- Submit a draft with `POST /api/batches/:id/submit`. Use `PUT /api/batches/:id/resubmit` with a replacement roster after a return. Resubmission starts a new review round and prior votes remain in the audit log. Use `GET /api/batches` or `GET /api/batches/:id` to inspect authorized batches.
- `POST /api/batches/:id/decisions` accepts `{decision,reason?,stage?}`. Pass the displayed stage to guard against stale actions. District decisions require two distinct approving actors and represented seats. State can override a failed evaluation through `POST /api/batches/:id/candidates/:candidateId/override` with `{overrideReason}`.
- `POST /api/delegations` accepts `{toOfficerId,startsAt,endsAt}`. Use `GET /api/batches?assignedToMe=true` to view your queue. The SLA worker tries one handoff per stage, then escalates the batch to state review. Configure the deadline, SLA check interval, and outbox check interval with `WORKFLOW_SLA_MS`, `WORKFLOW_SLA_POLL_MS`, and `WORKFLOW_OUTBOX_POLL_MS`.
- `POST /api/certificates/:certNumber/revoke` accepts `{reason}`. `POST /api/corrections` accepts `{certNumber,correctedName,reason}` and `POST /api/corrections/:id/decision` accepts `{decision,reason?}`. Workflow recognizes certificates after receiving issuance or replacement events from RabbitMQ. Those event payloads carry `certNumber`, `candidateId` and `batchId`. A replacement also carries `replacesCertNumber`.
- `GET /api/events/stream` is a live bearer-authenticated SSE feed. Browsers can use streaming `fetch` with the Authorization header. The feed scopes updates to authorized users and excludes roster and correction details. Use the read API to refresh state after reconnecting. Outbox messages are retried with the same event ID if the broker confirm or database update fails.

## Issuance and verification

- State approval durably schedules one PDF job for each qualifying candidate. Issuance keeps one original per batch and candidate and one active certificate per candidate and course. PDFs persist in the `certificate-data` Docker volume. Each QR opens `/verify/:certNumber` at `PUBLIC_VERIFICATION_URL`.
- `GET http://localhost:4002/api/certificates/:certNumber/download` accepts a workflow bearer token from the certificate owner or a state officer. Sign in again to obtain a token containing the state role after upgrading from Phase 2.
- Delivery tries WhatsApp once plus three delayed retries before starting SMS. SMS uses the same retry limit. When an approval event includes a candidate phone, issuance uses it. Demo rosters carry email addresses, which the local mock providers accept as recipients. Provider calls and partner webhooks are at-least-once and carry stable delivery identifiers for deduplication.
- `GET http://localhost:4003/api/v1/verify/:certNumber` is public and returns masked details and `VALID`, `REVOKED`, `REPLACED`, or `NOT_FOUND`. A missing certificate returns HTTP 404. Replacement responses include `replacedByCertNumber`. The verifier reads its own PostgreSQL database and can continue serving with workflow and issuance stopped.
- `POST http://localhost:4003/api/v1/verify/bulk` takes `{"certNumbers":["..."]}` and the `X-API-Key` header. Send up to 1,000 numbers. Results follow input order. The limit counts requests per partner over a rolling minute and returns `Retry-After` on HTTP 429. During Redis downtime the limiter uses local process memory.
- Interested partners receive revocation and replacement webhooks after performing a bulk lookup. The signature covers the exact JSON bytes, including the timestamp, and retries retain the same `X-SkillPass-Event-Id`. Delays grow to one minute and delivery continues until the partner accepts the webhook.
- `POST http://localhost:4003/api/internal/rebuild` requires `X-Internal-Key` matching `VERIFICATION_INTERNAL_KEY`. Run `npm run rebuild` to call the same operation from Compose. Rebuild replaces the projection from the immutable event log without resending partner webhooks. Cache revisions prevent stale results if Redis is unavailable while a certificate changes.

Run `npm run seed` before `npm run test:certificates`. The certificate suite temporarily stops and restarts local services and changes mock provider modes to exercise recovery.
