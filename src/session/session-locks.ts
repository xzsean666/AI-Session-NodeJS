import type { IStorage } from "../storage/storage.js";

/**
 * Process-local keyed mutexes & committed-version trackers indexed by `IStorage` instance.
 * WeakMap guarantees zero memory leaks when storages are garbage-collected, while preventing
 * concurrent races across multiple `Session` handles targeting the same `(userId, sessionId)`.
 */
const storageSessionLocks = new WeakMap<IStorage, Map<string, Promise<void>>>();
const storageSessionVersions = new WeakMap<IStorage, Map<string, number>>();

export function getSessionLockKey(userId: string, sessionId: string): string {
  return `${encodeURIComponent(userId)}\0${encodeURIComponent(sessionId)}`;
}

export function getCommittedSessionVersion(
  storage: IStorage,
  userId: string,
  sessionId: string
): number | undefined {
  return storageSessionVersions.get(storage)?.get(getSessionLockKey(userId, sessionId));
}

export function setCommittedSessionVersion(
  storage: IStorage,
  userId: string,
  sessionId: string,
  version: number | undefined
): void {
  const key = getSessionLockKey(userId, sessionId);
  let map = storageSessionVersions.get(storage);
  if (version === undefined) {
    map?.delete(key);
    return;
  }
  if (!map) {
    map = new Map<string, number>();
    storageSessionVersions.set(storage, map);
  }
  map.set(key, version);
}

export function clearCommittedSessionVersion(
  storage: IStorage,
  userId: string,
  sessionId: string
): void {
  storageSessionVersions.get(storage)?.delete(getSessionLockKey(userId, sessionId));
}

export async function acquireSessionLock<T>(
  storage: IStorage,
  userId: string,
  sessionId: string,
  fn: () => Promise<T>
): Promise<T> {
  let locks = storageSessionLocks.get(storage);
  if (!locks) {
    locks = new Map<string, Promise<void>>();
    storageSessionLocks.set(storage, locks);
  }

  const key = getSessionLockKey(userId, sessionId);
  const prevLock = locks.get(key) ?? Promise.resolve();

  let releaseLock!: () => void;
  const nextLock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  locks.set(key, nextLock);

  await prevLock;
  try {
    return await fn();
  } finally {
    releaseLock();
    if (locks.get(key) === nextLock) {
      locks.delete(key);
    }
  }
}
