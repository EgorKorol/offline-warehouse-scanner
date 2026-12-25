import type { ServerResponse } from 'node:http';
import type { SseEvent } from '@warehouse/shared';

export class SseHub {
  private readonly channels = new Map<string, Set<ServerResponse>>();
  private readonly timers = new Set<ReturnType<typeof setInterval>>();

  // X-Accel-Buffering: no + 15s keepalive prevent CloudFront and App Runner proxies from buffering or dropping idle streams.
  subscribe(sandboxId: string, res: ServerResponse, origin = '*'): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': origin,
    });
    res.write(': connected\n\n');

    let subs = this.channels.get(sandboxId);
    if (!subs) {
      subs = new Set();
      this.channels.set(sandboxId, subs);
    }
    subs.add(res);

    const timer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keepalive\n\n');
      }
    }, 15_000);
    timer.unref();
    this.timers.add(timer);

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      this.timers.delete(timer);
      const current = this.channels.get(sandboxId);
      if (current) {
        current.delete(res);
        if (current.size === 0) this.channels.delete(sandboxId);
      }
    };

    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  publish(sandboxId: string, event: SseEvent): void {
    const subs = this.channels.get(sandboxId);
    if (!subs || subs.size === 0) return;
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of subs) {
      if (res.writableEnded || res.destroyed) {
        subs.delete(res);
        continue;
      }
      res.write(payload);
    }
    if (subs.size === 0) this.channels.delete(sandboxId);
  }

  closeAll(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    for (const subs of this.channels.values()) {
      for (const res of subs) {
        if (!res.writableEnded && !res.destroyed) res.end();
      }
    }
    this.channels.clear();
  }
}
