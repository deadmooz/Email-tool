import { BINDINGS, type Binding } from "./topology";

export interface Bus {
  /** Resolves only once the broker has confirmed; rejects if the message is unroutable. */
  publish(exchange: string, routingKey: string, body: string): Promise<void>;
  /** Resolving the handler acks the message; rejecting requeues it. */
  consume(queue: string, handler: (body: string) => Promise<void>): Promise<void>;
}

export class MemoryBus implements Bus {
  readonly queues = new Map<string, string[]>();
  readonly published: { exchange: string; routingKey: string; body: string }[] = [];
  private consumers = new Map<string, (body: string) => Promise<void>>();

  constructor(private readonly bindings: Binding[] = BINDINGS) {}

  async publish(exchange: string, routingKey: string, body: string): Promise<void> {
    const targets = this.bindings.filter((b) => b.exchange === exchange && b.routingKey === routingKey);
    if (targets.length === 0) throw new Error("unroutable message");
    this.published.push({ exchange, routingKey, body });
    for (const target of targets) this.queue(target.queue).push(body);
  }

  async consume(queue: string, handler: (body: string) => Promise<void>): Promise<void> {
    this.consumers.set(queue, handler);
  }

  /** Test helper: a stopped consumer leaves messages in its queue. */
  cancel(queue: string): void {
    this.consumers.delete(queue);
  }

  queue(name: string): string[] {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = [];
      this.queues.set(name, queue);
    }
    return queue;
  }

  /** Delivers queued messages until no consumed queue has work. Returns the number handled. */
  async deliver(): Promise<number> {
    let handled = 0;
    let progress = true;
    while (progress) {
      progress = false;
      for (const [name, handler] of this.consumers) {
        const body = this.queue(name).shift();
        if (body === undefined) continue;
        await handler(body);
        handled += 1;
        progress = true;
        if (handled > 10_000) throw new Error("message loop");
      }
    }
    return handled;
  }
}
