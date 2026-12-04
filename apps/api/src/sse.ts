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
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 15_000);
    timer.unref();
    this.timers.add(timer);

    res.on('close', () => {
      clearInterval(timer);
      this.timers.delete(timer);
      const current = this.channels.get(sandboxId);
      if (current) {
        current.delete(res);
        if (current.size === 0) this.channels.delete(sandboxId);
      }
    });
  }

  publish(sandboxId: string, event: SseEvent): void {
    const subs = this.channels.get(sandboxId);
    if (!subs || subs.size === 0) return;
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of subs) {
      if (!res.writableEnded) {
        res.write(payload);
      }
    }
  }

  closeAll(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    for (const subs of this.channels.values()) {
      for (const res of subs) {
        if (!res.writableEnded) res.end();
      }
    }
    this.channels.clear();
  }
}
