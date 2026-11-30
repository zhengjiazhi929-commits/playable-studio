// A long-running media job holds its slot between HTTP polls. Text calls hold
// one slot for the duration of the response. A Harness owns one shared pool.
export class ProviderCapacity {
  constructor(onAvailable = () => {}) {
    this.groups = new Map();
    this.onAvailable = onAvailable;
    this.closed = false;
  }

  group(id) {
    if (!this.groups.has(id)) this.groups.set(id, { limit: null, active: new Set(), waiting: [] });
    return this.groups.get(id);
  }

  forRoute(route) {
    const group = this.group(route.providerId);
    group.limit ??= route.concurrency ?? 2;
    return group;
  }

  setLimit(providerId, limit) {
    const group = this.group(providerId);
    group.limit = limit;
    this.drain(group);
    this.onAvailable();
  }

  restore(providerId, key) {
    this.group(providerId).active.add(key);
  }

  tryAcquire(route, key) {
    if (this.closed) return false;
    const group = this.forRoute(route);
    if (group.active.has(key)) return true;
    if (group.active.size >= group.limit || group.waiting.length) return false;
    group.active.add(key);
    return true;
  }

  release(providerId, key) {
    const group = this.groups.get(providerId);
    if (!group?.active.delete(key)) return;
    this.drain(group);
    if (!this.closed) this.onAvailable();
  }

  run(route, fn, signal) {
    if (this.closed) return Promise.reject(new Error('工作台正在关闭。'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const group = this.forRoute(route);
    return new Promise((resolve, reject) => {
      const key = Symbol('request');
      const stopWaiting = () => {
        const index = group.waiting.indexOf(ticket);
        if (index >= 0) group.waiting.splice(index, 1);
        reject(signal.reason);
      };
      const cleanup = () => signal?.removeEventListener('abort', stopWaiting);
      const ticket = {
        close() {
          cleanup();
          reject(new Error('工作台正在关闭。'));
        },
        start: () => {
          cleanup();
          group.active.add(key);
          Promise.resolve()
            .then(() => {
              signal?.throwIfAborted();
              return fn();
            })
            .finally(() => this.release(route.providerId, key))
            .then(resolve, reject);
        },
      };
      signal?.addEventListener('abort', stopWaiting, { once: true });
      group.waiting.push(ticket);
      this.drain(group);
    });
  }

  drain(group) {
    while (!this.closed && group.waiting.length && group.active.size < group.limit) {
      group.waiting.shift().start();
    }
  }

  close() {
    this.closed = true;
    for (const group of this.groups.values()) {
      for (const ticket of group.waiting.splice(0)) ticket.close();
    }
  }
}
