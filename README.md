# SkillPass

SkillPass provides a working certificate approval workflow, an event-driven backend foundation, and a minimal React client.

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
npm run test:compose
```

Run the Compose tests after starting the stack. The retry test uses disposable RabbitMQ queues.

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
