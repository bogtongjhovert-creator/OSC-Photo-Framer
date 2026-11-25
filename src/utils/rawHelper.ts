/**
 * Camera RAW File Utility
 * Extracts high-resolution embedded preview JPEGs from all major camera RAW formats:
 * - Canon: .cr2, .cr3, .crw
 * - Nikon: .nef, .nrw
 * - Sony: .arw, .srf, .sr2
 * - Fujifilm: .raf
 * - Adobe / Apple / Leica: .dng, .rwl
 * - Panasonic Lumix: .rw2
 * - Olympus / OM System: .orf
 * - Pentax / Ricoh: .pef, .ptx
 * - Samsung: .srw
 * - Generic: .raw, .3fr, .fff
 */

export const RAW_EXTENSIONS = [
  '.cr2',
  '.cr3',
  '.crw',
  '.nef',
  '.nrw',
  '.arw',
  '.srf',
  '.sr2',
  '.raf',
  '.rw2',
  '.orf',
  '.pef',
  '.ptx',
  '.dng',
  '.rwl',
  '.3fr',
  '.fff',
  '.raw',
  '.srw',
];

export const RAW_MIME_TYPES = [
  'image/x-canon-cr2',
  'image/x-canon-cr3',
  'image/x-canon-crw',
  'image/x-nikon-nef',
  'image/x-nikon-nrw',
  'image/x-sony-arw',
  'image/x-sony-srf',
  'image/x-sony-sr2',
  'image/x-fuji-raf',
  'image/x-panasonic-rw2',
  'image/x-olympus-orf',
  'image/x-pentax-pef',
  'image/x-adobe-dng',
  'image/dng',
  'image/x-raw',
  'image/raw',
];

/**
 * Checks if a file is a digital camera RAW file based on extension or MIME type.
 */
export function isRawFile(file: File | { name: string; type?: string }): boolean {
  if (!file) return false;
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();

  const hasRawExt = RAW_EXTENSIONS.some((ext) => name.endsWith(ext));
  if (hasRawExt) return true;

  if (type && RAW_MIME_TYPES.includes(type)) return true;

  return false;
}

/**
 * Returns a human-friendly camera brand label for the RAW file.
 */
export function getRawFormatLabel(fileName: string): string {
  const name = (fileName || '').toLowerCase();
  if (name.endsWith('.cr2') || name.endsWith('.cr3') || name.endsWith('.crw')) {
    return 'Canon RAW';
  }
  if (name.endsWith('.nef') || name.endsWith('.nrw')) {
    return 'Nikon RAW';
  }
  if (name.endsWith('.arw') || name.endsWith('.srf') || name.endsWith('.sr2')) {
    return 'Sony RAW';
  }
  if (name.endsWith('.raf')) {
    return 'Fujifilm RAW';
  }
  if (name.endsWith('.dng')) {
    return 'Adobe / ProRAW DNG';
  }
  if (name.endsWith('.rw2')) {
    return 'Panasonic Lumix RAW';
  }
  if (name.endsWith('.orf')) {
    return 'Olympus RAW';
  }
  if (name.endsWith('.pef') || name.endsWith('.ptx')) {
    return 'Pentax RAW';
  }
  if (name.endsWith('.srw')) {
    return 'Samsung RAW';
  }
  return 'Camera RAW';
}

interface JpegSlice {
  offset: number;
  length: number;
  width?: number;
  height?: number;
}

/**
 * Inspects a candidate JPEG slice to ensure it is a browser-decodable
 * Baseline (SOF0 0xC0), Extended Sequential (SOF1 0xC1), or Progressive (SOF2 0xC2) JPEG,
 * and NOT a Lossless JPEG (SOF3 0xC3) sensor strip commonly embedded in CR2/DNG/NEF!
 */
