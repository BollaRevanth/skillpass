# Production deployment plan

This is a target design for 200,000 registered users, approximately 20,000 daily active users, and results-day bursts. The repository currently runs a single-host Compose demo. The production topology, scaling parameters and budgets below are proposals. The largest automated issuance case uses 75 certificates, so these capacity figures require a representative load test.

## Architecture

```mermaid
flowchart LR
    Users["Candidates, centres and officers"]
    Partners["50 partner portals"]
    Edge["TLS / CloudFront and WAF"]
    ALB["API routing and partner admission"]
    Web[("Private S3 bucket for static client")]
    Vendors["WhatsApp / SMS vendors"]
    Egress["Restricted webhook egress"]

    subgraph VPC["Private subnets across Availability Zones"]
        W["ECS Workflow API, SSE and SLA"]
        I["ECS Issuance API"]
        V["ECS Verification API"]
        PDF["ECS PDF workers"]
        Delivery["ECS delivery workers"]
        Project["ECS verification projector"]
        Hook["ECS webhook workers"]
        MQ["Private Amazon MQ RabbitMQ cluster"]
        WD[("RDS Workflow")]
        ID[("RDS Issuance")]
        VD[("RDS Verification")]
        Cache[("ElastiCache Redis primary and replica")]
    end

    Docs[("Private certificate S3 bucket")]
    Users --> Edge
    Partners --> Edge
    Edge --> Web
    Edge --> ALB
    ALB --> W
    ALB --> I
    ALB --> V
    W --> WD
    I --> ID
    I --> Docs
    V --> VD
    V --> Cache
    W <-->|"Outbox and certificate facts"| MQ
    MQ --> PDF
    PDF --> Docs
    PDF --> ID
    ID -->|"Outbox relay"| MQ
    MQ --> Delivery
    Delivery --> ID
    Delivery --> Vendors
    MQ --> Project
    Project --> VD
    VD -->|"Webhook outbox relay"| MQ
    MQ --> Hook
    Hook --> VD
    Hook --> Egress
    Egress --> Partners
```

### Hosting choices

