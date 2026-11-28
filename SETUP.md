# Setup

## 1. Clone and install

Install Git, Node.js **22.12 or later in the 22.x series**, npm and Docker with the Compose v2 plugin. Start Docker Desktop or the Docker daemon and check `docker compose version`. Run the following in PowerShell from the directory where you want the checkout.

```powershell
git clone https://github.com/BollaRevanth/skillpass.git skillpass
Set-Location skillpass
node --version
docker compose version
npm ci
```

Compose has local demo defaults. To override them, copy `.env.example` to `.env` and edit the copy before the first startup. Docker's PostgreSQL init SQL runs on a fresh data volume. Keep the passwords matched to the initialized roles for later starts.

## 2. Start the stack

```powershell
docker compose up --build -d
docker compose ps
```

Wait for the four backend containers to show healthy. The one-shot `rabbitmq-policy` container exits with code 0 after applying the retry policy. The database services run `prisma migrate deploy` at startup. On a clean volume, PostgreSQL creates `workflow_db`, `issuance_db` and `verification_db` with separate app roles.

| Service | Default local address |
| --- | --- |
| React/Vite | `http://localhost:5173` |
| Workflow API | `http://localhost:4001` |
| Issuance API | `http://localhost:4002` |
| Verification API | `http://localhost:4003` |
| Mock providers | `http://localhost:4004` |
| RabbitMQ management | `http://localhost:15672` |

Each backend serves `GET /health`. PostgreSQL, Redis and AMQP use the Compose network. The browser uses the Vite gateway to reach the APIs on the same origin. PDFs persist in `certificate-data`, mounted at `/data/certs` in issuance.

```powershell
foreach ($port in 4001..4004) {
    Invoke-RestMethod "http://127.0.0.1:$port/health"
}
```

If a service stays unhealthy, run `docker compose logs --tail 100 workflow-service issuance-service verification-service rabbitmq-policy`.

## 3. Seed and sign in

```powershell
npm run seed
```

This rerunnable command seeds eight workflow accounts and one verification partner in their respective databases. It does not create a course or a certificate. Open [SkillPass](http://localhost:5173) and choose a demo role from the sign-in form. All demo email addresses end in `@skillpass.test`.

| Role | Email local part |
| --- | --- |
| Training centre | `centre` |
| District officers in the same district | `district1`, `district2`, `district3` |
| Quality officer | `quality` |
| State office | `state` |
| Candidates | `candidate1`, `candidate2` |

The default password is `SkillPass-demo-2026` for every demo account. The default bulk partner key is `skillpass-demo-partner-key-2026`. The seed stores its SHA-256 hash. Its webhook points to `http://mock-providers:4004/webhook/receive` and uses the same secret configured on the mock provider. These values are for the local demo.

## 4. Issue a certificate for the outage demonstration

1. Sign in as **State office**. In **Course rules** create a course with a unique code using the default rules.
2. Save the CSV below as `roster.csv`. Switch to **Training centre**, select the new course, upload the file, then select the draft and submit it.
3. Switch to **District officer 1** and approve the batch. Switch to **District officer 2** and approve it. This one-candidate batch goes directly to state review. A batch with at least 50 candidates visits quality review first.
4. Switch to **State office**, open **Final approval**, then approve the batch.
5. Switch to **Candidate 1**. Wait for the certificate in **My certificates**, then copy its number or follow its public verification link.

```csv
candidateEmail,candidateName,attendance,marks,practicalMarks
candidate1@skillpass.test,Demo Candidate One,95,90,
```

## 5. Run the full test suite

```powershell
npm test
```

The root command compiles the workspace and runs Vitest against a fresh, separately seeded Compose project. It allocates its own host ports and volumes, runs the failure scenarios, then removes that project. Your demo data and running development project are kept. The current suite has 15 tests, including the 75-candidate SMS fallback and the 1,000-certificate partner request. The older `test:compose`, `test:workflow` and `test:certificates` commands target the default live stack.

## 6. Stop Workflow and verify independently

Copy an **active** certificate number from step 4. Substitute your own partner key if you changed the local defaults.

```powershell
$certNumber = 'REPLACE_WITH_A_REAL_CERTIFICATE_NUMBER'
$partnerHeaders = @{ 'X-API-Key' = 'skillpass-demo-partner-key-2026' }
$bulkBody = @{ certNumbers = @($certNumber, 'DEMO-NOT-FOUND') } | ConvertTo-Json -Compress

Invoke-RestMethod "http://localhost:4003/api/v1/verify/$certNumber"
Invoke-RestMethod 'http://localhost:4003/api/v1/verify/bulk' -Method Post -Headers $partnerHeaders -ContentType 'application/json' -Body $bulkBody

docker compose stop workflow-service
docker compose ps
Invoke-RestMethod "http://localhost:4003/api/v1/verify/$certNumber"
Invoke-RestMethod 'http://localhost:4003/api/v1/verify/bulk' -Method Post -Headers $partnerHeaders -ContentType 'application/json' -Body $bulkBody
```

The public result is still `VALID` for the active certificate. Bulk still returns `VALID` and `NOT_FOUND` in input order. The anonymous browser page remains available at `http://localhost:5173/verify/<certNumber>`. Verification serves its own PostgreSQL projection and Redis cache.

Restart Workflow or shut down the demo when finished.

```powershell
docker compose start workflow-service
# Stop and remove containers while retaining the named volumes.
docker compose down
```

See [the API specification](docs/openapi.yaml) and [the webhook and event guide](docs/WEBHOOKS_AND_EVENTS.md).
