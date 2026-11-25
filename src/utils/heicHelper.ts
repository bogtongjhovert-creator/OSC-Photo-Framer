import heic2any from 'heic2any';
import { isRawFile, readRawFileToDataUrl, verifyImageDataUrl } from './rawHelper';

const STANDARD_IMAGE_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.jpe',
  '.jfif',
  '.webp',
  '.gif',
  '.bmp',
  '.svg',
  '.avif',
  '.tiff',
  '.tif',
];

/**
 * Checks if a given file is a HEIC or HEIF image based on its name or MIME type.
 */
export function isHeicFile(file: File | { name: string; type?: string }): boolean {
  if (!file) return false;
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  return (
    name.endsWith('.heic') ||
    name.endsWith('.heif') ||
    type === 'image/heic' ||
    type === 'image/heif' ||
    type === 'image/heic-sequence' ||
    type === 'image/heif-sequence'
  );
}

/**
 * Checks if a given file is a supported image (standard image, HEIC/HEIF, or camera RAW).
 */
export function isSupportedImageFile(file: File | { name: string; type?: string }): boolean {
  if (!file) return false;
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  if (isHeicFile(file) || isRawFile(file)) return true;
  return STANDARD_IMAGE_EXTENSIONS.some((ext) => name.endsWith(ext));
}

/**
 * Attempts native browser image decoding via ObjectURL + canvas (instant on Safari/macOS/iOS).
 */
async function tryNativeBrowserHeicDecode(file: File): Promise<string | null> {
  const objectUrl = URL.createObjectURL(file);
  try {
    return await new Promise<string | null>((resolve) => {
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) {
          resolve(null);
          return;
        }
        try {
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(null);
            return;
          }
          ctx.drawImage(img, 0, 0, w, h);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.94);
          resolve(dataUrl.startsWith('data:image/') ? dataUrl : null);
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Calls server /api/convert-heic endpoint with one automatic retry on transient network/5xx errors.
 */
async function convertViaServerEndpoint(file: File): Promise<string> {
  let lastErr: Error = new Error('Unknown server conversion error');

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const formData = new FormData();
      formData.append('file', file, file.name);

      const response = await fetch('/api/convert-heic', {
        method: 'POST',
        body: formData,
      });

      if (!response.ok) {
        let errMessage = `Server conversion error (${response.status})`;
        try {
          const text = await response.text();
          try {
            const parsed = JSON.parse(text);
            if (parsed?.error) errMessage = parsed.error;
          } catch {
            if (text) errMessage = `${errMessage}: ${text}`;
          }
        } catch {
          // Ignore body read error
        }
        const err = new Error(errMessage);
        if (response.status >= 500 && attempt === 0) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        throw err;
      }

      const serverBlob = await response.blob();
      if (!serverBlob || serverBlob.size === 0) {
        throw new Error('Server returned an empty image');
      }

      const dataUrl = await blobToDataUrl(serverBlob);
      if (!(await verifyImageDataUrl(dataUrl))) {
        throw new Error('Server returned an unreadable image');
      }
      return dataUrl;
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      const isNetworkError =
        lastErr.name === 'TypeError' || /failed to fetch|network/i.test(lastErr.message);
      if (isNetworkError && attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      break;
    }
  }

  throw lastErr;
}

/**
 * Converts a HEIC/HEIF File to a standard JPEG Data URL.
 * Strategy order:
 * 1. Native browser decode (instant on Safari/iOS/macOS)
 * 2. Server-side C++ ImageMagick (libheif + libde265) / Sharp / heic-convert endpoint (/api/convert-heic)
 * 3. Client-side WebAssembly heic2any fallback
 */
export async function convertHeicFileToDataUrl(file: File): Promise<string> {
  if (!file || file.size === 0) {
    throw new Error(
      `File "${file?.name || 'image'}" is empty (0 bytes). If it is stored in iCloud, please download the full photo first.`
    );
  }

  // Strategy 1: Native browser decode (instant on Safari/macOS/iOS, <5ms noop on Chrome/Windows)
  const nativeDataUrl = await tryNativeBrowserHeicDecode(file);
  if (nativeDataUrl && (await verifyImageDataUrl(nativeDataUrl))) {
    return nativeDataUrl;
  }

  // Strategy 2: Server-side native libheif + libde265 decoding (/api/convert-heic)
  let serverError: Error | null = null;
  try {
    return await convertViaServerEndpoint(file);
  } catch (err: any) {
    serverError = err instanceof Error ? err : new Error(String(err));
    console.warn('Server HEIC conversion failed, trying client-side heic2any fallback:', serverError);
  }

  // Strategy 3: Client-side WebAssembly heic2any fallback
  try {
    const conversionResult = await heic2any({
      blob: file,
      toType: 'image/jpeg',
      quality: 0.94,
    });

    const outputBlob = Array.isArray(conversionResult)
      ? conversionResult[0]
      : conversionResult;

    if (outputBlob && outputBlob.size > 0) {
      const dataUrl = await blobToDataUrl(outputBlob);
      if (await verifyImageDataUrl(dataUrl)) {
        return dataUrl;
      }
    }
  } catch (clientError) {
    console.warn('Client-side heic2any fallback also failed:', clientError);
  }

  throw new Error(
    `Could not decode HEIC file "${file.name}". ${
      serverError?.message || 'Please ensure it is a valid Apple HEIC/HEIF photo.'
    }`
  );
}

/**
 * Universal file reader that supports PNG, JPG, WebP, GIF, TIFF, HEIC/HEIF, and Camera RAW automatically.
 */
export async function readFileToDataUrl(file: File): Promise<string> {
  if (!file || file.size === 0) {
    throw new Error(
      `File "${file?.name || 'image'}" is empty (0 bytes). Please select a valid image file.`
    );
  }

  if (isHeicFile(file)) {
    return await convertHeicFileToDataUrl(file);
  }
  if (isRawFile(file)) {
    return await readRawFileToDataUrl(file);
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read file as data URL string'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('FileReader error'));
    reader.readAsDataURL(file);
  });

  // If browser can't natively render it (e.g., TIFF or misnamed HEIC/image), convert via server endpoint
  const canRender = await verifyImageDataUrl(dataUrl);
  if (canRender) {
    return dataUrl;
  }

  try {
    return await convertViaServerEndpoint(file);
  } catch {
    // Fall through to error
  }

  throw new Error(`Could not decode image file "${file.name}". Unsupported or corrupted image format.`);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to convert Blob to data URL'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('FileReader error on blob'));
    reader.readAsDataURL(blob);
  });
}
