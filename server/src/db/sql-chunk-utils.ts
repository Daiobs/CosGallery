export const SQLITE_IN_CHUNK_SIZE = 500;

export function chunkArray<T>(items: readonly T[], chunkSize = SQLITE_IN_CHUNK_SIZE): T[][] {
  if (items.length === 0) {
    return [];
  }
  const safeSize = Math.max(1, Math.trunc(chunkSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}