- **Edge and containers.** Deliver the compiled Vite client from S3 through CloudFront. Map browser API paths and documented public endpoints to an Application Load Balancer. Skip CDN caching for verification JSON and keep SSE unbuffered with an idle timeout that accommodates the current 15-second heartbeat. Use WAF and a partner admission tier, leaving the internal rebuild route reachable only from an operator network. ECS on Fargate gives independent task scaling without running a cluster of application hosts. [AWS Fargate pricing](https://aws.amazon.com/fargate/pricing/), [ALB pricing](https://aws.amazon.com/elasticloadbalancing/pricing/)
- **PostgreSQL.** Use a separately sized Multi-AZ RDS PostgreSQL instance for each service. This preserves database ownership and lets Verification survive a Workflow database incident. Use connection budgets and a compatible pooling setup after tuning Prisma transaction behavior. Start with Verification write traffic on the primary so a replica cannot return a stale positive verification. Enable encrypted backups and run restore and replay drills. [RDS for PostgreSQL pricing](https://aws.amazon.com/rds/postgresql/pricing/)
- **RabbitMQ.** Begin testing on a private three-AZ Amazon MQ RabbitMQ cluster with TLS and quorum queues. Use a currently supported release and validate the application's DLX, TTL, queue limits, confirms and parking policies against managed defaults before cutover. Monitor memory alarms, disk headroom and oldest messages. Keep backlog in outbox tables once broker guardrails engage. A single broker node is suitable for the local demo. [Amazon MQ quorum queues](https://docs.aws.amazon.com/amazon-mq/latest/developer-guide/quorum-queues.html), [broker best practices](https://docs.aws.amazon.com/amazon-mq/latest/developer-guide/best-practices-broker-setup.html)
- **Redis.** Use an encrypted ElastiCache primary and replica with automatic failover and cluster mode disabled initially. The existing bulk path uses one `MGET` across keys, and a shard migration would require slot-aware reads. Keep PostgreSQL authoritative for verification state and validate that cache cold starts stay within the database connection budget. [ElastiCache pricing](https://aws.amazon.com/elasticache/pricing/)
- **Worker separation.** Add worker-only entrypoints and feature flags before scaling. Today the issuance and verification HTTP processes also start their consumers and outbox relays. In production, scale PDF generation, provider delivery and partner webhooks independently. Keep the verification projector isolated from bulk requests and webhook timeouts. Set a ceiling on each worker pool from database and provider capacity. Run migrations as deployment jobs before activating updated tasks.

## Capacity and backlog math

### Results day

At `800 batches/h × 75 candidates`, plan for **60,000 PDFs/h and 60,000 successful notifications/h**, or **16.67/s** each. The planning case treats all 75 candidates per batch as qualifying. Batch approval itself averages one batch every 4.5 seconds at that peak. The work expands after approval.

| Workload | Planning assumption and steady capacity | Outage and catch-up |
| --- | --- | --- |
| PDF and QR generation | Benchmark a 1 vCPU, 2 GB worker to a raw target of 3 PDFs/s. At a 70% operating target it contributes 2.1 PDFs/s. Eight workers cover 16.67/s. Prewarm ten for 21/s on scheduled results days. | A 30-minute pause leaves 30,000 PDFs. With new traffic still at peak, ten workers clear it in `30,000 ÷ (21 − 16.67) ≈ 1.9 hours`. Sixteen workers yield 33.6/s and clear it in about 30 minutes, provided PostgreSQL and object storage keep up. |
| Provider delivery | At an assumed 10 calls/s per worker and 70% target, budget 7 calls/s per worker. Three workers cover steady healthy traffic. Include provider-side concurrency and sender quotas. | Four failed WhatsApp attempts plus one successful first SMS attempt imply 83.3 calls/s. Twelve workers barely cover that rate. Sixteen support 112/s. A 30-minute halt at that five-attempt mix leaves up to 150,000 attempt-equivalents. Clearing with peak traffic still arriving takes about 87 minutes at 16 workers. If both channels fail all four attempts, the naive upper rate is 133.3 calls/s. Suspend or pace calls with circuit breakers to protect recovery capacity. |
| Approval, projection and outboxes | Keep at least two API tasks per service across AZs. Add isolated projection and outbox workers sized on oldest-row age and real publish/commit rates. Load-test worker concurrency, event byte size, quorum replication, and DB connection budgets. | Track backlog as `current arrivals − completions`. Base scaling on oldest job age plus predicted clearance, using `backlog ÷ (service rate − arrival rate)`. If service rate does not exceed arrivals, scale within dependency limits or slow new dispatch. |

Choose worker counts after measuring full pipeline throughput with real template size, database contention, storage writes and vendor behavior. A 100 KiB PDF assumption means approximately **5.7 GiB of new PDFs per peak hour**, before downloads or replicas. Prewarm before scheduled releases, and load-test short surges above the hourly average.

### Partner API

Two million certificate lookups per day average **23.15 certificates/s**. Requests per second vary with batch size. Fifty portals submitting 1,000 items together create **50,000 certificate lookups** in 50 requests. As an initial acceptance test, target **500 certificate lookups/s** while sustaining **230/s** background load. Pacing the burst at the remaining 270/s would take about **185 seconds**. Use `429` and `Retry-After` as admission feedback and have portals retry with jitter.

The current implementation uses a per-partner request window, batched Redis reads and an array lookup in PostgreSQL. It records each distinct certificate number in the request, including misses. At full volume that could be **60 million lookup rows per 30 days**. If a row and its share of indexes occupy 150–300 bytes, that is roughly **9–18 GB/month** before index bloat, replicas and backups. Measure real footprint, partition and retain lookups to policy, and materialize a durable first-seen partner/certificate interest index before expiring raw history so webhook entitlement survives.

Benchmark the shared projection revision row and synchronous lookup inserts with cold caches and steady revocation traffic. If they become bottlenecks, replace the global revision with a measured equivalent per-certificate freshness design and keep the database authoritative. Build a replacement projection offline, then swap under a short controlled lock after catching up to a recorded log position. The current rebuild truncates and replays in one transaction.

## Failure handling matrix

| Failure | Behavior in the repository | Production response and recovery |
| --- | --- | --- |
| Service crash or worker restart | PostgreSQL keeps committed work and pending outbox rows. RabbitMQ can redeliver unacknowledged work. Processed-event IDs and certificate uniqueness protect persisted state. SSE clients reconnect and refresh. | Replace the task and inspect oldest backlog and parking queues. Drain workers gracefully on rollout. Reconcile any object written before an interrupted certificate transaction. External provider calls remain at-least-once across ambiguous timeouts. |
| Broker outage | Business transactions can persist outbox rows without a broker confirmation. Projection and delivery lag while the broker is unavailable. Public reads can serve the last committed projection. | Alert on oldest unpublished row and projection freshness. Recover quorum, replay from outboxes and reconcile with event IDs. Surface degraded freshness or temporarily fail positive verification beyond the stale-data budget until revocation facts catch up. |
| Redis restart | Verification reads PostgreSQL on a cache miss or Redis error. The revision gate rejects stale hits. Partner rate limiting uses per-process memory during fallback. | Keep conservative edge caps active, alert on fallback and DB load, and warm cache gradually. Rejoin the distributed limiter after failover. Local fallback alone gives a looser global quota across replicas. |
| WhatsApp outage | One initial attempt and three retries precede SMS fallback. Each outcome is recorded. | Open a vendor circuit breaker and pace SMS within sender limits. Reserve quota for fallback, keep verified numbers and vendor idempotency keys, and reconcile ambiguous deliveries before resending. |
| SMS outage | SMS has one initial attempt and three retries once selected. The certificate remains verifiable and downloadable. | Alert on terminal failures and keep failed notifications available for controlled replay. Reconcile delivery receipts before running an operator retry. |
| Partner webhook down for 24 hours | Eligible notifications retain pending records and retry with a one-minute cap. Successful calls are deduplicated locally by partner and event ID. | Pause attempts behind a per-partner circuit breaker, retain notices, and resume via bounded, jittered catch-up. A single partner with 5,000 pending events could otherwise cause up to about 7.2 million capped attempts over 24 hours if they were pending throughout. Require recipient-side event ID deduplication and support a reconciliation export. |
| Slow PostgreSQL | Review locks, outbox claims, verification revision checks and lookup logging contend for connections. Delivery and webhook workers hold a row lock across one external attempt. | Limit worker concurrency, rate-limit new bulk work and watch lock waits, statement timeouts and pool saturation. Move external attempts outside the transaction using expiring leases and fencing before increasing throughput. Replaying after ambiguous success still requires idempotency. |

## Partner and certificate security

- **Partner access.** Issue distinct high-entropy API keys, store only hashes, and keep key IDs and partner access auditing. The demo has one key record per partner. Add overlapping key rotation and disable/revoke operations before partner launch. Enforce a request rate and a separate certificate-unit quota, along with body size, concurrency and global capacity limits. Return `429` with `Retry-After` and keep isolation across partners. Add WAF and per-credential anomaly monitoring for enumeration, including miss ratio and sudden operation volume. Use opt-in partner IP rules where their egress is stable.
- **Webhook access.** Keep webhook secrets encrypted with managed keys, rotate separately from API keys, and allow only verified HTTPS destinations. Route webhook traffic through a restricted egress tier with DNS and destination-IP checks on connection. Deny private and metadata endpoints and keep redirects disabled. Preserve exact-body HMAC, stable event IDs and signed timestamps. [Current webhook contract](docs/WEBHOOKS_AND_EVENTS.md)
- **PDF storage.** Replace `/data/certs` with encrypted, private S3 object storage. Use immutable keys per certificate number and retain the SHA-256 hash. Prefer a conditional object write or recoverable staging/finalizing protocol, then associate the object with its database record. Reconcile abandoned objects by checking referenced keys before applying retention. Use a narrow IAM role per worker and disable public bucket access. The private download API checks the certificate owner or state role before either streaming or handing out a short-lived signed URL. Never put the private URL in the QR. The QR points to public verification.
- **Application access.** Use managed secrets and short-lived role-bearing credentials with an explicit issuer and audience. Add staff MFA and audited administrative provisioning. Use per-service DB and RabbitMQ principals. Keep the mock and demo seed out of production. Public results continue to omit names in full, email, phone, marks and PDF paths.

## Monitoring, alerts and release gates

Propagate `correlationId`, `eventId` and the relevant domain IDs across HTTP, outbox and consumers. Collect API latency/errors, database pool and lock waits, Redis fallbacks, RabbitMQ age/depth/unacked counts and parking counts, PDF throughput, per-channel outcomes and per-partner callback age. Redact raw rosters, keys, webhook secrets and private document URLs from logs. Sample traces to manage cost.

Use these as initial alert thresholds and verify them under load.

- Page when public verification error rate exceeds 1% for five minutes, or when p95 exceeds 250 ms for 10 minutes under the accepted load. Target p95 below two seconds for a 1,000-item bulk request at the agreed tier.
- Alert when revocation-to-projection p99 exceeds 10 seconds for five minutes, or any results-day outbox age exceeds 60 seconds. Gate verification freshness or use an explicit degraded response if projection lag exceeds the signing authority's tolerance for stale positives.
- Alert on any new issuance or verification parking message. Page on sustained RabbitMQ disk or memory alarms, connection rejection, database pool use over 80% with wait growth, Redis fallback lasting over two minutes, or a delivery success-rate drop over five minutes. Escalate a partner webhook backlog aging beyond 15 minutes to its operator.
- Before release, test broker failover, cold Redis, simultaneous bulk bursts, DB failover, results-day upload approval and document replay. Prove backups and immutable event history can restore the three domains, then run a full results-day rehearsal with provider sandbox quotas. Prefer a canary and rollback that preserve schema compatibility and unpublished outbox rows.

## Rough monthly budget

USD planning estimate for US East (N. Virginia), 730 hours/month, on-demand, before taxes, messaging and cross-region disaster recovery. Prices referenced on 28 November 2026. Use the region required by the deployment and obtain current provider quotes before committing.

| Cost item | Monthly planning range | Basis |
| --- | ---: | --- |
| ECS on Fargate | $290–360 | Six API tasks and two webhook/projector tasks at 0.5 vCPU / 1 GB, plus four baseline PDF/delivery tasks at 1 vCPU / 2 GB, total about $288 at the reference rates of $0.04048/vCPU-hour and $0.004445/GB-hour. Burst workers and reconciliation add to this. [Fargate pricing](https://aws.amazon.com/fargate/pricing/) |
| RDS PostgreSQL | $650–1,450 | Three independently sized Multi-AZ databases, storage and backups. Verification gets the largest share for lookup writes and event replay. Use the calculator for specific instance families and provisioned storage. [RDS pricing](https://aws.amazon.com/rds/postgresql/pricing/) |
| Amazon MQ | $600–950 | Three `mq.m7g.large` nodes at $0.2734 per node-hour are approximately $599 for 730 hours, plus EBS. Larger brokers or longer durable backlogs raise this line. [Amazon MQ pricing](https://aws.amazon.com/amazon-mq/pricing/) |
| ElastiCache | $70–230 | Two provisioned nodes. Size the memory and throughput against hot keys, concurrent partner limits and failover load. [ElastiCache pricing](https://aws.amazon.com/elasticache/pricing/) |
| S3 and PDF requests/transfer | $30–130 | Around 1 TB of retained certificates plus upload/download requests and transfer. True cost depends on retention, storage class, and download volume. [S3 pricing](https://aws.amazon.com/s3/pricing/) |
| ALB, CDN and WAF | $40–140 | ALB hourly charge plus LCUs, WAF rules and requests. Budget separately for high SSE concurrency, body size and edge cache misses. [ALB pricing](https://aws.amazon.com/elasticloadbalancing/pricing/), [WAF pricing](https://aws.amazon.com/waf/pricing/) |
| Networking, logs, alarms and secrets | $100–350 | NAT and private endpoints, monitoring ingestion and retention, and secret management. Audit records stay in PostgreSQL under a defined retention policy. [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/), [VPC pricing](https://aws.amazon.com/vpc/pricing/) |
| **Infrastructure total** | **About $1,800–3,600** | Excludes real vendor charges and engineering/on-call effort. |

Messaging can exceed compute spend. Four equivalent peak hours per month produce 240,000 notifications. If all 240,000 are billable WhatsApp utility messages to India through AWS, the published AWS message fee of $0.002 each alone is about **$480**. Add Meta's destination/category charge. As a sensitivity example, 10% SMS fallback at an assumed $0.01–$0.04 per billable segment adds **$240–$960**. The SMS range is a budgeting assumption. Templates, routes, segments and carrier fees need a separate quote. [AWS End User Messaging pricing](https://aws.amazon.com/end-user-messaging/pricing/)

Multi-AZ databases and a private broker cost more than consolidating services on one host, and protect verification reads from a broader set of upstream failures. Once load and the bill stabilize, consider capacity commitments for the always-on portion, lifecycle rules for older PDF objects and capped observability retention. Preserve headroom and keep on-demand burst capacity until results-day benchmarks are repeatable.
