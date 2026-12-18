import type { UpstreamSourceAdapter } from './upstream-adapter.js';

const adapterRegistry = new Map<string, UpstreamSourceAdapter>();
const registryChangeListeners = new Set<() => void>();

function notifyRegistryChanged(): void {
  for (const listener of registryChangeListeners) {
    listener();
  }
}

export function onUpstreamAdapterRegistryChanged(listener: () => void): () => void {
  registryChangeListeners.add(listener);
  return () => {
    registryChangeListeners.delete(listener);
  };
}

export function registerUpstreamAdapter(adapter: UpstreamSourceAdapter): void {
  const key = adapter.source.trim().toLowerCase();
  if (!key) {
    throw new Error('Upstream adapter source identifier must be non-empty.');
  }
  adapterRegistry.set(key, adapter);
  notifyRegistryChanged();
}

export function unregisterUpstreamAdapter(source: string): boolean {
  const removed = adapterRegistry.delete(source.trim().toLowerCase());
  if (removed) {
    notifyRegistryChanged();
  }
  return removed;
}

export function getUpstreamAdapter(source: string): UpstreamSourceAdapter | undefined {
  return adapterRegistry.get(source.trim().toLowerCase());
}

export function listRegisteredUpstreamAdapters(): UpstreamSourceAdapter[] {
  return [...adapterRegistry.values()];
}
