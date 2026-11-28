# SkillPass

Phase 1 provides the backend foundation and a minimal React client.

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

Run the Compose tests after starting the stack. The RabbitMQ integration test uses the issuance inbox and parking queue on the Phase 1 stack and expects both queues to be empty. Workflow publishes to the reserved topic exchange in later phases. The issuance and verification inboxes are provisioned at startup with delayed retries and parking queues. Business event consumers are deferred to later phases.
