import JSZip from 'jszip';
import { EditSettings, HoleBoundingBox, UserPhoto, ExportNamingSettings } from '../types';

/**
 * Automatically detects the bounding box (x, y, width, height) of the cutout
 * window in a frame image.
 *
 * Supports:
 * 1. Enclosed transparent inner windows (distinguishing inner photo cutout from outer transparent margins/corners).
 * 2. Overlay / banner frames with open transparent background.
 * 3. Opaque frames with solid white or chroma-key cutouts (JPG or non-transparent PNGs).
 */
export async function detectTransparentHole(
  imageDataUrl: string,
  alphaThreshold: number = 35
): Promise<{
  hole: HoleBoundingBox;
  canvasWidth: number;
  canvasHeight: number;
  detected: boolean;
  hasSolidCutout?: boolean;
}> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const origW = img.naturalWidth || img.width;
      const origH = img.naturalHeight || img.height;

      if (!origW || !origH) {
        resolve({
          hole: { x: 100, y: 100, width: 1000, height: 700 },
          canvasWidth: 1200,
          canvasHeight: 900,
          detected: false,
        });
        return;
      }

      // Downscale scan canvas for huge frames (>1600px) to avoid memory spikes/UI freezes
      const maxScanDim = 1600;
      const scanScale = Math.min(1, maxScanDim / Math.max(origW, origH));
      const w = Math.max(1, Math.round(origW * scanScale));
      const h = Math.max(1, Math.round(origH * scanScale));
      const invScaleX = origW / w;
      const invScaleY = origH / h;

      const scaleHoleBack = (hx: number, hy: number, hw: number, hh: number): HoleBoundingBox => ({
        x: Math.round(hx * invScaleX),
        y: Math.round(hy * invScaleY),
        width: Math.max(1, Math.round(hw * invScaleX)),
        height: Math.max(1, Math.round(hh * invScaleY)),
      });

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });

      if (!ctx) {
        reject(new Error('Could not get 2D context'));
        return;
      }

      ctx.drawImage(img, 0, 0, w, h);
      const imgData = ctx.getImageData(0, 0, w, h);
      const data = imgData.data;

      const totalPixels = w * h;
      const isTrans = new Uint8Array(totalPixels);
      let transparentCount = 0;

      for (let i = 0; i < totalPixels; i++) {
        const a = data[i * 4 + 3];
        if (a < alphaThreshold) {
          isTrans[i] = 1;
          transparentCount++;
        }
      }

      let allMinX = w;
      let allMinY = h;
      let allMaxX = -1;
      let allMaxY = -1;

      // Case 1: Frame has transparent pixels
      if (transparentCount > 100) {
        // Run boundary flood-fill with fixed Int32Array queue to identify outer transparent pixels
        const isBorderTrans = new Uint8Array(totalPixels);
        const queue = new Int32Array(totalPixels);
        let tail = 0;

        for (let x = 0; x < w; x++) {
          const topIdx = x;
          if (isTrans[topIdx] && !isBorderTrans[topIdx]) {
            isBorderTrans[topIdx] = 1;
            queue[tail++] = topIdx;
          }
          const btmIdx = (h - 1) * w + x;
          if (isTrans[btmIdx] && !isBorderTrans[btmIdx]) {
            isBorderTrans[btmIdx] = 1;
            queue[tail++] = btmIdx;
          }
        }

        for (let y = 0; y < h; y++) {
          const leftIdx = y * w;
          if (isTrans[leftIdx] && !isBorderTrans[leftIdx]) {
            isBorderTrans[leftIdx] = 1;
            queue[tail++] = leftIdx;
          }
          const rightIdx = y * w + (w - 1);
          if (isTrans[rightIdx] && !isBorderTrans[rightIdx]) {
            isBorderTrans[rightIdx] = 1;
            queue[tail++] = rightIdx;
          }
        }

        let head = 0;
        while (head < tail) {
          const curr = queue[head++];
          const cy = Math.floor(curr / w);
          const cx = curr - cy * w;

          if (cx > 0) {
            const left = curr - 1;
            if (isTrans[left] && !isBorderTrans[left]) {
              isBorderTrans[left] = 1;
              queue[tail++] = left;
            }
          }
          if (cx < w - 1) {
            const right = curr + 1;
            if (isTrans[right] && !isBorderTrans[right]) {
              isBorderTrans[right] = 1;
              queue[tail++] = right;
            }
          }
          if (cy > 0) {
            const up = curr - w;
            if (isTrans[up] && !isBorderTrans[up]) {
              isBorderTrans[up] = 1;
              queue[tail++] = up;
            }
          }
          if (cy < h - 1) {
            const down = curr + w;
            if (isTrans[down] && !isBorderTrans[down]) {
              isBorderTrans[down] = 1;
              queue[tail++] = down;
            }
          }
        }

        // Check if there are inner transparent pixels enclosed by opaque frame borders
        let innerMinX = w;
        let innerMinY = h;
        let innerMaxX = -1;
        let innerMaxY = -1;
        let innerCount = 0;

        for (let y = 0; y < h; y++) {
          const rowOffset = y * w;
          for (let x = 0; x < w; x++) {
            const idx = rowOffset + x;
            if (isTrans[idx]) {
              if (x < allMinX) allMinX = x;
              if (x > allMaxX) allMaxX = x;
              if (y < allMinY) allMinY = y;
              if (y > allMaxY) allMaxY = y;

              if (!isBorderTrans[idx]) {
                innerCount++;
                if (x < innerMinX) innerMinX = x;
                if (x > innerMaxX) innerMaxX = x;
                if (y < innerMinY) innerMinY = y;
                if (y > innerMaxY) innerMaxY = y;
              }
            }
          }
        }

        // If enclosed inner cutout found (> 0.4% of pixels or > 400px)
        if (
          innerCount > Math.max(400, Math.round(totalPixels * 0.004)) &&
          innerMaxX > innerMinX + 20 &&
          innerMaxY > innerMinY + 20
        ) {
          canvas.width = 1;
          canvas.height = 1;
          resolve({
            hole: scaleHoleBack(innerMinX, innerMinY, innerMaxX - innerMinX + 1, innerMaxY - innerMinY + 1),
            canvasWidth: origW,
            canvasHeight: origH,
            detected: true,
          });
          return;
        }

        // If >25% of image is transparent and touches outer edges, it's an open overlay frame (like Panpacific)
        if (transparentCount / totalPixels >= 0.25 && allMaxX > allMinX && allMaxY > allMinY) {
          canvas.width = 1;
          canvas.height = 1;
          resolve({
            hole: scaleHoleBack(allMinX, allMinY, allMaxX - allMinX + 1, allMaxY - allMinY + 1),
            canvasWidth: origW,
            canvasHeight: origH,
            detected: true,
          });
          return;
        }
      }

      // Case 2: Opaque frame (or opaque interior with small transparent outer corners)
      // Scan interior for solid white / near-white / chroma-green cutout rectangle
      let solidMinX = w;
      let solidMinY = h;
      let solidMaxX = -1;
      let solidMaxY = -1;
      let solidCount = 0;

      const startX = Math.round(w * 0.05);
      const endX = Math.round(w * 0.95);
      const startY = Math.round(h * 0.05);
      const endY = Math.round(h * 0.95);

      for (let y = startY; y < endY; y += 2) {
        for (let x = startX; x < endX; x += 2) {
          const idx = (y * w + x) * 4;
          const a = data[idx + 3];
          if (a < alphaThreshold) continue;
          const r = data[idx];
          const g = data[idx + 1];
          const b = data[idx + 2];

          const isNearWhite = r > 238 && g > 238 && b > 238;
          const isChromaGreen = g > 210 && r < 70 && b < 70;

          if (isNearWhite || isChromaGreen) {
            solidCount++;
            if (x < solidMinX) solidMinX = x;
            if (x > solidMaxX) solidMaxX = x;
            if (y < solidMinY) solidMinY = y;
            if (y > solidMaxY) solidMaxY = y;
          }
        }
      }

      const sampledPixels = Math.max(1, Math.floor((endX - startX) / 2) * Math.floor((endY - startY) / 2));
      if (solidCount > Math.round(sampledPixels * 0.05) && solidMaxX > solidMinX + 30 && solidMaxY > solidMinY + 30) {
        canvas.width = 1;
        canvas.height = 1;
        resolve({
          hole: scaleHoleBack(solidMinX, solidMinY, solidMaxX - solidMinX + 1, solidMaxY - solidMinY + 1),
          canvasWidth: origW,
          canvasHeight: origH,
          detected: true,
          hasSolidCutout: true,
        });
        return;
      }

      // If it had >100 transparent pixels (e.g. a very heavy overlay banner) and no solid white center, use transparent bounds
      if (transparentCount > 100 && allMaxX > allMinX && allMaxY > allMinY) {
        canvas.width = 1;
        canvas.height = 1;
        resolve({
          hole: scaleHoleBack(allMinX, allMinY, allMaxX - allMinX + 1, allMaxY - allMinY + 1),
          canvasWidth: origW,
          canvasHeight: origH,
          detected: true,
        });
        return;
      }

      canvas.width = 1;
      canvas.height = 1;
      const fallback = {
        x: Math.round(origW * 0.08),
        y: Math.round(origH * 0.08),
        width: Math.max(1, Math.round(origW * 0.84)),
        height: Math.max(1, Math.round(origH * 0.84)),
      };
      resolve({
        hole: fallback,
        canvasWidth: origW,
        canvasHeight: origH,
        detected: false,
        hasSolidCutout: true,
      });
    };

    img.onerror = (err) => reject(err);
    img.src = imageDataUrl;
  });
}

