# Offline-First Warehouse Scanner & Ops Console

Reference implementation of a warehouse wave-picking handheld terminal (`HID` barcode wedge + `IndexedDB` mutation queue) paired with a real-time operator `DLQ Replay` console and live `PostgreSQL 18` lock telemetry.

## Architecture & Stack

- **Web (`apps/web`):** React 19.3 + React Compiler, Vite 8 (`Rolldown`), TanStack Query v5, Dexie 4 (`IndexedDB`), Tailwind CSS v4
- **API (`apps/api`):** Node.js LTS, Fastify 5, Drizzle ORM, Server-Sent Events (`SSE`)
- **Shared (`packages/shared`):** Zod 4 contracts, RFC 9562 `UUIDv7` operation keys
- **Database:** PostgreSQL 18 (`DEFAULT uuidv7()`, `SELECT ... FOR UPDATE`, `RETURNING OLD/NEW`, transactional DLQ)
- **Verification & Cloud (`e2e`, `infra`):** Vitest 4, Playwright E2E, AWS CDK v2 (`CloudFront + S3 + App Runner + RDS`)

## Local Development

```bash
docker compose up -d
corepack pnpm install
corepack pnpm test
```