function inspectJpegSlice(buffer: Uint8Array, start: number, maxEnd: number): { valid: boolean; width: number; height: number } {
  let pos = start + 2;
  let width = 0;
  let height = 0;
  let hasDecodableSof = false;
  let hasSos = false;

  while (pos < maxEnd - 1) {
    if (buffer[pos] !== 0xff) {
      return { valid: false, width: 0, height: 0 };
    }
    // Skip padding 0xFF bytes
    while (pos < maxEnd - 1 && buffer[pos + 1] === 0xff) {
      pos++;
    }
    if (pos >= maxEnd - 1) break;

    const marker = buffer[pos + 1];
    if (marker === 0x00) {
      return { valid: false, width: 0, height: 0 };
    }
    // SOI or RST markers
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      pos += 2;
      continue;
    }
    if (marker === 0xd9) {
      break;
    }
    // Reject Lossless / Arithmetic / Differential SOF markers browsers cannot decode
    if (
      marker === 0xc3 ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      return { valid: false, width: 0, height: 0 };
    }
    // Standard Baseline / Extended / Progressive SOF0..SOF2
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (pos + 9 <= maxEnd) {
        height = (buffer[pos + 5] << 8) | buffer[pos + 6];
        width = (buffer[pos + 7] << 8) | buffer[pos + 8];
        if (width > 0 && height > 0) {
          hasDecodableSof = true;
        }
      }
    }
    if (marker === 0xda) {
      hasSos = true;
      break;
    }

    if (pos + 3 >= maxEnd) break;
    const segLen = (buffer[pos + 2] << 8) | buffer[pos + 3];
    if (segLen < 2 || pos + 2 + segLen > maxEnd) {
      return { valid: false, width: 0, height: 0 };
    }
    pos += 2 + segLen;
  }

  return { valid: hasDecodableSof && hasSos, width, height };
}

/**
 * Parses TIFF IFDs (used by Canon CR2, Nikon NEF, Sony ARW, DNG, Pentax PEF, Olympus ORF, Panasonic RW2).
 * Inspects IFD0, SubIFDs, and ExifIFD for embedded JPEG preview tags (0x0201 & 0x0202, or 0x0111 & 0x0117).
 */
