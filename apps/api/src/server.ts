import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import {
  ApiConflictErrorSchema,
  SandboxStateSchema,
  ScanRequestSchema,
  ScanSuccessResponseSchema,
  uuidv7,
} from '@warehouse/shared';
import { sql } from 'drizzle-orm';
import Fastify from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { type AppDb, createDb, runMigrations } from './db.js';
import {
  adjustInventory,
  processScan,
  replayFailedOperation,
  simulateRivalPick,
} from './scans.js';
import { getSandboxState, pruneExpiredSandboxes, resetSandbox } from './seed.js';
import { SseHub } from './sse.js';

const SANDBOX_PATTERN = /^[a-zA-Z0-9_-]{3,48}$/;

function resolveSandboxId(raw: unknown): string {
  return typeof raw === 'string' && SANDBOX_PATTERN.test(raw) ? raw : 'sbx_default';
}

export async function buildServer(
  db: AppDb,
  options: { logger?: boolean } = {},
) {
  const app = Fastify({
    logger: options.logger ?? false,
    genReqId: () => uuidv7(),
    forceCloseConnections: 'idle',
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Sandbox-Id', 'X-Simulate-Ack-Drop'],
  });

  const sseHub = new SseHub();
  app.addHook('onClose', (_instance, done) => {
    sseHub.closeAll();
    done();
  });

  const broadcastState = async (sandboxId: string) => {
    const state = await getSandboxState(db, sandboxId);
    sseHub.publish(sandboxId, { type: 'state.updated', state });
    return state;
  };

  app.route({
    method: 'GET',
    url: '/api/health',
    schema: {
      response: {
        200: z.object({ status: z.literal('ok') }),
        503: z.object({ status: z.literal('degraded') }),
      },
    },
    handler: async (_req, reply) => {
      try {
        await db.execute(sql`SELECT 1`);
        return { status: 'ok' as const };
      } catch {
        return reply.status(503).send({ status: 'degraded' as const });
      }
    },
  });

  app.route({
    method: 'GET',
    url: '/api/state',
    schema: {
      response: { 200: SandboxStateSchema },
    },
    handler: async (req) => {
      const sandboxId = resolveSandboxId(req.headers['x-sandbox-id']);
      return getSandboxState(db, sandboxId);
    },
  });

  app.route({
    method: 'GET',
    url: '/api/stream',
    schema: {
      querystring: z.object({ sandboxId: z.string().optional() }),
    },
    handler: async (req, reply) => {
      const sandboxId = resolveSandboxId(
        req.query.sandboxId ?? req.headers['x-sandbox-id'],
      );
      await getSandboxState(db, sandboxId);
      reply.hijack();
      sseHub.subscribe(sandboxId, reply.raw, req.headers.origin ?? '*');
    },
  });

  app.route({
    method: 'POST',
    url: '/api/scans',
    schema: {
      body: ScanRequestSchema,
      response: {
        200: ScanSuccessResponseSchema,
        409: ApiConflictErrorSchema,
        504: z.object({
          ok: z.literal(false),
          message: z.string(),
          retryable: z.literal(true),
        }),
      },
    },
    handler: async (req, reply) => {
      const sandboxId = resolveSandboxId(req.headers['x-sandbox-id']);
      const result = await processScan(db, sandboxId, req.body);

      sseHub.publish(sandboxId, { type: 'sql.trace', trace: result.trace });
      await broadcastState(sandboxId);

      if (
        result.status === 200 &&
        !result.body.idempotentReplay &&
        req.headers['x-simulate-ack-drop'] === '1'
      ) {
        return reply.status(504).send({
          ok: false,
          message: 'Simulated Wi-Fi Ack drop after PostgreSQL COMMIT',
          retryable: true,
        });
      }

      if (result.status === 409) {
        return reply.status(409).send(result.body);
      }
      return reply.status(200).send(result.body);
    },
  });

  app.route({
    method: 'POST',
    url: '/api/failed-operations/:id/replay',
    schema: {
      params: z.object({ id: z.uuid() }),
      response: {
        200: ScanSuccessResponseSchema,
        404: z.object({ message: z.string() }),
        409: ApiConflictErrorSchema,
      },
    },
    handler: async (req, reply) => {
      const sandboxId = resolveSandboxId(req.headers['x-sandbox-id']);
      const result = await replayFailedOperation(db, sandboxId, req.params.id);
      if (!result) {
        return reply.status(404).send({ message: 'Open DLQ operation not found' });
      }

      sseHub.publish(sandboxId, { type: 'sql.trace', trace: result.trace });
      await broadcastState(sandboxId);

      if (result.status === 409) {
        return reply.status(409).send(result.body);
      }
      return reply.status(200).send(result.body);
    },
  });

  app.route({
    method: 'PATCH',
    url: '/api/inventory/:id/adjust',
    schema: {
      params: z.object({ id: z.uuid() }),
      body: z.object({ delta: z.number().int().min(-50).max(50) }),
      response: {
        200: SandboxStateSchema,
        404: z.object({ message: z.string() }),
      },
    },
    handler: async (req, reply) => {
      const sandboxId = resolveSandboxId(req.headers['x-sandbox-id']);
      const updated = await adjustInventory(
        db,
        sandboxId,
        req.params.id,
        req.body.delta,
      );
      if (!updated) {
        return reply.status(404).send({ message: 'Inventory item not found' });
      }
      return broadcastState(sandboxId);
    },
  });

  app.route({
    method: 'POST',
    url: '/api/chaos/rival-pick',
    schema: {
      body: z.object({ binCode: z.string().min(1) }),
      response: {
        200: SandboxStateSchema,
        404: z.object({ message: z.string() }),
      },
    },
    handler: async (req, reply) => {
      const sandboxId = resolveSandboxId(req.headers['x-sandbox-id']);
      const updated = await simulateRivalPick(db, sandboxId, req.body.binCode);
      if (!updated) {
        return reply.status(404).send({ message: 'Bin not found' });
      }
      return broadcastState(sandboxId);
    },
  });

  app.route({
    method: 'POST',
    url: '/api/sandbox/reset',
    schema: {
      response: { 200: SandboxStateSchema },
    },
    handler: async (req) => {
      const sandboxId = resolveSandboxId(req.headers['x-sandbox-id']);
      const state = await resetSandbox(db, sandboxId);
      sseHub.publish(sandboxId, { type: 'state.updated', state });
      return state;
    },
  });

  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { db, pool } = createDb();
  await runMigrations(db);
  const app = await buildServer(db, {
    logger:
      process.env['NODE_ENV'] === 'production' ||
      Boolean(process.env['LOG_REQUESTS']),
  });
  const port = Number(process.env['PORT'] ?? 3001);

  const cleanupTimer = setInterval(() => {
    void pruneExpiredSandboxes(db);
  }, 3_600_000);
  cleanupTimer.unref();

  const shutdown = async () => {
    clearInterval(cleanupTimer);
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await app.listen({ port, host: '0.0.0.0' });
  console.log(`API listening on http://localhost:${port}`);
}
