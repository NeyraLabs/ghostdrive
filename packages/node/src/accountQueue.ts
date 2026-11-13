/**
 * One transaction at a time per sending account: the keeper (main-wallet refunds, deals the main wallet pays) and the
 * deal-wallet pool (top-ups from the main wallet) send from the same account, and two sends racing for one nonce make
 * one of them fail or replace the other.
 */
const queues = new Map<string, Promise<unknown>>();

export function serialized<T>(account: string, fn: () => Promise<T>): Promise<T> {
  const key = account.toLowerCase();
  const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  const settled = run.catch(() => undefined);
  queues.set(key, settled);
  void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
  return run;
}
