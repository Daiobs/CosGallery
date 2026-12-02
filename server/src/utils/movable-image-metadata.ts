import fs from 'node:fs/promises';
import sharp, { type Metadata } from 'sharp';

export const MAX_MOVABLE_IMAGE_BYTES = 64 * 1024 * 1024; // 64 MiB

export class MovableImageSizeLimitError extends Error {
  readonly code = 'IMAGE_FILE_TOO_LARGE';

  constructor(
    readonly fileSize: number,
    readonly maxBytes: number
  ) {
    super(`Image file size (${fileSize} bytes) exceeds metadata read limit (${maxBytes} bytes)`);
    this.name = 'MovableImageSizeLimitError';
  }
}

export interface ReadMovableImageMetadataOptions {
  maxBytes?: number;
}

async function readBoundedFileBuffer(filename: string, maxBytes: number): Promise<Buffer> {
  const handle = await fs.open(filename, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size > maxBytes) {
      throw new MovableImageSizeLimitError(stat.size, maxBytes);
    }
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buffer, offset, stat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === stat.size ? buffer : buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/**
 * The Windows libvips file cache can keep WebP inputs locked after metadata().
 * Admission validates files that must subsequently move: use a bounded Buffer
 * on Windows without changing global Sharp caches, pixel limits, or the single
 * validation. Callers retain their existing bounded / sequential execution.
 */
export async function readMovableImageMetadata(
  filename: string,
  options: ReadMovableImageMetadataOptions = {}
): Promise<Metadata> {
  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes >= 0
      ? Math.floor(options.maxBytes)
      : MAX_MOVABLE_IMAGE_BYTES;

  if (process.platform === 'win32') {
    const input = await readBoundedFileBuffer(filename, maxBytes);
    return sharp(input, { failOn: 'error' }).metadata();
  }

  const stat = await fs.stat(filename);
  if (stat.size > maxBytes) {
    throw new MovableImageSizeLimitError(stat.size, maxBytes);
  }
  return sharp(filename, { failOn: 'error' }).metadata();
}
