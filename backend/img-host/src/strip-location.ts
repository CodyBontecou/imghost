// Removes GPS coordinates from uploads before they are stored.
//
// Every upload gets a public link, so a photo's coordinates would be public too. The coordinates
// are blanked in place: no re-encoding, the file keeps its exact size, and orientation, colour
// profile and capture date survive.
//
// Covered: Exif GPS (JPEG, HEIC/AVIF, PNG, WebP, TIFF/DNG), XMP `exif:GPS*` (uncompressed), and
// the location atoms of MP4/QuickTime videos, including the clip inside an Android motion photo.
// Not covered: place names someone typed into a caption, maker notes, and GPS telemetry tracks
// (action cameras and drones).

const TAG_GPS_IFD = 0x8825;
const EXIF_PREFIX = latin1('Exif\0\0');
const TIFF_LE = [0x49, 0x49, 0x2a, 0x00];
const TIFF_BE = [0x4d, 0x4d, 0x00, 0x2a];
const TYPE_SIZES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

function latin1(text: string): number[] {
  return Array.from(text, c => c.charCodeAt(0));
}

function matches(bytes: Uint8Array, at: number, needle: number[]): boolean {
  if (at < 0 || at + needle.length > bytes.length) return false;
  for (let i = 0; i < needle.length; i++) if (bytes[at + i] !== needle[i]) return false;
  return true;
}

function* findAll(bytes: Uint8Array, needle: number[]): Generator<number> {
  let at = bytes.indexOf(needle[0]);
  while (at !== -1) {
    if (matches(bytes, at, needle)) yield at;
    at = bytes.indexOf(needle[0], at + 1);
  }
}

function boxType(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

/** Blank the GPS directory of the TIFF structure starting at `start`. */
function stripTiff(bytes: Uint8Array, start: number): boolean {
  const little = matches(bytes, start, TIFF_LE);
  if (!little && !matches(bytes, start, TIFF_BE)) return false;
  if (start + 8 > bytes.length) return false;

  const view = new DataView(bytes.buffer, bytes.byteOffset + start, bytes.length - start);
  const size = view.byteLength;
  let changed = false;
  let ifd = view.getUint32(4, little);

  for (let page = 0; page < 32 && ifd >= 8 && ifd + 2 <= size; page++) {
    const count = view.getUint16(ifd, little);
    const end = ifd + 2 + count * 12;
    if (count === 0 || end > size) break;
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + i * 12;
      if (view.getUint16(entry, little) === TAG_GPS_IFD) {
        changed = blankGpsIfd(view, view.getUint32(entry + 8, little), little) || changed;
      }
    }
    if (end + 4 > size) break;
    ifd = view.getUint32(end, little);
  }
  return changed;
}

function blankGpsIfd(view: DataView, ifd: number, little: boolean): boolean {
  if (ifd < 8 || ifd + 2 > view.byteLength) return false;
  const count = view.getUint16(ifd, little);
  const end = ifd + 2 + count * 12;
  if (count === 0 || count > 64 || end > view.byteLength) return false;

  const zero = (from: number, length: number) => {
    const stop = Math.min(from + length, view.byteLength);
    for (let at = from; at < stop; at++) view.setUint8(at, 0);
  };

  let hadData = false;
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    const tag = view.getUint16(entry, little);
    const type = view.getUint16(entry + 2, little);
    const bytes = (TYPE_SIZES[type] ?? 0) * view.getUint32(entry + 4, little);
    if (tag !== 0) hadData = true;
    // Values over 4 bytes live elsewhere in the TIFF structure. GPS values are short.
    if (bytes > 4 && bytes <= 4096) {
      const offset = view.getUint32(entry + 8, little);
      if (offset >= 8) zero(offset, bytes);
    }
  }
  if (!hadData) return false;

  // Leave a valid directory behind, holding only GPSVersionID 2.3.0.0.
  zero(ifd, end - ifd);
  view.setUint16(ifd, 1, little);
  view.setUint16(ifd + 4, 1, little);
  view.setUint32(ifd + 6, 4, little);
  view.setUint8(ifd + 10, 2);
  view.setUint8(ifd + 11, 3);
  if (ifd + 18 <= end) view.setUint32(ifd + 14, 0, little);
  return true;
}

/** Exif blocks inside another container, wherever that container keeps them. */
function stripEmbeddedExif(bytes: Uint8Array): boolean {
  let changed = false;
  for (const at of findAll(bytes, EXIF_PREFIX)) changed = stripTiff(bytes, at + EXIF_PREFIX.length) || changed;
  // PNG, WebP and some HEIC writers leave the "Exif" prefix out. The first directory at offset 8
  // makes this eight fixed bytes, which image data doesn't produce by accident.
  for (const at of findAll(bytes, [...TIFF_LE, 8, 0, 0, 0])) changed = stripTiff(bytes, at) || changed;
  for (const at of findAll(bytes, [...TIFF_BE, 0, 0, 0, 8])) changed = stripTiff(bytes, at) || changed;
  return changed;
}

