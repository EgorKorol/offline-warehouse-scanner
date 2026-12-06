# Engineering Guidelines (`AGENTS.md`)

## Stack & Runtime Invariants

- **Web (`apps/web`):** React 19.3 + `babel-plugin-react-compiler`, Vite 8 (`Rolldown`), TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), TanStack Query v5, Dexie 4 (`IndexedDB`), Tailwind CSS v4 (`@tailwindcss/vite`).
- **API (`apps/api`):** Node.js LTS, Fastify 5, `fastify-type-provider-zod` v7 (`Zod 4` via `zod/v4`), Drizzle ORM (`node-postgres`), Server-Sent Events (`SSE`).
- **Database:** PostgreSQL 18 (`DEFAULT uuidv7()`, `SELECT ... FOR UPDATE`, `RETURNING OLD.*, NEW.*`, `CHECK (qty_available >= 0)`; Docker volume mounts at `/var/lib/postgresql`, not `/var/lib/postgresql/data`).
- **Cloud & E2E (`infra`, `e2e`):** AWS CDK v2 (`CloudFront` single-domain `/*` -> `S3 OAC` and `/api/*` -> `App Runner` + `RDS PostgreSQL 18`), Playwright E2E, Vitest 4, ESLint 10.

## Minimalism & Code Hygiene

- **Comments:** Never write narration comments (`// Step 1`, `// Helper`, JSDoc type duplicates, section banners). Only include brief `why` comments for non-obvious distributed/SQL invariants (cap at ~6–8 across the entire repo).
- **Flat Architecture:** No `Controller -> Service -> Repository -> Mapper` layers, no `barrel` `index.ts` re-exports (except `packages/shared/src/index.ts`), no UI kit file dumps.
- **File & Bundle Budgets:**
  - `packages/shared/src`: `index.ts` + `uuid.ts` (isolated subpath `@warehouse/shared/uuid` so Zod runtime stays tree-shaken out of client bundle)
  - `apps/api/src`: <= 6 flat files (`db.ts`, `schema.ts`, `seed.ts`, `sse.ts`, `scans.ts`, `server.ts`)
  - `apps/web/src`: <= 10 flat files (`main.tsx`, `App.tsx`, `CleanLabView.tsx`, `db.ts`, `sync.ts`, `chaos.ts`, `useHidScanner.ts`, `ScannerPane.tsx`, `OpsPane.tsx`, `InspectorDock.tsx`).
- **Idiomatic React 19.3:** No `forwardRef`, manual `useMemo`, or `useCallback` (handled by React Compiler). Use `useEffectEvent` for global `keydown` and `EventSource` listeners, `useOptimistic` for operator actions, and native `<ViewTransition>` for layout/row transitions.
- **Transactional DLQ Rule:** Never throw inside `POST /api/scans` transaction on business conflicts (`INSUFFICIENT_STOCK`), or `ROLLBACK` will discard the `failed_operations` record. Insert into `failed_operations`, `COMMIT`, emit `SSE`, and return `409` (`retryable: false`).

## Verification Gates

Run before every commit (with `~/.local/bin` on `PATH` for `pnpm`):

```bash
pnpm run typecheck
pnpm run lint
pnpm run test
```
