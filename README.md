# Offline-First Warehouse Scanner & Ops Replay Console

[![CI](https://github.com/EgorKorol/offline-warehouse-scanner/actions/workflows/ci.yml/badge.svg)](https://github.com/EgorKorol/offline-warehouse-scanner/actions/workflows/ci.yml)
[![Walkthrough](https://img.shields.io/badge/Loom-2--Min_Walkthrough-625DF5?logo=loom&logoColor=white)](https://www.loom.com/share/b4a237e838384f87945d8af71d5e9186)

Reference implementation of a warehouse wave-picking handheld terminal (`HID` barcode wedge + `IndexedDB` write-ahead queue) paired with a real-time operator `DLQ Replay` console and live `PostgreSQL 18` row-lock telemetry.

> **Video Walkthrough & Live AWS Demo:** [**Watch the 2-minute walkthrough on Loom**](https://www.loom.com/share/b4a237e838384f87945d8af71d5e9186). To avoid idle cloud charges (`ALB` + `ECS Fargate` + `RDS PostgreSQL 18`), the live AWS environment is spun up on demand (`cdk deploy` / `cdk destroy`). Reach out if you'd like me to spin it up for a live walkthrough, or run the full stack locally in one command via `docker compose up --build`.

## Field Problem & Interactive Scenarios

Warehouse pickers operating Android handheld terminals (`Zebra TC52`, `Honeywell`) regularly walk into steel-racking Wi-Fi dead zones or suffer mid-flight HTTP response drops while switching access points. Naive client retries double-deduct stock, while unserialized concurrent picks drive bin balances negative.

The application boots directly into a zero-login split-screen lab (`Simple` and `Detailed` modes) where every distributed invariant can be exercised in 30 seconds:

1. **Dead-Zone Offline Queue & Crash Survival:** Switch the scanner radio link to `Offline`, scan items (`Space` or hardware `HID` burst `<35ms/char`), and reload the page — queued `UUIDv7` mutations persist in `IndexedDB` (`Dexie`) with optimistic pick progression and flush strictly FIFO on reconnect.
2. **Flaky Wi-Fi `Ack-Drop` Idempotency:** Enable `Flaky Wi-Fi (Drop Ack)` — the server commits the `PostgreSQL 18` transaction and drops the HTTP response (`504`). The client worker retries with the identical `operation_id`, hitting `UNIQUE (sandbox_id, operation_id)` (`0 rows mutated`).
3. **Concurrent Picker Serialization (`5× Race Test`):** Fires 5 parallel requests against a scarce bin. `SELECT ... FOR UPDATE` serializes access at the row level while `CHECK (qty_available >= 0)` guarantees non-negative balances, routing excess picks into `failed_operations`.
4. **Non-Blocking `DLQ Replay`:** Drain server stock (`Zero Bin A-04-2`) while the terminal holds offline scans. Upon reconnect, `409 INSUFFICIENT_STOCK` routes the conflicting scan to the `DLQ` **without Head-of-Line blocking** subsequent valid bin scans; operators replenish stock and replay in one click.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["React 19.3 + Compiler + Vite 8 (Rolldown)"]
        HID["HID Wedge Parser (useEffectEvent)"] --> UI["Handheld Scanner UI"]
        UI -->|"Write-Ahead (UUIDv7)"| IDB["IndexedDB (Dexie 4)"]
        IDB -->|"FIFO SyncEngine (Jitter + HoL Guard)"| CHAOS["Chaos Transport"]
        OPS["Ops & DLQ Replay Console (useOptimistic)"]
    end

    subgraph Edge["Single-Domain CloudFront / Non-Root Nginx"]
        PROXY["/* -> S3 OAC | /api/* -> ECS Fargate (SSE Unbuffered)"]
    end

    subgraph API["Node.js LTS + Fastify 5 + Zod 4 + Drizzle ORM"]
        SCAN["POST /api/scans + Replay"]
        SSE["SSE Hub (15s Keepalive + X-Accel-Buffering: no)"]
    end

    subgraph PG["PostgreSQL 18 (RDS db.t4g.micro)"]
        DB["orders · order_lines · inventory_items · scan_events · failed_operations"]
    end

    CHAOS --> PROXY --> SCAN
    SCAN -->|"BEGIN -> UNIQUE Check -> SELECT FOR UPDATE -> RETURNING OLD/NEW -> COMMIT"| DB
    SCAN --> SSE
    SSE -.->|"Live State + SQL Lock Trace"| OPS
    OPS --> PROXY
```

## Key Engineering Decisions (`ADR`)

- **Monotonic `UUIDv7 (RFC 9562)` over `UUIDv4`:** Client-generated `operation_id` keys and native PostgreSQL 18 `DEFAULT uuidv7()` primary keys preserve chronological creation order and eliminate random B-tree page splits under burst writes.
- **Transactional DLQ, Advisory Operation Locks & Parent-Down Lock Hierarchy:** At single-warehouse scale, PostgreSQL 18 `pg_advisory_xact_lock(hashtext(sandbox_id), hashtext(operation_id))` serializes concurrent duplicate retries (preventing `23505` races), while a strict top-down `orders -> order_lines -> inventory_items` `SELECT ... FOR UPDATE` order prevents deadlocks and Read-Committed wave-completion write skew. Crucially, `409` business conflicts commit the `failed_operations` record inside the active transaction rather than throwing (which would roll back the audit record).
- **IndexedDB WAL Crash Recovery & Cross-Tab `Web Locks API`:** Client mutations persist their `UUIDv7` `operation_id` in `Dexie` before transmission and coordinate flushes via `navigator.locks.request`, automatically healing orphaned `syncing` records back to `queued` after mid-flight tab crashes or reloads.
- **Multi-Visitor Sandbox Isolation (`sandbox_id`):** Each session receives an isolated `?sandbox=sbx_...` namespace seeded lazily under a transaction-scoped `pg_advisory_xact_lock(hashtext(sandbox_id))` in `<15ms`, preventing concurrent demo visitors from colliding without requiring an authentication wall. Opening the shared URL on a smartphone turns the phone into a live wireless scanner for the desktop console.
- **Zero-CORS Cloud Topology & Runtime Secrets (`AWS CDK v2`):** A single `CloudFront` distribution serves static assets from private `S3` (`OAC`) and proxies `/api/*` (`CachingDisabled`) to `AWS ECS Fargate` (injecting `RDS PostgreSQL 18` credentials at runtime via `AWS Secrets Manager` with zero plaintext secrets in CloudFormation) inside an isolated subnet (`natGateways: 0`, avoiding `~$32/mo` idle NAT charges), deployed keylessly via `GitHub OIDC`.

## Build & Verification Metrics

| Metric | Result |
| :--- | :--- |
| **Client Production Build (`Vite 8 Rolldown`)** | `74` modules (`Zod 4` tree-shaken via `@warehouse/shared/uuid`), `~580ms` cold build, `122 kB` gzip JS + `5.5 kB` gzip CSS |
| **Static Checks** | TypeScript `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes`, `ESLint 10` `strictTypeChecked` (`0` warnings) |
| **Automated Test Suite** | `19` `Vitest 4` unit & live `PostgreSQL 18` concurrency tests (`10×` lock race, `5×` duplicate retry, multi-bin wave completion, WAL crash recovery) + `4` parallel `Playwright E2E` scenarios (`~7s`) |

## Quick Start

### Option 1 — Full Containerized Stack (No Node/pnpm Required)

```bash
docker compose up --build
```

Open `http://localhost:8080` (non-root `Nginx` serving the production SPA and proxying `/api/*` + `SSE` to `Fastify` + `PostgreSQL 18`).

### Option 2 — Local Development & Playwright E2E

```bash
docker compose up -d postgres
corepack enable pnpm
pnpm install
pnpm run test
pnpm run test:e2e
```

### AWS Deployment (`AWS CDK v2`)

```bash
pnpm --filter @warehouse/web run build
pnpm --filter @warehouse/infra run synth
```