/** `exif:GPSLatitude="…"` and `<exif:GPSLatitude>…</exif:GPSLatitude>` in XMP packets. */
function stripXmp(bytes: Uint8Array): boolean {
  let changed = false;
  for (const at of findAll(bytes, latin1('exif:GPS'))) {
    if (bytes[at - 1] === 0x2f) continue; // closing tag
    let p = at + 8;
    while (p < bytes.length && /[A-Za-z]/.test(String.fromCharCode(bytes[p]))) p++;
    while (bytes[p] === 0x20) p++;
    let close: number;
    if (bytes[p] === 0x3e) {
      close = 0x3c; // <tag>value<
    } else if (bytes[p] === 0x3d) {
      p++;
      while (bytes[p] === 0x20) p++;
      close = bytes[p];
      if (close !== 0x22 && close !== 0x27) continue;
    } else {
      continue;
    }
    const stop = bytes.indexOf(close, p + 1);
    if (stop === -1 || stop - p > 256) continue;
    for (let i = p + 1; i < stop; i++) {
      if (bytes[i] !== 0x20) changed = true;
      bytes[i] = 0x20;
    }
  }
  return changed;
}

const CONTAINERS = new Set(['moov', 'trak', 'udta', 'moof', 'traf']);
const LOCATION_ATOMS = new Set(['\u00a9xyz', 'loci']);

/** Location atoms of an MP4/QuickTime file. */
function stripBoxes(bytes: Uint8Array, start: number, end: number, depth = 0): boolean {
  if (depth > 6) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let changed = false;

  for (let at = start; at + 8 <= end;) {
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1 && at + 16 <= end) {
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) break;

    const type = boxType(bytes, at + 4);
    if (LOCATION_ATOMS.has(type)) {
      blankBox(bytes, at, header, size);
      changed = true;
    } else if (CONTAINERS.has(type)) {
      changed = stripBoxes(bytes, at + header, at + size, depth + 1) || changed;
    } else if (type === 'meta') {
      // MP4 puts four version bytes before the children, QuickTime doesn't.
      const plain = boxType(bytes, at + header + 4) === 'hdlr';
      changed = stripMetadata(bytes, view, at + header + (plain ? 0 : 4), at + size) || changed;
    }
    at += size;
  }
  return changed;
}

/** Turn a box into free space of the same size. */
function blankBox(bytes: Uint8Array, at: number, header: number, size: number): void {
  bytes.set(latin1('free'), at + 4);
  bytes.fill(0, at + header, at + size);
}

/** QuickTime metadata: `keys` names the entries and `ilst` holds their values by number. */
function stripMetadata(bytes: Uint8Array, view: DataView, start: number, end: number): boolean {
  const located = new Set<number>();
  let list: [number, number] | null = null;

  for (let at = start; at + 8 <= end;) {
    const size = view.getUint32(at);
    if (size < 8 || at + size > end) break;
    const type = boxType(bytes, at + 4);
    if (type === 'keys' && size >= 16) {
      const count = view.getUint32(at + 12);
      for (let i = 1, key = at + 16; i <= count && key + 8 <= at + size; i++) {
        const length = view.getUint32(key);
        if (length < 8 || key + length > at + size) break;
        const name = String.fromCharCode(...bytes.subarray(key + 8, key + Math.min(length, 136)));
        if (/location/i.test(name)) located.add(i);
        key += length;
      }
    } else if (type === 'ilst') {
      list = [at + 8, at + size];
    }
    at += size;
  }
  if (!list) return false;

  let changed = false;
  for (let at = list[0]; at + 8 <= list[1];) {
    const size = view.getUint32(at);
    if (size < 8 || at + size > list[1]) break;
    if (located.has(view.getUint32(at + 4)) || LOCATION_ATOMS.has(boxType(bytes, at + 4))) {
      blankBox(bytes, at, 8, size);
      changed = true;
    }
    at += size;
  }
  return changed;
}

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  crcTable ??= Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n >>> 0;
  });
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** PNG checksums each chunk, so metadata chunks are edited one by one. */
function stripPng(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let changed = false;
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = view.getUint32(at);
    const end = at + 8 + length;
    if (end + 4 > bytes.length) break;
    const type = boxType(bytes, at + 4);
    const data = bytes.subarray(at + 8, end);
    if ((type === 'eXIf' && stripTiff(data, 0)) || (type === 'iTXt' && stripXmp(data))) {
      view.setUint32(end, crc32(bytes.subarray(at + 4, end)));
      changed = true;
    }
    at = end + 4;
  }
  return changed;
}

/** Blank GPS coordinates in `buffer`, in place. Returns whether anything was removed. */
export function stripLocation(buffer: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 16) return false;

  if (matches(bytes, 0, [0x89, 0x50, 0x4e, 0x47])) return stripPng(bytes);

  if (matches(bytes, 0, [0xff, 0xd8, 0xff])) {
    let changed = stripEmbeddedExif(bytes);
    changed = stripXmp(bytes) || changed;
    for (const at of findAll(bytes, latin1('ftyp'))) {
      changed = stripBoxes(bytes, at - 4, bytes.length) || changed;
    }
    return changed;
  }

  const first = boxType(bytes, 4);
  if (first === 'ftyp') {
    let changed = stripBoxes(bytes, 0, bytes.length);
    if (/^(hei|hev|mif|msf|avi)/.test(boxType(bytes, 8))) {
      changed = stripEmbeddedExif(bytes) || changed;
      changed = stripXmp(bytes) || changed;
    }
    return changed;
  }
  if (['moov', 'mdat', 'wide', 'free', 'skip'].includes(first)) return stripBoxes(bytes, 0, bytes.length);

  const isWebP = boxType(bytes, 0) === 'RIFF' && boxType(bytes, 8) === 'WEBP';
  const isTiff = matches(bytes, 0, TIFF_LE) || matches(bytes, 0, TIFF_BE);
  if (isWebP || isTiff) {
    let changed = isTiff ? stripTiff(bytes, 0) : stripEmbeddedExif(bytes);
    changed = stripXmp(bytes) || changed;
    return changed;
  }
  return false;
}