/**
 * Applies Lightroom adjustment parameters (Exposure, Contrast, Saturation, Sharpness, Temperature)
 * to a CanvasRenderingContext2D.
 */
export function applyLightroomAdjustments(
  sourceCtx: CanvasRenderingContext2D,
  width: number,
  height: number,
  settings: EditSettings
) {
  const { exposure, contrast, saturation, sharpness, temperature } = settings;

  if (
    exposure === 0 &&
    contrast === 0 &&
    saturation === 0 &&
    sharpness === 0 &&
    temperature === 0
  ) {
    return;
  }

  if (exposure !== 0 || contrast !== 0 || saturation !== 0 || temperature !== 0) {
    const imgData = sourceCtx.getImageData(0, 0, width, height);
    const data = imgData.data;

    const expFactor = Math.pow(2, (exposure / 100) * 1.5);
    const contrastFactor = (259 * (contrast + 255)) / (255 * (259 - contrast));
    const satFactor = (saturation + 100) / 100;
    const tempShiftR = temperature > 0 ? (temperature / 100) * 35 : 0;
    const tempShiftB = temperature < 0 ? (Math.abs(temperature) / 100) * 35 : 0;

    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] === 0) continue; // Skip fully transparent pixels

      let r = data[i];
      let g = data[i + 1];
      let b = data[i + 2];

      if (exposure !== 0) {
        r *= expFactor;
        g *= expFactor;
        b *= expFactor;
      }

      if (contrast !== 0) {
        r = contrastFactor * (r - 128) + 128;
        g = contrastFactor * (g - 128) + 128;
        b = contrastFactor * (b - 128) + 128;
      }

      if (saturation !== 0) {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = gray + satFactor * (r - gray);
        g = gray + satFactor * (g - gray);
        b = gray + satFactor * (b - gray);
      }

      if (temperature !== 0) {
        r += tempShiftR;
        b += tempShiftB;
      }

      data[i] = r < 0 ? 0 : r > 255 ? 255 : r;
      data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }

    sourceCtx.putImageData(imgData, 0, 0);
  }

  // Sharpness (> 0: crisp unsharp mask; < 0: smooth/soften blur)
  if (sharpness > 0) {
    applySharpnessFilter(sourceCtx, width, height, sharpness / 100);
  } else if (sharpness < 0) {
    applySmoothFilter(sourceCtx, width, height, Math.abs(sharpness) / 100);
  }
}