function extractTiffPreviews(buffer: Uint8Array): JpegSlice[] {
  if (buffer.length < 16) return [];

  const isLE = buffer[0] === 0x49 && buffer[1] === 0x49; // 'II'
  const isBE = buffer[0] === 0x4d && buffer[1] === 0x4d; // 'MM'
  if (!isLE && !isBE) return [];

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  const readU16 = (o: number) => {
    if (o < 0 || o + 2 > buffer.length) return 0;
    return view.getUint16(o, isLE);
  };
  const readU32 = (o: number) => {
    if (o < 0 || o + 4 > buffer.length) return 0;
    return view.getUint32(o, isLE);
  };

  const ifd0Offset = readU32(4);
  if (!ifd0Offset || ifd0Offset >= buffer.length - 2) return [];

  const candidates: JpegSlice[] = [];
  const visited = new Set<number>();
  const ifdQueue: number[] = [ifd0Offset];

  while (ifdQueue.length > 0 && visited.size < 64) {
    const curOffset = ifdQueue.shift()!;
    if (!curOffset || curOffset >= buffer.length - 2 || visited.has(curOffset)) continue;
    visited.add(curOffset);

    const numEntries = readU16(curOffset);
    if (numEntries > 512) continue;
    let entryOffset = curOffset + 2;

    let jpegOffset = 0;
    let jpegLength = 0;
    let stripOffset = 0;
    let stripByteCount = 0;
    let imageWidth = 0;
    let imageHeight = 0;
    let photometric = 0;

    for (let i = 0; i < numEntries; i++) {
      if (entryOffset + 12 > buffer.length) break;
      const tag = readU16(entryOffset);
      const type = readU16(entryOffset + 2);
      const count = readU32(entryOffset + 4);
      let value = readU32(entryOffset + 8);
      if (type === 3) {
        value = readU16(entryOffset + 8);
      }

      if (tag === 0x0100) imageWidth = value;
      else if (tag === 0x0101) imageHeight = value;
      else if (tag === 0x0106) photometric = value;
      else if (tag === 0x0201) jpegOffset = value; // JPEGInterchangeFormat
      else if (tag === 0x0202) jpegLength = value; // JPEGInterchangeFormatLength
      else if (tag === 0x0111 && count === 1) stripOffset = value; // Single-strip StripOffsets
      else if (tag === 0x0117 && count === 1) stripByteCount = value; // Single-strip StripByteCounts
      else if (tag === 0x014a) {
        // SubIFDs
        if (count === 1) {
          ifdQueue.push(value);
        } else {
          for (let s = 0; s < Math.min(count, 16); s++) {
            const subPtr = value + s * 4;
            if (subPtr + 4 <= buffer.length) {
              ifdQueue.push(readU32(subPtr));
            }
          }
        }
      } else if (tag === 0x8769) {
        // ExifIFD
        ifdQueue.push(value);
      }

      entryOffset += 12;
    }

    // Skip CFA Bayer raw sensor IFDs (PhotometricInterpretation 32803)
    if (photometric !== 32803) {
      if (jpegOffset > 0 && jpegLength > 500 && jpegOffset + jpegLength <= buffer.length) {
        if (buffer[jpegOffset] === 0xff && buffer[jpegOffset + 1] === 0xd8) {
          const info = inspectJpegSlice(buffer, jpegOffset, jpegOffset + jpegLength);
          if (info.valid) {
            candidates.push({
              offset: jpegOffset,
              length: jpegLength,
              width: info.width || imageWidth,
              height: info.height || imageHeight,
            });
          }
        }
      }

      if (stripOffset > 0 && stripByteCount > 500 && stripOffset + stripByteCount <= buffer.length) {
        if (buffer[stripOffset] === 0xff && buffer[stripOffset + 1] === 0xd8) {
          const info = inspectJpegSlice(buffer, stripOffset, stripOffset + stripByteCount);
          if (info.valid) {
            candidates.push({
              offset: stripOffset,
              length: stripByteCount,
              width: info.width || imageWidth,
              height: info.height || imageHeight,
            });
          }
        }
      }
    }

    // Follow next IFD link
    if (entryOffset + 4 <= buffer.length) {
      const nextIfd = readU32(entryOffset);
      if (nextIfd > 0 && !visited.has(nextIfd)) {
        ifdQueue.push(nextIfd);
      }
    }
  }

  return candidates;
}

/**
 * Parses Fujifilm RAF header (first 16 bytes: 'FUJIFILMCCD-RAW ').
 */
function extractRafPreview(buffer: Uint8Array): JpegSlice | null {
  if (buffer.length < 96) return null;

  const magic = String.fromCharCode(...buffer.subarray(0, 16));
  if (magic !== 'FUJIFILMCCD-RAW ') return null;

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const jpegOffset = view.getUint32(84, false); // Big endian
  const jpegLength = view.getUint32(88, false); // Big endian

  if (
    jpegOffset > 0 &&
    jpegLength > 500 &&
    jpegOffset + jpegLength <= buffer.length &&
    buffer[jpegOffset] === 0xff &&
    buffer[jpegOffset + 1] === 0xd8
  ) {
    const info = inspectJpegSlice(buffer, jpegOffset, jpegOffset + jpegLength);
    if (info.valid) {
      return { offset: jpegOffset, length: jpegLength, width: info.width, height: info.height };
    }
  }

  return null;
}

/**
 * Universal JPEG stream scanner.
 * Scans binary data for standard browser-decodable JPEG streams (SOF0/SOF1/SOF2)
 * starting with SOI (0xFF 0xD8 0xFF) and ending at EOI (0xFF 0xD9).
 */
