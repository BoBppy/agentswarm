import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ValidationError } from './types.js';
import { normalizeSlug, sha256Hex } from './utils.js';

const SHA256_RE = /^[a-f0-9]{64}$/;

export interface StoredBlob {
  sha256: string;
  sizeBytes: number;
  storagePath: string;
}

/**
 * Converts any OS-specific filename or raw local path (e.g. `C:\Users\bob\exp.py`,
 * `/Users/alice/work/solve.py`, `../../evil.py`) into an OS-neutral relative POSIX logical path
 * (`artifacts/<itemSlug>/<safeFilename>`). Never leaks drive letters or user home directories.
 */
export function toLogicalPosixPath(rawFilename: string, itemSlug: string): string {
  const safeItemSlug = normalizeSlug(itemSlug || 'item');
  // Strip any Windows drive letters or POSIX/Windows directory prefixes; keep only the leaf filename.
  const normalizedSlashes = rawFilename.replace(/\\/g, '/').trim();
  const segments = normalizedSlashes
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');
  let base = segments[segments.length - 1] ?? 'artifact.bin';
  // Strip leading Windows drive prefix if somehow attached without slash (e.g. "C:foo.txt")
  base = base.replace(/^[a-zA-Z]:/, '');
  // Replace control/path-unsafe characters while keeping Unicode letters, digits, dots, dashes, underscores
  base = base.replace(/[^a-zA-Z0-9._\-\u3400-\u9FFF]+/g, '_').replace(/^\.+/, '');
  if (!base || base === '.' || base === '..') {
    base = 'artifact.bin';
  }
  return `artifacts/${safeItemSlug}/${base}`;
}

export function sanitizeLogicalFilename(rawFilename: string): string {
  const posix = toLogicalPosixPath(rawFilename, 'item');
  return posix.slice('artifacts/item/'.length);
}

/**
 * Content-addressed artifact blob store persisted under `<dataDir>/blobs/<sha256>`.
 */
export class BlobStore {
  readonly blobsDir: string;

  constructor(dataDir: string) {
    this.blobsDir = join(dataDir, 'blobs');
    mkdirSync(this.blobsDir, { recursive: true });
  }

  getPath(sha256: string): string {
    const clean = sha256.trim().toLowerCase();
    if (!SHA256_RE.test(clean)) {
      throw new ValidationError(`Invalid sha256 digest: ${sha256}`);
    }
    return join(this.blobsDir, clean);
  }

  put(content: Buffer | Uint8Array | string): StoredBlob {
    const buf =
      typeof content === 'string'
        ? Buffer.from(content, 'utf8')
        : Buffer.isBuffer(content)
          ? content
          : Buffer.from(content);

    const sha256 = sha256Hex(buf);
    const targetPath = this.getPath(sha256);

    if (!existsSync(targetPath)) {
      mkdirSync(this.blobsDir, { recursive: true });
      const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
      try {
        writeFileSync(tmpPath, buf);
        renameSync(tmpPath, targetPath);
      } catch (err) {
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
        } catch {
          // ignore cleanup errors
        }
        // If another writer raced and created the immutable sha256 file, that's fine
        if (!existsSync(targetPath)) {
          throw err;
        }
      }
    }

    return {
      sha256,
      sizeBytes: buf.byteLength,
      storagePath: targetPath,
    };
  }

  has(sha256: string): boolean {
    try {
      return existsSync(this.getPath(sha256));
    } catch {
      return false;
    }
  }

  get(sha256: string): Buffer | null {
    const targetPath = this.getPath(sha256);
    if (!existsSync(targetPath)) return null;
    return readFileSync(targetPath);
  }

  getText(sha256: string): string | null {
    const buf = this.get(sha256);
    return buf ? buf.toString('utf8') : null;
  }

  stat(sha256: string): { sizeBytes: number } | null {
    const targetPath = this.getPath(sha256);
    if (!existsSync(targetPath)) return null;
    return { sizeBytes: statSync(targetPath).size };
  }
}