/**
 * Fast 3x3 Sharpening Convolution Filter (preserves border pixels)
 */
function applySharpnessFilter(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  amount: number
) {
  if (width < 3 || height < 3) return;
  const imgData = ctx.getImageData(0, 0, width, height);
  const src = imgData.data;
  const output = ctx.createImageData(width, height);
  const dst = output.data;

  // Copy original pixels first so border pixels remain intact
  dst.set(src);

  const k = amount * 0.8;
  const center = 1 + 4 * k;
  const rowStride = width * 4;

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * rowStride + x * 4;
      const a = src[idx + 3];
      if (a === 0) continue;

      const top = idx - rowStride;
      const bottom = idx + rowStride;
      const left = idx - 4;
      const right = idx + 4;

      for (let c = 0; c < 3; c++) {
        const val =
          src[idx + c] * center -
          k * (src[top + c] + src[bottom + c] + src[left + c] + src[right + c]);
        dst[idx + c] = val < 0 ? 0 : val > 255 ? 255 : val;
      }
      dst[idx + 3] = a;
    }
  }

  ctx.putImageData(output, 0, 0);
}

/**
 * Fast 3x3 Gaussian Soften / Smooth Filter (used when sharpness < 0)
 */
function applySmoothFilter(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  amount: number
) {
  if (width < 3 || height < 3) return;
  const imgData = ctx.getImageData(0, 0, width, height);
  const src = imgData.data;
  const output = ctx.createImageData(width, height);
  const dst = output.data;

  dst.set(src);

  const rowStride = width * 4;
  const blend = Math.min(1, Math.max(0, amount));
  const invBlend = 1 - blend;

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * rowStride + x * 4;
      const a = src[idx + 3];
      if (a === 0) continue;

      const top = idx - rowStride;
      const bottom = idx + rowStride;

      for (let c = 0; c < 3; c++) {
        const blurred =
          (src[top - 4 + c] +
            src[top + c] * 2 +
            src[top + 4 + c] +
            src[idx - 4 + c] * 2 +
            src[idx + c] * 4 +
            src[idx + 4 + c] * 2 +
            src[bottom - 4 + c] +
            src[bottom + c] * 2 +
            src[bottom + 4 + c]) /
          16;
        const val = src[idx + c] * invBlend + blurred * blend;
        dst[idx + c] = val < 0 ? 0 : val > 255 ? 255 : val;
      }
      dst[idx + 3] = a;
    }
  }

  ctx.putImageData(output, 0, 0);
}

