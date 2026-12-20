import { HttpError } from './app-error';

export type VideoMime = 'video/mp4' | 'video/webm' | 'video/quicktime';

// Validate the container signature. Codecs are selected by the recording software and the browser.
export function checkVideoHeader(bytes: Uint8Array, mime: VideoMime) {
  const block = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const supported = mime === 'video/webm' ? webmHeader(block) : mp4Header(block);
  if (!supported) throw new HttpError(415, 'Содержимое файла не соответствует формату MP4, MOV или WebM.');
}

function mp4Header(block: Buffer) {
  if (block.length < 16 || block.toString('latin1', 4, 8) !== 'ftyp') return false;
  const length = block.readUInt32BE(0);
  if (length < 16 || length > Math.min(4096, block.length) || length % 4 !== 0) return false;
  for (let offset = 8; offset < length; offset += 4) {
    if (offset === 12) continue; // minor version, not a compatible brand
    if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash|MSNV|qt  |iso1|avc3|M4VH)$/.test(block.toString('latin1', offset, offset + 4))) return true;
  }
  return false;
}

// EBML is shared by Matroska and WebM. Read DocType from the header itself.
function ebmlInteger(block: Buffer, offset: number, end: number, id: boolean) {
  const first = block[offset];
  if (!first || offset >= end) return;
  const width = Math.clz32(first) - 23;
  if (width > (id ? 4 : 8) || offset + width > end) return;
  let value = id ? first : first & (255 >> width);
  for (let i = 1; i < width; i++) value = value * 256 + block[offset+i];
  if (!Number.isSafeInteger(value)) return;
  return {value, next:offset + width};
}
function webmHeader(block: Buffer) {
  if (block.length < 5 || block.readUInt32BE(0) !== 0x1a45dfa3) return false;
  const size = ebmlInteger(block, 4, block.length, false);
  if (!size || size.value > 4096) return false;
  const end = size.next + size.value;
  if (end > block.length) return false;
  for (let cursor = size.next; cursor < end;) {
    const id = ebmlInteger(block, cursor, end, true);
    if (!id) return false;
    const field = ebmlInteger(block, id.next, end, false);
    if (!field || field.next + field.value > end) return false;
    cursor = field.next + field.value;
    if (id.value === 0x4282) return field.value === 4 && block.toString('latin1', field.next, cursor) === 'webm';
  }
  return false;
}

export type ByteRange = {start:number; end:number};
// A browser player requests one inclusive byte range at a time.
export function videoRange(header: string, size: number): ByteRange | null {
  const match = header.length <= 160 && /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return suffix > 0 ? {start:Math.max(0, size-suffix), end:size-1} : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size-1) : size-1;
  return start <= end && start < size ? {start, end} : null;
}
