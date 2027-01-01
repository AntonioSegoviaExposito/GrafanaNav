import { randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

export const INLINE_BYTES = 32 * 1024;

// Count stream bytes, including the prefix already buffered. Never parse and reserialize
// the raw response: Grafana frames may contain integers beyond JS number precision.
async function store(chunks, limit) {
  const prefix = [];
  let size = 0, file, path;
  try {
    for await (const chunk of chunks) {
      size += chunk.byteLength;
      if (size <= limit) {
        prefix.push(chunk);
        continue;
      }
      if (!file) {
        path = resolve(tmpdir(), `grafana-nav-${randomUUID()}.json`);
        file = await open(path, 'wx', 0o600);
        if (prefix.length) await file.writeFile(Buffer.concat(prefix));
      }
      await file.writeFile(chunk);
    }
    if (!file) return { text: Buffer.concat(prefix).toString('utf8') };
    await file.close();
    return { path, size };
  } catch (err) {
    if (file) {
      await file.close().catch(() => {});
      await unlink(path).catch(() => {});
    }
    throw err;
  }
}

export async function responseText(chunks, format) {
  const { text, path, size } = await store(chunks, INLINE_BYTES);
  if (!path) return text;
  if (format) return JSON.stringify({ file: path, bytes: size });
  return `Response too large to display (${size} bytes, limit ${INLINE_BYTES}). Full response saved on the MCP host. Read selectively.\nFile: ${path}`;
}

export function saveJson(value) {
  return store([Buffer.from(JSON.stringify(value))], 0);
}

export function jsonResult(value, format) {
  return responseText([Buffer.from(JSON.stringify(value))], format);
}