/**
 * Loads an HTMLImageElement from URL/DataURL.
 */
export function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err || new Error('Failed to load image'));
    img.src = src;
  });
}

/**
 * Composite a single user photo inside the frame's transparent window.
 * Accepts either a photo Data URL string or an already-loaded HTMLImageElement for high-FPS interaction.
 */
export async function renderFramedPhotoCanvas(
  photoSource: string | HTMLImageElement,
  templateImg: HTMLImageElement,
  hole: HoleBoundingBox,
  settings: EditSettings,
  outputWidth?: number,
  outputHeight?: number,
  hasSolidCutout?: boolean
): Promise<HTMLCanvasElement> {
  const photoImg =
    typeof photoSource === 'string' ? await loadImageElement(photoSource) : photoSource;

  const naturalW = templateImg.naturalWidth || templateImg.width || 1200;
  const naturalH = templateImg.naturalHeight || templateImg.height || 900;
  const canvasW = Math.max(1, outputWidth || naturalW);
  const canvasH = Math.max(1, outputHeight || naturalH);

  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext('2d');

  if (!ctx) {
    throw new Error('Canvas context not available');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const scaleX = canvasW / naturalW;
  const scaleY = canvasH / naturalH;

  const holeX = Math.round(hole.x * scaleX);
  const holeY = Math.round(hole.y * scaleY);
  const holeW = Math.max(1, Math.round(hole.width * scaleX));
  const holeH = Math.max(1, Math.round(hole.height * scaleY));

  const photoCanvas = document.createElement('canvas');
  photoCanvas.width = holeW;
  photoCanvas.height = holeH;
  const photoCtx = photoCanvas.getContext('2d');

  if (photoCtx) {
    photoCtx.imageSmoothingEnabled = true;
    photoCtx.imageSmoothingQuality = 'high';

    const srcW = Math.max(1, photoImg.naturalWidth || photoImg.width);
    const srcH = Math.max(1, photoImg.naturalHeight || photoImg.height);

    const photoAspect = srcW / srcH;
    const holeAspect = holeW / holeH;

    let renderW = holeW;
    let renderH = holeH;

    if (settings.fitMode === 'cover') {
      if (photoAspect > holeAspect) {
        renderH = holeH;
        renderW = holeH * photoAspect;
      } else {
        renderW = holeW;
        renderH = holeW / photoAspect;
      }
    } else if (settings.fitMode === 'contain') {
      if (photoAspect > holeAspect) {
        renderW = holeW;
        renderH = holeW / photoAspect;
      } else {
        renderH = holeH;
        renderW = holeH * photoAspect;
      }
    } else {
      renderW = holeW;
      renderH = holeH;
    }

    const scaleMultiplier =
      typeof settings.scale === 'number' && !isNaN(settings.scale) ? settings.scale : 1.0;
    renderW *= scaleMultiplier;
    renderH *= scaleMultiplier;

    const userOffsetX =
      typeof settings.offsetX === 'number' && !isNaN(settings.offsetX) ? settings.offsetX : 0;
    const userOffsetY =
      typeof settings.offsetY === 'number' && !isNaN(settings.offsetY) ? settings.offsetY : 0;

    const renderX = (holeW - renderW) / 2 + userOffsetX;
    const renderY = (holeH - renderH) / 2 + userOffsetY;

    photoCtx.drawImage(photoImg, renderX, renderY, renderW, renderH);

    // Apply Lightroom Adjustments
    applyLightroomAdjustments(photoCtx, holeW, holeH, settings);

    if (settings.cornerRadius > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(holeX, holeY, holeW, holeH, settings.cornerRadius);
      ctx.clip();
      ctx.drawImage(photoCanvas, holeX, holeY, holeW, holeH);
      ctx.restore();
    } else {
      ctx.drawImage(photoCanvas, holeX, holeY, holeW, holeH);
    }

    photoCanvas.width = 1;
    photoCanvas.height = 1;
  }

  // Overlay Frame Template on top (Layer 2)
  if (hasSolidCutout) {
    const frameCanvas = document.createElement('canvas');
    frameCanvas.width = canvasW;
    frameCanvas.height = canvasH;
    const fCtx = frameCanvas.getContext('2d');
    if (fCtx) {
      fCtx.drawImage(templateImg, 0, 0, canvasW, canvasH);
      fCtx.clearRect(holeX, holeY, holeW, holeH);
      ctx.drawImage(frameCanvas, 0, 0);
      frameCanvas.width = 1;
      frameCanvas.height = 1;
    } else {
      ctx.drawImage(templateImg, 0, 0, canvasW, canvasH);
    }
  } else {
    ctx.drawImage(templateImg, 0, 0, canvasW, canvasH);
  }

  return canvas;
}

/**
 * Generates a small lightweight JPEG thumbnail dataUrl from a full canvas
 * to keep memory low during 150-photo batch runs.
 */
function createSmallThumbnailDataUrl(sourceCanvas: HTMLCanvasElement, maxSize: number = 120): string {
  const w = sourceCanvas.width || 120;
  const h = sourceCanvas.height || 90;
  const ratio = Math.min(maxSize / w, maxSize / h, 1);
  const tw = Math.max(1, Math.round(w * ratio));
  const th = Math.max(1, Math.round(h * ratio));

  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = tw;
  thumbCanvas.height = th;
  const tCtx = thumbCanvas.getContext('2d');
  if (!tCtx) return '';
  tCtx.drawImage(sourceCanvas, 0, 0, tw, th);
  const url = thumbCanvas.toDataURL('image/jpeg', 0.8);
  thumbCanvas.width = 1;
  thumbCanvas.height = 1;
  return url;
}

/**
 * Generates the clean output filename for a photo based on its customExportName,
 * original filename, index, and batch naming settings.
 */
export function generatePhotoExportFileName(
  photo: UserPhoto,
  index: number = 0,
  settings?: Partial<ExportNamingSettings>
): string {
  if (photo.customExportName && photo.customExportName.trim()) {
    let custom = photo.customExportName.trim().replace(/[\\/:*?"<>|]/g, '_');
    if (!/\.(png|jpe?g|webp)$/i.test(custom)) {
      custom += '.png';
    }
    return custom;
  }

  const safeOriginal = (photo.name || `photo_${index + 1}`)
    .replace(/\.[^/.]+$/, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim();

  const prefix = settings?.filePrefix !== undefined ? settings.filePrefix : 'framed_';
  const pattern = settings?.namingPattern || 'prefix_index_name';

  let result = '';
  switch (pattern) {
    case 'prefix_name':
      result = `${prefix}${safeOriginal}.png`;
      break;
    case 'prefix_index':
      result = `${prefix}${index + 1}.png`;
      break;
    case 'name_only':
      result = `${safeOriginal}_framed.png`;
      break;
    case 'prefix_index_name':
    default:
      result = `${prefix}${index + 1}_${safeOriginal}.png`;
      break;
  }

  return result.replace(/[\\/:*?"<>|]/g, '_');
}

function makeUniqueFileName(desired: string, usedNames: Set<string>): string {
  if (!usedNames.has(desired.toLowerCase())) {
    usedNames.add(desired.toLowerCase());
    return desired;
  }
  const dotIdx = desired.lastIndexOf('.');
  const base = dotIdx > 0 ? desired.slice(0, dotIdx) : desired;
  const ext = dotIdx > 0 ? desired.slice(dotIdx) : '.png';
  let counter = 2;
  while (usedNames.has(`${base}_${counter}${ext}`.toLowerCase())) {
    counter++;
  }
  const unique = `${base}_${counter}${ext}`;
  usedNames.add(unique.toLowerCase());
  return unique;
}

/**
 * Renders and triggers an instant browser download for a single framed photo
 * with a customizable filename.
 */
export async function exportSingleFramedPhoto(
  photo: UserPhoto,
  templateImgUrl: string,
  hole: HoleBoundingBox,
  settings: EditSettings,
  customFileName?: string,
  canvasWidth?: number,
  canvasHeight?: number,
  hasSolidCutout?: boolean
): Promise<{ fileName: string; thumbnailUrl: string }> {
  const templateImg = await loadImageElement(templateImgUrl);

  const canvas = await renderFramedPhotoCanvas(
    photo.dataUrl,
    templateImg,
    hole,
    settings,
    canvasWidth,
    canvasHeight,
    hasSolidCutout
  );

  const blob = await new Promise<Blob>((res) => {
    canvas.toBlob((b) => res(b || new Blob()), 'image/png', 0.95);
  });

  const thumbnailUrl = createSmallThumbnailDataUrl(canvas, 120);

  let finalFileName = customFileName?.trim() || photo.customExportName?.trim();
  if (!finalFileName) {
    const safeName = photo.name.replace(/\.[^/.]+$/, '').replace(/[\\/:*?"<>|]/g, '_');
    finalFileName = `framed_${safeName}.png`;
  } else {
    finalFileName = finalFileName.replace(/[\\/:*?"<>|]/g, '_');
    if (!/\.(png|jpe?g|webp)$/i.test(finalFileName)) {
      finalFileName += '.png';
    }
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = finalFileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  canvas.width = 1;
  canvas.height = 1;

  return { fileName: finalFileName, thumbnailUrl };
}

/**
 * Batch Process Queue Runner: Processes up to 150 photos in chunks.
 * Dynamically updates monotonic progress, avoids filename collisions, keeps memory lean, and generates ZIP archive.
 */
export async function batchProcessPhotos(
  photos: UserPhoto[],
  templateImgUrl: string,
  hole: HoleBoundingBox,
  settings: EditSettings,
  onProgress: (completedCount: number, currentPhotoName: string, itemProgress?: number) => void,
  canvasWidth?: number,
  canvasHeight?: number,
  hasSolidCutout?: boolean,
  namingSettings?: Partial<ExportNamingSettings>
): Promise<{ zipBlob: Blob; processedPhotos: UserPhoto[]; successCount: number; errorCount: number }> {
  const templateImg = await loadImageElement(templateImgUrl);

  const zip = new JSZip();
  const folder = zip.folder('framed_photos');
  const updatedPhotos: UserPhoto[] = new Array(photos.length);
  const usedNames = new Set<string>();

  const batchSize = 4;
  let completedCounter = 0;
  let successCount = 0;
  let errorCount = 0;

  for (let i = 0; i < photos.length; i += batchSize) {
    const chunk = photos.slice(i, i + batchSize);

    await Promise.all(
      chunk.map(async (photo, chunkIdx) => {
        const globalIdx = i + chunkIdx;

        try {
          const canvas = await renderFramedPhotoCanvas(
            photo.dataUrl,
            templateImg,
            hole,
            settings,
            canvasWidth,
            canvasHeight,
            hasSolidCutout
          );

          const blob = await new Promise<Blob>((res) => {
            canvas.toBlob((b) => res(b || new Blob()), 'image/png', 0.95);
          });

          const thumbnailUrl = createSmallThumbnailDataUrl(canvas, 120);

          const desiredName = generatePhotoExportFileName(photo, globalIdx, namingSettings);
          const uniqueName = makeUniqueFileName(desiredName, usedNames);
          folder?.file(uniqueName, blob);

          updatedPhotos[globalIdx] = {
            ...photo,
            status: 'completed',
            processedDataUrl: thumbnailUrl || photo.dataUrl,
            progressPercent: 100,
          };

          successCount++;
          canvas.width = 1;
          canvas.height = 1;
        } catch (err: any) {
          console.error(`Error processing photo ${photo.name}:`, err);
          errorCount++;
          updatedPhotos[globalIdx] = {
            ...photo,
            status: 'error',
            errorMessage: err.message || 'Processing failed',
          };
        } finally {
          completedCounter++;
          onProgress(completedCounter, photo.name, 100);
        }
      })
    );

    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  const zipBlob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  return { zipBlob, processedPhotos: updatedPhotos, successCount, errorCount };
}