function scanForJpegStreams(buffer: Uint8Array): JpegSlice[] {
  const len = buffer.length;
  const candidates: { offset: number; length: number; width: number; height: number }[] = [];
  let i = 0;

  while (i < len - 3) {
    if (buffer[i] === 0xff && buffer[i + 1] === 0xd8 && buffer[i + 2] === 0xff) {
      const start = i;
      let pos = i + 2;
      let width = 0;
      let height = 0;
      let foundValidSof = false;
      let rejectedSof = false;
      let foundSos = false;
      let foundEoi = false;

      while (pos < len - 1) {
        if (buffer[pos] !== 0xff) {
          // Invalid marker structure -> false positive SOI
          break;
        }
        while (pos < len - 1 && buffer[pos + 1] === 0xff) {
          pos++;
        }
        if (pos >= len - 1) break;

        const marker = buffer[pos + 1];

        if (marker === 0x00) {
          break; // Invalid outside entropy scan
        }

        if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
          pos += 2;
          continue;
        }

        if (marker === 0xd9) {
          foundEoi = true;
          pos += 2;
          break;
        }

        // Reject Lossless / Arithmetic / Differential JPEGs (SOF3 0xC3, etc.)
        if (
          marker === 0xc3 ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          rejectedSof = true;
          break;
        }

        if (marker === 0xda) {
          // SOS - Start of Scan
          foundSos = true;
          pos += 2;
          if (pos + 2 <= len) {
            const sosLen = (buffer[pos] << 8) | buffer[pos + 1];
            if (sosLen < 2 || pos + sosLen > len) break;
            pos += sosLen;
          } else {
            break;
          }

          // Scan through entropy data until EOI
          while (pos < len - 1) {
            if (buffer[pos] === 0xff) {
              const m2 = buffer[pos + 1];
              if (m2 === 0xd9) {
                foundEoi = true;
                pos += 2;
                break;
              } else if (m2 === 0x00 || (m2 >= 0xd0 && m2 <= 0xd7) || m2 === 0xff) {
                pos += m2 === 0xff ? 1 : 2;
              } else {
                pos++;
              }
            } else {
              pos++;
            }
          }
          break;
        }

        // Capture dimensions from decodable SOF markers (SOF0, SOF1, SOF2)
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          if (pos + 9 <= len) {
            height = (buffer[pos + 5] << 8) | buffer[pos + 6];
            width = (buffer[pos + 7] << 8) | buffer[pos + 8];
            if (width > 0 && height > 0) {
              foundValidSof = true;
            }
          }
        }

        // Advance past regular marker payload
        if (pos + 3 < len) {
          const segLen = (buffer[pos + 2] << 8) | buffer[pos + 3];
          if (segLen >= 2 && pos + 2 + segLen <= len) {
            pos += 2 + segLen;
          } else {
            break;
          }
        } else {
          break;
        }
      }

      if (!rejectedSof && foundValidSof && foundSos && foundEoi && pos > start) {
        const sliceLength = pos - start;
        if (sliceLength > 500) {
          candidates.push({
            offset: start,
            length: sliceLength,
            width,
            height,
          });
        }
        i = pos - 1;
      }
    }
    i++;
  }

  return candidates;
}

function sortJpegCandidates(candidates: JpegSlice[]): JpegSlice[] {
  return [...candidates].sort((a, b) => {
    const areaA = (a.width || 0) * (a.height || 0);
    const areaB = (b.width || 0) * (b.height || 0);
    if (areaA > 0 && areaB > 0 && areaA !== areaB) {
      return areaB - areaA;
    }
    return b.length - a.length;
  });
}

/**
 * Collects all embedded decodable JPEG previews ordered from highest resolution to lowest.
 */
