import express from "express";
import path from "path";
import os from "os";
import fs from "fs/promises";
import { execFile } from "child_process";
import { promisify } from "util";
import { createServer as createViteServer } from "vite";
import multer from "multer";
import sharp from "sharp";
import JSZip from "jszip";
import heicConvert from "heic-convert";

const execFileAsync = promisify(execFile);

const upload = multer({
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB per photo for DSLR RAW files
});

async function validateJpegBuffer(buf: Buffer): Promise<Buffer> {
  if (!Buffer.isBuffer(buf) || buf.length < 100) {
    throw new Error("Converted buffer is empty or truncated");
  }
  const meta = await sharp(buf).metadata();
  if (!meta.width || !meta.height || meta.width <= 0 || meta.height <= 0) {
    throw new Error("Converted image has invalid dimensions");
  }
  if (meta.format !== "jpeg") {
    return await sharp(buf).jpeg({ quality: 94 }).toBuffer();
  }
  return buf;
}

async function convertHeicWithImageMagick(buffer: Buffer): Promise<Buffer> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "heic-im-"));
  const inputPath = path.join(tmpDir, "input.heic");
  const outputPath = path.join(tmpDir, "output.jpg");

  try {
    await fs.writeFile(inputPath, buffer);

    // Primary attempt: extract frame [0] (the full-resolution primary image, ignoring depth/gainmap/thumb layers)
    try {
      await execFileAsync(
        "convert",
        [`${inputPath}[0]`, "-auto-orient", "-quality", "94", outputPath],
        { timeout: 30000, maxBuffer: 10 * 1024 * 1024 }
      );
      const outBuf = await fs.readFile(outputPath);
      return await validateJpegBuffer(outBuf);
    } catch {
      // Fallback: decode all frames and pick the largest JPEG generated
      const multiPattern = path.join(tmpDir, "frame.jpg");
      await execFileAsync(
        "convert",
        [inputPath, "-auto-orient", "-quality", "94", multiPattern],
        { timeout: 30000, maxBuffer: 10 * 1024 * 1024 }
      );
      const files = (await fs.readdir(tmpDir)).filter(
        (f) => f.startsWith("frame") && f.endsWith(".jpg")
      );
      if (files.length === 0) {
        throw new Error("ImageMagick produced no output JPEG files");
      }
      let bestBuf: Buffer | null = null;
      let bestArea = 0;
      for (const f of files) {
        try {
          const candidate = await fs.readFile(path.join(tmpDir, f));
          const meta = await sharp(candidate).metadata();
          const area = (meta.width || 0) * (meta.height || 0);
          if (area > bestArea) {
            bestArea = area;
            bestBuf = candidate;
          }
        } catch {
          // Ignore unreadable auxiliary layer
        }
      }
      if (!bestBuf) {
        throw new Error("No valid JPEG frame extracted by ImageMagick");
      }
      return await validateJpegBuffer(bestBuf);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function inspectJpegSliceServer(
  buffer: Buffer,
  start: number,
  maxEnd: number
): { valid: boolean; width: number; height: number } {
  let pos = start + 2;
  let width = 0;
  let height = 0;
  let hasDecodableSof = false;
  let hasSos = false;

  while (pos < maxEnd - 1) {
    if (buffer[pos] !== 0xff) {
      return { valid: false, width: 0, height: 0 };
    }
    while (pos < maxEnd - 1 && buffer[pos + 1] === 0xff) {
      pos++;
    }
    if (pos >= maxEnd - 1) break;

    const marker = buffer[pos + 1];
    if (marker === 0x00) return { valid: false, width: 0, height: 0 };
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      pos += 2;
      continue;
    }
    if (marker === 0xd9) break;

    // Reject Lossless / Arithmetic / Differential JPEGs (SOF3 0xC3, etc.)
    if (
      marker === 0xc3 ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      return { valid: false, width: 0, height: 0 };
    }

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (pos + 9 <= maxEnd) {
        height = (buffer[pos + 5] << 8) | buffer[pos + 6];
        width = (buffer[pos + 7] << 8) | buffer[pos + 8];
        if (width > 0 && height > 0) hasDecodableSof = true;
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

function extractAllEmbeddedJpegsFromBuffer(buffer: Buffer): Buffer[] {
  if (!buffer || buffer.length < 100) return [];

  const allCandidates: { offset: number; length: number; area: number }[] = [];

  // 1. Check TIFF IFD structure (Canon CR2, Nikon NEF, Sony ARW, DNG, Pentax PEF, Olympus ORF, Panasonic RW2)
  const isLE = buffer[0] === 0x49 && buffer[1] === 0x49; // 'II'
  const isBE = buffer[0] === 0x4d && buffer[1] === 0x4d; // 'MM'
  if (isLE || isBE) {
    try {
      const readU16 = (o: number) => (isLE ? buffer.readUInt16LE(o) : buffer.readUInt16BE(o));
      const readU32 = (o: number) => (isLE ? buffer.readUInt32LE(o) : buffer.readUInt32BE(o));

      const ifd0Offset = readU32(4);
      if (ifd0Offset > 0 && ifd0Offset < buffer.length - 2) {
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
          let width = 0;
          let height = 0;
          let photometric = 0;

          for (let i = 0; i < numEntries; i++) {
            if (entryOffset + 12 > buffer.length) break;
            const tag = readU16(entryOffset);
            const type = readU16(entryOffset + 2);
            const count = readU32(entryOffset + 4);
            let value = readU32(entryOffset + 8);
            if (type === 3) value = readU16(entryOffset + 8);

            if (tag === 0x0100) width = value;
            else if (tag === 0x0101) height = value;
            else if (tag === 0x0106) photometric = value;
            else if (tag === 0x0201) jpegOffset = value;
            else if (tag === 0x0202) jpegLength = value;
            else if (tag === 0x0111 && count === 1) stripOffset = value;
            else if (tag === 0x0117 && count === 1) stripByteCount = value;
            else if (tag === 0x014a) {
              if (count === 1) ifdQueue.push(value);
              else {
                for (let s = 0; s < Math.min(count, 16); s++) {
                  const subPtr = value + s * 4;
                  if (subPtr + 4 <= buffer.length) ifdQueue.push(readU32(subPtr));
                }
              }
            } else if (tag === 0x8769) {
              ifdQueue.push(value);
            }

            entryOffset += 12;
          }

          if (photometric !== 32803) {
            if (jpegOffset > 0 && jpegLength > 500 && jpegOffset + jpegLength <= buffer.length) {
              if (buffer[jpegOffset] === 0xff && buffer[jpegOffset + 1] === 0xd8) {
                const info = inspectJpegSliceServer(buffer, jpegOffset, jpegOffset + jpegLength);
                if (info.valid) {
                  const area = (info.width || width) * (info.height || height) || jpegLength;
                  allCandidates.push({ offset: jpegOffset, length: jpegLength, area });
                }
              }
            }
            if (stripOffset > 0 && stripByteCount > 500 && stripOffset + stripByteCount <= buffer.length) {
              if (buffer[stripOffset] === 0xff && buffer[stripOffset + 1] === 0xd8) {
                const info = inspectJpegSliceServer(buffer, stripOffset, stripOffset + stripByteCount);
                if (info.valid) {
                  const area = (info.width || width) * (info.height || height) || stripByteCount;
                  allCandidates.push({ offset: stripOffset, length: stripByteCount, area });
                }
              }
            }
          }

          if (entryOffset + 4 <= buffer.length) {
            const nextIfd = readU32(entryOffset);
            if (nextIfd > 0 && !visited.has(nextIfd)) ifdQueue.push(nextIfd);
          }
        }
      }
    } catch (e) {
      console.warn("TIFF IFD extraction failed, falling back to stream scan:", e);
    }
  }

  // 2. Check Fujifilm RAF header
  if (buffer.length >= 96 && buffer.subarray(0, 16).toString("ascii") === "FUJIFILMCCD-RAW ") {
    const jpegOffset = buffer.readUInt32BE(84);
    const jpegLength = buffer.readUInt32BE(88);
    if (
      jpegOffset > 0 &&
      jpegLength > 500 &&
      jpegOffset + jpegLength <= buffer.length &&
      buffer[jpegOffset] === 0xff &&
      buffer[jpegOffset + 1] === 0xd8
    ) {
      const info = inspectJpegSliceServer(buffer, jpegOffset, jpegOffset + jpegLength);
      if (info.valid) {
        allCandidates.push({
          offset: jpegOffset,
          length: jpegLength,
          area: info.width * info.height || jpegLength,
        });
      }
    }
  }

  // 3. Universal JPEG Stream Scanner (handles CR3 PRVW, MakerNote previews, etc.)
  const hasLargeCandidate = allCandidates.some((c) => c.area >= 800 * 600 && c.length > 100000);
  if (!hasLargeCandidate) {
    const len = buffer.length;
    let i = 0;

    while (i < len - 3) {
      if (buffer[i] === 0xff && buffer[i + 1] === 0xd8 && buffer[i + 2] === 0xff) {
        const start = i;
        let pos = i + 2;
        let foundValidSof = false;
        let rejectedSof = false;
        let foundSos = false;
        let foundEoi = false;
        let width = 0;
        let height = 0;

        while (pos < len - 1) {
          if (buffer[pos] !== 0xff) break;
          while (pos < len - 1 && buffer[pos + 1] === 0xff) pos++;
          if (pos >= len - 1) break;

          const marker = buffer[pos + 1];
          if (marker === 0x00) break;
          if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
            pos += 2;
            continue;
          }

          if (marker === 0xd9) {
            foundEoi = true;
            pos += 2;
            break;
          }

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
            foundSos = true;
            pos += 2;
            if (pos + 2 <= len) {
              const sosLen = (buffer[pos] << 8) | buffer[pos + 1];
              if (sosLen < 2 || pos + sosLen > len) break;
              pos += sosLen;
            } else {
              break;
            }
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

          if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
            if (pos + 9 <= len) {
              height = (buffer[pos + 5] << 8) | buffer[pos + 6];
              width = (buffer[pos + 7] << 8) | buffer[pos + 8];
              if (width > 0 && height > 0) foundValidSof = true;
            }
          }

          if (pos + 3 < len) {
            const segLen = (buffer[pos + 2] << 8) | buffer[pos + 3];
            if (segLen >= 2 && pos + 2 + segLen <= len) pos += 2 + segLen;
            else break;
          } else {
            break;
          }
        }

        if (!rejectedSof && foundValidSof && foundSos && foundEoi && pos > start) {
          const sliceLen = pos - start;
          if (sliceLen > 500) {
            allCandidates.push({
              offset: start,
              length: sliceLen,
              area: width * height || sliceLen,
            });
          }
          i = pos - 1;
        }
      }
      i++;
    }
  }

  allCandidates.sort((a, b) => b.area - a.area);

  const seen = new Set<string>();
  const buffers: Buffer[] = [];
  for (const c of allCandidates) {
    const key = `${c.offset}:${c.length}`;
    if (!seen.has(key) && c.length > 500 && c.offset + c.length <= buffer.length) {
      seen.add(key);
      buffers.push(buffer.subarray(c.offset, c.offset + c.length));
    }
  }

  return buffers;
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: "100mb" }));
  app.use(express.urlencoded({ extended: true, limit: "100mb" }));

  // API Health Check
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", app: "OSC AutoFraming Studio API" });
  });

  // API: Convert HEIC / HEIF / non-native image to JPEG
  // Chain: 1) Sharp (standard/AVIF), 2) Native ImageMagick libheif+libde265 (isolated child process), 3) heic-convert WASM
  app.post("/api/convert-heic", upload.single("file"), async (req: any, res: any) => {
    try {
      const file = req.file;
      if (!file || !file.buffer || file.buffer.length === 0) {
        res.status(400).json({ error: "No image file provided or file is empty (0 bytes)" });
        return;
      }

      const errors: string[] = [];

      // Strategy 1: Sharp (handles AVIF, JPEG/PNG/TIFF misnamed .heic, etc.)
      try {
        const jpegBuffer = await sharp(file.buffer)
          .rotate()
          .jpeg({ quality: 94 })
          .toBuffer();
        const verified = await validateJpegBuffer(jpegBuffer);
        res.setHeader("Content-Type", "image/jpeg");
        res.send(verified);
        return;
      } catch (sharpErr: any) {
        errors.push(`sharp: ${sharpErr?.message || "unsupported"}`);
      }

      // Strategy 2: Native C++ ImageMagick (libheif + libde265) in isolated child process
      try {
        const imJpeg = await convertHeicWithImageMagick(file.buffer);
        res.setHeader("Content-Type", "image/jpeg");
        res.send(imJpeg);
        return;
      } catch (imErr: any) {
        errors.push(`imagemagick: ${imErr?.message || "decode failed"}`);
      }

      // Strategy 3: heic-convert WASM fallback (try single primary image, then all frames)
      try {
        let convertedBuf: Buffer | null = null;
        try {
          const outputBuffer = await heicConvert({
            buffer: file.buffer,
            format: "JPEG",
            quality: 0.94,
          });
          convertedBuf = Buffer.isBuffer(outputBuffer)
            ? outputBuffer
            : Buffer.from(outputBuffer);
        } catch {
          const frames = await heicConvert.all({
            buffer: file.buffer,
            format: "JPEG",
            quality: 0.94,
          });
          for (const frame of frames) {
            try {
              const out = await frame.convert();
              const buf = Buffer.isBuffer(out) ? out : Buffer.from(out);
              if (!convertedBuf || buf.length > convertedBuf.length) {
                convertedBuf = buf;
              }
            } catch {
              // Skip auxiliary/depth frame
            }
          }
        }

        if (!convertedBuf) {
          throw new Error("heic-convert returned no frames");
        }

        const orientedJpeg = await sharp(convertedBuf)
          .rotate()
          .jpeg({ quality: 94 })
          .toBuffer()
          .catch(() => convertedBuf!);

        const verified = await validateJpegBuffer(orientedJpeg);
        res.setHeader("Content-Type", "image/jpeg");
        res.send(verified);
        return;
      } catch (hcErr: any) {
        errors.push(`heic-convert: ${hcErr?.message || "decode failed"}`);
      }

      console.error("All HEIC conversion strategies failed:", errors.join(" | "));
      res.status(422).json({
        error: `Unable to decode HEIC/HEIF file (${errors.join("; ")})`,
      });
    } catch (err: any) {
      console.error("HEIC conversion error:", err);
      res.status(500).json({ error: err?.message || "Failed to convert image" });
    }
  });

  // API: Convert Camera RAW photo to high-res JPEG
  app.post("/api/convert-raw", upload.single("file"), async (req: any, res: any) => {
    try {
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: "No RAW file provided" });
        return;
      }

      // Try extracting embedded high-res JPEG candidates in resolution order
      const previewCandidates = extractAllEmbeddedJpegsFromBuffer(file.buffer);

      for (const previewBuffer of previewCandidates) {
        try {
          const processedJpeg = await sharp(previewBuffer)
            .rotate()
            .jpeg({ quality: 94 })
            .toBuffer();

          res.setHeader("Content-Type", "image/jpeg");
          res.send(processedJpeg);
          return;
        } catch {
          // Try next candidate
        }
      }

      // Direct Sharp decoding attempt (e.g. for DNG/TIFF-based RAW)
      try {
        const directJpeg = await sharp(file.buffer)
          .rotate()
          .jpeg({ quality: 94 })
          .toBuffer();

        res.setHeader("Content-Type", "image/jpeg");
        res.send(directJpeg);
        return;
      } catch (sharpDirectErr) {
        console.warn("Direct Sharp decode also failed for RAW:", sharpDirectErr);
      }

      res.status(422).json({
        error: "Unable to find a valid embedded preview JPEG inside this RAW file.",
      });
    } catch (err: any) {
      console.error("RAW conversion error:", err);
      res.status(500).json({ error: err.message || "Failed to convert RAW image" });
    }
  });

  // API: Hole Auto-Detection from PNG Buffer or Base64
  app.post("/api/detect-hole", async (req, res) => {
    try {
      const { imageBase64, alphaThreshold = 30 } = req.body;
      if (!imageBase64) {
        res.status(400).json({ error: "Missing imageBase64 string" });
        return;
      }

      const cleanBase64 = imageBase64.replace(/^data:image\/\w+;base64,/, "");
      const imageBuffer = Buffer.from(cleanBase64, "base64");

      // Extract raw RGBA metadata and raw pixel buffer
      const { data, info } = await sharp(imageBuffer)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const width = info.width;
      const height = info.height;
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      let transparentPixelCount = 0;

      // Scan alpha channel (every 4th byte is Alpha)
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const alphaIndex = (y * width + x) * 4 + 3;
          const alpha = data[alphaIndex];

          if (alpha < alphaThreshold) {
            transparentPixelCount++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      if (transparentPixelCount === 0 || maxX < minX || maxY < minY) {
        // Fallback to centered default hole (e.g. 80% inner box) if no clear transparency found
        const holeX = Math.round(width * 0.1);
        const holeY = Math.round(height * 0.1);
        const holeW = Math.round(width * 0.8);
        const holeH = Math.round(height * 0.8);

        res.json({
          detected: false,
          hole: { x: holeX, y: holeY, width: holeW, height: holeH },
          message: "No distinct transparent window found. Created centered cutout fallback.",
          dimensions: { width, height },
        });
        return;
      }

      const holeWidth = maxX - minX + 1;
      const holeHeight = maxY - minY + 1;

      res.json({
        detected: true,
        hole: {
          x: minX,
          y: minY,
          width: holeWidth,
          height: holeHeight,
        },
        dimensions: { width, height },
        transparentPixels: transparentPixelCount,
      });
    } catch (err: any) {
      console.error("Hole detection error:", err);
      res.status(500).json({ error: err.message || "Failed to detect hole" });
    }
  });

  // API: Server Batch Process Endpoint using Sharp (Processes uploaded files or base64 items)
  app.post("/api/process-batch", upload.fields([
    { name: "template", maxCount: 1 },
    { name: "photos", maxCount: 150 }
  ]), async (req: any, res: any) => {
    try {
      const templateFile = req.files?.template?.[0];
      const photoFiles = req.files?.photos || [];
      const settingsRaw = req.body.settings ? JSON.parse(req.body.settings) : {};

      if (!templateFile) {
        return res.status(400).json({ error: "Missing frame template PNG" });
      }

      if (photoFiles.length === 0) {
        return res.status(400).json({ error: "No photos provided in batch" });
      }

      const {
        hole = { x: 50, y: 50, width: 400, height: 400 },
        exposure = 0,
        contrast = 0,
        saturation = 0,
        sharpness = 0,
        temperature = 0,
      } = settingsRaw;

      const templateMeta = await sharp(templateFile.buffer).metadata();
      const frameW = templateMeta.width || 800;
      const frameH = templateMeta.height || 800;

      const zip = new JSZip();
      const zipFolder = zip.folder("framed_photos");

      // Process photos sequentially or in small concurrency chunks with Sharp
      for (let i = 0; i < photoFiles.length; i++) {
        const file = photoFiles[i];

        // 1. Process base photo
        let photoSharp = sharp(file.buffer);

        // Adjustments: Modulate brightness, saturation
        const brightnessFactor = 1 + (exposure / 100) * 0.5;
        const saturationFactor = 1 + (saturation / 100) * 0.8;

        photoSharp = photoSharp.modulate({
          brightness: Math.max(0.2, brightnessFactor),
          saturation: Math.max(0, saturationFactor),
        });

        // Contrast adjustment via linear tint/level or sharpen
        if (sharpness > 0) {
          const sigma = 0.5 + (sharpness / 100) * 2;
          photoSharp = photoSharp.sharpen({ sigma });
        }

        // Fit photo inside cutout window precisely using LANCZOS cover
        const croppedPhotoBuffer = await photoSharp
          .resize(Math.round(hole.width), Math.round(hole.height), {
            fit: "cover",
            position: "center",
            kernel: "lanczos3",
          })
          .toBuffer();

        // 2. Create blank composite canvas matching Frame dimensions
        // Layer 1: Cropped Photo placed at (hole.x, hole.y)
        // Layer 2: Frame Template overlay placed at (0, 0)
        const compositeBuffer = await sharp({
          create: {
            width: frameW,
            height: frameH,
            channels: 4,
            background: { r: 0, g: 0, b: 0, alpha: 0 },
          },
        })
          .composite([
            {
              input: croppedPhotoBuffer,
              left: Math.round(hole.x),
              top: Math.round(hole.y),
            },
            {
              input: templateFile.buffer,
              left: 0,
              top: 0,
            },
          ])
          .png()
          .toBuffer();

        const fileName = `framed_${i + 1}_${file.originalname.replace(/\.[^/.]+$/, "")}.png`;
        zipFolder?.file(fileName, compositeBuffer);
      }

      const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });

      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", 'attachment; filename="framed_photos.zip"');
      res.send(zipBuffer);
    } catch (err: any) {
      console.error("Batch processing error:", err);
      res.status(500).json({ error: err.message || "Failed to process batch" });
    }
  });

  // Vite middleware for dev or Static production
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`OSC AutoFraming Studio running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
