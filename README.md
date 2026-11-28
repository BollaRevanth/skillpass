# Requirements Note

SkillPass is a certificate approval, issuance and verification system. The brief left several rules open. This repository makes the following choices.

- **Which rules apply.** An upload pins the latest course rule version. A returned batch can replace its roster and restart review, while its original rule version and the audit history stay attached. Attendance and marks run from 0 to 100 with up to two decimal places. Missing practical marks fail qualification when practicals are required.
- **Who can approve.** District review requires two distinct actors and two distinct represented officer seats in the centre's district. Batches with at least 50 candidates also need quality review. State approval closes the ordinary review path. A state override requires a reason and an audit entry. The SLA worker tries one eligible reassignment per stage, then escalates an overdue district or quality review to state.
- **What is issued.** Approval sends only qualified candidates, including recorded overrides. Each batch and candidate can have one original. Each candidate and course can have one active certificate across batches. A correction creates a new PDF and certificate number linked to its predecessor.
- **What immediate verification means.** State revocation returns HTTP 202 after committing the command. The employer sees `REVOKED` once Verification consumes it. A database revision prevents a stale Redis hit from restoring `VALID` after that commit.
- **How quotas and delivery work.** The partner limit counts requests in a rolling minute. One bulk request can carry up to 1,000 numbers. Issuance tries WhatsApp, then SMS after exhaustion. Each channel gets an initial attempt and three retries. Demo rosters provide email addresses, which the mock providers accept as recipients.

## Architecture

```mermaid
flowchart LR
    Browser["React/Vite browser workspace · 5173"]
    Partner["Employer / partner portal"]
    WF["Workflow API & SSE · 4001"]
    IS["Issuance API & workers · 4002"]
    VE["Verification API & webhook worker · 4003"]
    Mock["Mock WhatsApp, SMS & webhooks · 4004"]
    MQ["RabbitMQ 3 topic exchange · skillpass.events"]
    Redis[("Redis 7")]
    PDFs[("/data/certs volume")]

    subgraph PG["PostgreSQL 16 · separate databases and app roles"]
        WDB[("workflow_db")]
        IDB[("issuance_db")]
        VDB[("verification_db")]
    end

    Browser -->|"Vite proxy / workflow and SSE"| WF
    Browser -->|"Private PDF downloads"| IS
    Browser -->|"Public verification"| VE
    Partner -->|"Single or X-API-Key bulk lookup"| VE
    WF --> WDB
    IS --> IDB
    IS --> PDFs
    VE --> VDB
    VE --> Redis
    WF <-->|"Outbox and certificate facts"| MQ
    IS <-->|"Approval commands and issuance facts"| MQ
    VE <-->|"Certificate projection and webhook jobs"| MQ
    IS -->|"WhatsApp / SMS"| Mock
    VE -->|"Signed HTTP POST"| Mock
    VE -->|"Signed HTTP POST for configured partners"| Partner
```

## Service boundaries

| Service | Default port | Owns | Why it is separate |
| --- | --- | --- | --- |
| Workflow | 4001 | Accounts and roles, courses and immutable rules, batches, votes, delegations, audit records and the approval outbox | Validation and authorization share one transaction with the decision. Review can continue while downstream work catches up. |
| Issuance | 4002 | Certificates, replacement links, PDFs, and delivery attempts | PDF rendering, message retries and certificate uniqueness have a different workload and failure profile from the review API. |
| Verification | 4003 | Immutable certificate event log, public projection, partner keys and lookup records, webhook delivery state, Redis cache and rate counters | Employer reads depend on the verification database. Workflow and Issuance may be stopped while Verification continues to serve previously projected records. |
| Mock providers | 4004 | In-memory provider behavior and the latest 500 attempts | Test and demo operators can simulate HTTP failures, delays and disconnections without using real recipients or vendors. |
| Client | 5173 | Browser workspace, public verify form and same-origin API proxy | The UI uses the same APIs as integration tests and refreshes its data from authenticated SSE notifications. |

All four backends expose `GET /health`. RabbitMQ management is on 15672. AMQP, Redis and PostgreSQL stay on the Compose network. The certificate volume is private to Issuance in the local stack.

## Event Catalogue

The RabbitMQ topic exchange is `skillpass.events`. All messages carry `eventId`, `eventType`, envelope `version: 1`, `occurredAt`, `correlationId`, `producer` and `payload`. The first routing key equals the event type. Detailed field names, routing, signer behavior and JSON examples are in [Webhooks and events](docs/WEBHOOKS_AND_EVENTS.md).

