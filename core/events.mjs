import { randomUUID } from 'node:crypto';

export const now = () => new Date().toISOString();
export const newId = () => randomUUID();

export function log(p, kind, message, taskKey, more = {}) {
  p.events.push({ id: newId(), time: now(), kind, message, taskKey, ...more });
}
