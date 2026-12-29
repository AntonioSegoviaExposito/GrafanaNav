import { crc32 } from 'node:zlib';
import { grafana } from './grafana.js';
import { panelTarget } from './links.js';
import { TZ } from './time.js';

const MAX_BYTES = 5 * 1024 * 1024;
const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

// Validate the chunk boundaries and checksums without decoding pixels or writing files.
function validPng(buf) {
  if (!buf.subarray(0, 8).equals(SIGNATURE)) return false;
  let pixels = false;
  for (let pos = 8; pos + 12 <= buf.length;) {
    const size = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const end = pos + 8 + size;
    if (end + 4 > buf.length || crc32(buf.subarray(pos + 4, end)) !== buf.readUInt32BE(end)) return false;
    if (pos === 8 && (type !== 'IHDR' || size !== 13 || !buf.readUInt32BE(16) || !buf.readUInt32BE(20))) return false;
    if (type === 'IDAT' && size) pixels = true;
    if (type === 'IEND') return pixels && !size && end + 4 === buf.length;
    pos = end + 4;
  }
  return false;
}

async function readPng(response) {
  const tooLarge = 'Screenshot exceeds 5 MiB.';
  if (Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error(tooLarge);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error(tooLarge);
    chunks.push(chunk);
  }
  const png = Buffer.concat(chunks, size);
  if (!validPng(png)) throw new Error('Grafana returned an invalid or incomplete PNG.');
  return { type: 'image', mimeType: 'image/png', data: png.toString('base64') };
}

export function screenshot(ctx, panel, range) {
  if (ctx.link.explore) throw new Error('Screenshots require a dashboard panel. Explore has no native panel renderer.');
  if (ctx.settings.rendererAvailable === false) throw new Error('Image rendering is disabled in Grafana.');
  const { path, params } = panelTarget(ctx, panel, range, true);
  params.set('width', '1200');
  params.set('height', '600');
  params.set('theme', 'light');
  // The remote renderer's browser can be in UTC even when the MCP runs elsewhere.
  const zone = ctx.timezone === 'browser' ? TZ : ctx.timezone;
  params.set('timezone', zone);
  params.set('tz', zone);
  return grafana(path, params, ctx.deadline, { readImage: readPng });
}