| Event or job key | Producer | Consumer | Meaning and key payload fields |
| --- | --- | --- | --- |
| `batch.status_updated` | Workflow | Workflow SSE | `batchId` and `status`, with optional `stage`, `approvals` or SLA `reason`. |
| `batch.approved` | Workflow | Issuance, Workflow SSE | Final approval with centre, batch, course, pinned rule version and qualified candidate list. |
| `certificate.revoked` | Workflow | Issuance, Verification, Workflow SSE | Revocation command with certificate number, candidate and batch IDs, reason, actor and `revokedAt`. Verification projects the result and schedules partner notifications. |
| `certificate.correction_approved` | Workflow | Issuance, Workflow SSE | Approval to replace the old certificate, with `correctionId`, `correctedName`, actor and candidate/batch IDs. |
| `certificate.issued` | Issuance | Verification, Workflow projection and SSE | Certificate number, masked candidate name, course and rule version, PDF hash and issuance time. |
| `certificate.replaced` | Issuance | Verification, Workflow projection and SSE | Issued-certificate fields for the new certificate plus `replacesCertNumber` for the old one. |
| `delivery.status_updated` | Issuance | Workflow SSE | Certificate and recipient identifiers, channel, attempt, outcome and retry/fallback flags. |
| `issuance.generate_cert` | Issuance | Issuance PDF worker | One job for each selected candidate, with course, candidate and rule version data plus `approvedAt`. |
| `issuance.deliver_cert` | Issuance | Issuance delivery worker | Certificate number, channel and attempt. Used to start WhatsApp or the SMS fallback. |
| `issuance.deliver_cert.backoff.{0..2}` | Issuance | Issuance delivery worker after TTL | Same delivery payload with the next attempt. Default delays are 1, 2 and 4 seconds. |
| `verification.partner_webhook` | Verification | Verification webhook worker | `deliveryId`, `attempt` and the notice derived from a revocation or replacement. |
| `verification.partner_webhook.backoff.{0..6}` | Verification | Verification webhook worker after TTL | Same webhook job with the next attempt. Default delays grow from 1 second to 60 seconds. |

The direct exchanges `skillpass.retry` and `skillpass.redelivery` support retry and parking for unexpected consumer errors. These broker routes do not introduce additional business event types.

## Key technical decisions and trade-offs

| Decision | Benefit | Trade-off |
| --- | --- | --- |
| Separate PostgreSQL databases and service roles | Transaction ownership is explicit and public verification can run without calling the other APIs. | Cross-service changes are eventually consistent and need reconciliation and lag monitoring. |
| Batch row locks, unique voting seats and pinned rule versions | Concurrent reviewers cannot advance the same batch twice. Existing batches keep reproducible decisions. | Review writes for a single batch serialize. A resubmission starts a new voting round and the audit log preserves past decisions. |
| Transactional outbox, manual acknowledgements and publisher confirms | A committed approval survives broker or worker interruption. Certificate jobs can be replayed. | RabbitMQ and external HTTP delivery remain at-least-once. The consumer must deduplicate by event ID and constrain business identity in PostgreSQL. |
| Deterministic PDF numbers, atomic local writes and partial unique indexes | Retried jobs preserve certificate identity. One original and one active certificate are enforced across concurrent workers. | A filesystem write and a database commit can fail independently. A crash can leave an unreferenced file, and an existing active certificate suppresses a second issuance for the course. |
| PostgreSQL verification log and revision-checked Redis cache | Verification can rebuild from event history and avoid stale positive reads after revocation, even across a Redis restart. | Cache hits still read the revision row in PostgreSQL. The global revision can invalidate otherwise reusable results, and the current rebuild takes locks. |
| Redis sliding window with a per-process memory fallback | Healthy replicas share partner quotas. Requests can proceed during a cache outage. | Memory quotas become local to each process during Redis downtime. |
| Live SSE as a UI notification | A thin browser client stays current without polling continuously. | SSE has no durable replay. The browser refreshes its API snapshot after reconnecting. |

## Run and verify

Use [SETUP.md](SETUP.md) for a fresh clone, demo accounts and a reproducible verification outage demo. The [OpenAPI document](docs/openapi.yaml) lists the implemented HTTP routes and the [production plan](DEPLOYMENT.md) describes target capacity and operational changes.

```sh
npm ci
docker compose up --build -d
npm run seed
npm test
```

Open [SkillPass](http://localhost:5173) to select a demo role. Public verification is available at [localhost:5173/verify](http://localhost:5173/verify).

## AI Usage

AI assisted with the service design, implementation, integration tests, browser workspace and submission documentation. The work was checked against the repository and executable behavior. TypeScript builds run before `npm test`. The Vitest suite provisions a separate Compose project, seeds real databases, tests the 75-candidate WhatsApp-to-SMS path, replays approval messages, stops upstream services, verifies the webhook HMAC over the captured bytes, and compares rebuilt verification responses. Additional checks exercised Chromium role switching, CSV errors, PDF download, and scanning the embedded QR. These checks establish demo behavior at the tested workload. The production estimates in [DEPLOYMENT.md](DEPLOYMENT.md) still require load testing.

## Known Limitations & Next Steps

- The stack uses a single PostgreSQL container with three logical databases, standalone Redis, a single RabbitMQ node, local certificate storage and demo secrets. Production requires separate failure domains, managed secrets and private object storage.
- The provider adapter calls the local mock endpoints. Real messaging needs verified phone numbers, vendor provisioning, persistent delivery idempotency, outage budgets and DLQ operations. The mock configuration and logs reset on restart.
- Partner keys are seeded or provisioned in the database. Add an administrative key rotation workflow, request-cost quotas, abuse controls and strict outbound webhook destination validation before opening access to external portals.
- Verification's global projection revision and synchronous lookup logging are benchmark targets. Test batch sizes and bursts, then consider partitioned logging, a per-certificate freshness strategy and build-and-swap projection rebuilds.
- Public registration creates candidate accounts. Administrative provisioning, account lifecycle, staff MFA and partner onboarding need production identity operations.
- Only the demonstrated workloads were tested. Qualify the production plan with capacity, backup-restore and prolonged failure drills before deploying.
