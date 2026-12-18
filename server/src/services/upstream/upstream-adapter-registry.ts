import type { UpstreamSourceAdapter } from './upstream-adapter.js';

const adapterRegistry = new Map<string, UpstreamSourceAdapter>();

export function registerUpstreamAdapter(adapter: UpstreamSourceAdapter): void {
  const key = adapter.source.trim().toLowerCase();
  if (!key) {
    throw new Error('Upstream adapter source identifier must be non-empty.');
  }
  adapterRegistry.set(key, adapter);
}

export function unregisterUpstreamAdapter(source: string): boolean {
  return adapterRegistry.delete(source.trim().toLowerCase());
}

export function getUpstreamAdapter(source: string): UpstreamSourceAdapter | undefined {
  return adapterRegistry.get(source.trim().toLowerCase());
}

export function listRegisteredUpstreamAdapters(): UpstreamSourceAdapter[] {
  return [...adapterRegistry.values()];
}