export function extractAllEmbeddedJpegsFromRawBuffer(buffer: Uint8Array): Uint8Array[] {
  const allCandidates: JpegSlice[] = [];

  const tiffPreviews = extractTiffPreviews(buffer);
  allCandidates.push(...tiffPreviews);

  const rafPreview = extractRafPreview(buffer);
  if (rafPreview) {
    allCandidates.push(rafPreview);
  }

  // Always run stream scanner if no large TIFF/RAF preview (>150KB) was found,
  // e.g. for Canon CR3 (ISOBMFF) or Sony ARW/Nikon NEF where largest preview lives in MakerNote/PRVW
  const hasLargeCandidate = allCandidates.some(
    (c) => (c.width || 0) * (c.height || 0) >= 800 * 600 || c.length > 150000
  );
  if (!hasLargeCandidate) {
    allCandidates.push(...scanForJpegStreams(buffer));
  }

  const sorted = sortJpegCandidates(allCandidates);

  // Deduplicate by offset+length
  const seen = new Set<string>();
  const slices: Uint8Array[] = [];
  for (const c of sorted) {
    const key = `${c.offset}:${c.length}`;
    if (!seen.has(key) && c.length > 500 && c.offset + c.length <= buffer.length) {
      seen.add(key);
      slices.push(buffer.subarray(c.offset, c.offset + c.length));
    }
  }

  return slices;
}

/**
 * Extracts the single best embedded JPEG preview from a RAW buffer.
 */
export function extractEmbeddedJpegFromRawBuffer(buffer: Uint8Array): Uint8Array | null {
  const all = extractAllEmbeddedJpegsFromRawBuffer(buffer);
  return all.length > 0 ? all[0] : null;
}

/**
 * Verifies that a Data URL actually decodes into a non-empty image in the browser.
 */
export function verifyImageDataUrl(dataUrl: string): Promise<boolean> {
  if (!dataUrl || !dataUrl.startsWith('data:image/')) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const img = new Image();
    img.onload = () => resolve((img.naturalWidth || img.width) > 0 && (img.naturalHeight || img.height) > 0);
    img.onerror = () => resolve(false);
    img.src = dataUrl;
  });
}

/**
 * Converts a Blob to a Data URL string.
 */
function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to convert Blob to data URL string'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Reads a Camera RAW File and converts it into a high-resolution displayable JPEG Data URL.
 * 1. Attempts instant in-browser preview extraction (0 network latency) with decode verification.
 * 2. Falls back to server-side `/api/convert-raw` endpoint if client extraction encounters edge cases.
 */
export async function readRawFileToDataUrl(file: File): Promise<string> {
  // Strategy 1: Instant Client-Side Extraction
  try {
    const arrayBuffer = await file.arrayBuffer();
    const uint8Array = new Uint8Array(arrayBuffer);
    const jpegCandidates = extractAllEmbeddedJpegsFromRawBuffer(uint8Array);

    for (const jpegBytes of jpegCandidates) {
      const blob = new Blob([jpegBytes], { type: 'image/jpeg' });
      const dataUrl = await blobToDataUrl(blob);
      const isValid = await verifyImageDataUrl(dataUrl);
      if (isValid) {
        return dataUrl;
      }
    }
  } catch (clientErr) {
    console.warn('Client-side RAW preview extraction failed, trying server fallback:', clientErr);
  }

  // Strategy 2: Server-side Sharp fallback (/api/convert-raw)
  try {
    const formData = new FormData();
    formData.append('file', file, file.name);

    const response = await fetch('/api/convert-raw', {
      method: 'POST',
      body: formData,
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Server RAW conversion failed (${response.status}): ${errText}`);
    }

    const serverBlob = await response.blob();
    const dataUrl = await blobToDataUrl(serverBlob);
    const isValid = await verifyImageDataUrl(dataUrl);
    if (!isValid) {
      throw new Error('Server returned an unreadable image');
    }
    return dataUrl;
  } catch (serverErr: any) {
    console.error('Server RAW decoding also failed:', serverErr);
    throw new Error(
      `Could not decode camera RAW file "${file.name}". Please ensure it is a valid RAW photo with an embedded preview.`
    );
  }
}
