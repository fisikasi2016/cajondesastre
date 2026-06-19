import type { MemoryItem } from './fileSystem';

export type MediaOrigin = 'camera' | 'whatsapp' | 'downloaded' | 'edited' | 'screenshot' | 'unknown';

export type MediaQuality = {
  label: 'Alta' | 'Media' | 'Baja' | 'Desconocida';
  reason: string;
};

export type MediaMetadata = {
  origin: MediaOrigin;
  originLabel: string;
  confidence: 'alta' | 'media' | 'baja';
  hints: string[];
  width?: number;
  height?: number;
  megapixels?: number;
  durationSeconds?: number;
  bitrateMbps?: number;
  cameraMake?: string;
  cameraModel?: string;
  software?: string;
  capturedAt?: string;
  modifiedAt: string;
  quality: MediaQuality;
};

type ExifData = {
  make?: string;
  model?: string;
  software?: string;
  dateTimeOriginal?: string;
  dateTimeDigitized?: string;
  dateTime?: string;
};

const textDecoder = new TextDecoder('ascii');

function extensionOf(name: string): string {
  return name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
}

function formatIsoFromExif(value?: string): string | undefined {
  if (!value) return undefined;
  const match = value.trim().match(/^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (!match) return value.trim();
  const [, year, month, day, hour, minute, second] = match;
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

function readAscii(view: DataView, offset: number, count: number): string {
  const bytes = new Uint8Array(view.buffer, view.byteOffset + offset, Math.max(count - 1, 0));
  return textDecoder.decode(bytes).replace(/\0/g, '').trim();
}

function readExifString(view: DataView, tiffStart: number, valueOffset: number, count: number, littleEndian: boolean): string {
  const actualOffset = count <= 4 ? valueOffset : tiffStart + valueOffset;
  if (actualOffset < 0 || actualOffset + count > view.byteLength) return '';
  return readAscii(view, actualOffset, count);
}

function parseIfd(view: DataView, tiffStart: number, ifdOffset: number, littleEndian: boolean, exif: ExifData): number | undefined {
  const start = tiffStart + ifdOffset;
  if (start < 0 || start + 2 > view.byteLength) return undefined;
  const entries = view.getUint16(start, littleEndian);

  for (let i = 0; i < entries; i += 1) {
    const entry = start + 2 + i * 12;
    if (entry + 12 > view.byteLength) break;

    const tag = view.getUint16(entry, littleEndian);
    const type = view.getUint16(entry + 2, littleEndian);
    const count = view.getUint32(entry + 4, littleEndian);
    const value = view.getUint32(entry + 8, littleEndian);
    if (type !== 2) {
      if (tag === 0x8769) return value;
      continue;
    }

    const text = readExifString(view, tiffStart, entry + 8, count, littleEndian);
    if (!text) continue;

    if (tag === 0x010f) exif.make = text;
    if (tag === 0x0110) exif.model = text;
    if (tag === 0x0131) exif.software = text;
    if (tag === 0x0132) exif.dateTime = text;
    if (tag === 0x9003) exif.dateTimeOriginal = text;
    if (tag === 0x9004) exif.dateTimeDigitized = text;
  }

  return undefined;
}

async function readJpegExif(file: File): Promise<ExifData> {
  const exif: ExifData = {};
  const buffer = await file.slice(0, Math.min(file.size, 512 * 1024)).arrayBuffer();
  const view = new DataView(buffer);
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return exif;

  let offset = 2;
  while (offset + 4 < view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break;
    const marker = view.getUint8(offset + 1);
    const length = view.getUint16(offset + 2, false);
    if (marker === 0xe1) {
      const header = readAscii(view, offset + 4, 6);
      if (!header.startsWith('Exif')) return exif;

      const tiffStart = offset + 10;
      const endian = readAscii(view, tiffStart, 2);
      const littleEndian = endian === 'II';
      if (!littleEndian && endian !== 'MM') return exif;

      const firstIfdOffset = view.getUint32(tiffStart + 4, littleEndian);
      const exifIfdOffset = parseIfd(view, tiffStart, firstIfdOffset, littleEndian, exif);
      if (exifIfdOffset) parseIfd(view, tiffStart, exifIfdOffset, littleEndian, exif);
      return exif;
    }
    offset += 2 + length;
  }

  return exif;
}

async function getImageDimensions(file: File): Promise<{ width?: number; height?: number }> {
  try {
    const bitmap = await createImageBitmap(file);
    const dimensions = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return dimensions;
  } catch {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        resolve({ width: img.naturalWidth, height: img.naturalHeight });
        URL.revokeObjectURL(url);
      };
      img.onerror = () => {
        resolve({});
        URL.revokeObjectURL(url);
      };
      img.src = url;
    });
  }
}

async function getVideoDimensions(file: File): Promise<{ width?: number; height?: number; durationSeconds?: number }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.onloadedmetadata = () => {
      resolve({ width: video.videoWidth, height: video.videoHeight, durationSeconds: Number.isFinite(video.duration) ? video.duration : undefined });
      URL.revokeObjectURL(url);
    };
    video.onerror = () => {
      resolve({});
      URL.revokeObjectURL(url);
    };
    video.src = url;
  });
}

function detectOrigin(item: MemoryItem, exif: ExifData): Pick<MediaMetadata, 'origin' | 'originLabel' | 'confidence' | 'hints'> {
  const namePath = `${item.path} ${item.name}`.toLowerCase();
  const software = (exif.software ?? '').toLowerCase();
  const hasCamera = Boolean(exif.make || exif.model || exif.dateTimeOriginal || exif.dateTimeDigitized);
  const hints: string[] = [];

  if (/whatsapp|wa\d+|img-\d{8}-wa\d+|vid-\d{8}-wa\d+/.test(namePath)) {
    hints.push('El nombre o la ruta contiene patrón típico de WhatsApp.');
    return { origin: 'whatsapp', originLabel: 'Probablemente WhatsApp', confidence: 'alta', hints };
  }

  if (/screenshot|screen shot|captura|pantallazo/.test(namePath)) {
    hints.push('El nombre parece una captura de pantalla.');
    return { origin: 'screenshot', originLabel: 'Probable captura', confidence: 'alta', hints };
  }

  if (/download|descarga|telegram|instagram|facebook|twitter|x-|tiktok/.test(namePath)) {
    hints.push('La ruta o el nombre sugiere descarga/red social.');
    return { origin: 'downloaded', originLabel: 'Probablemente descargado', confidence: 'media', hints };
  }

  if (/photoshop|lightroom|snapseed|canva|picsart|instagram/.test(software)) {
    hints.push(`El software EXIF indica edición: ${exif.software}.`);
    return { origin: 'edited', originLabel: 'Editada o exportada', confidence: 'media', hints };
  }

  if (hasCamera) {
    hints.push('Conserva metadatos de cámara/fecha de captura.');
    return { origin: 'camera', originLabel: 'Probablemente hecha con cámara/móvil', confidence: 'alta', hints };
  }

  hints.push('No hay EXIF suficiente o el archivo lo ha perdido al compartirse.');
  return { origin: 'unknown', originLabel: 'Origen no claro', confidence: 'baja', hints };
}

function assessQuality(kind: MemoryItem['kind'], width?: number, height?: number, size?: number, durationSeconds?: number): MediaQuality {
  if (!width || !height) return { label: 'Desconocida', reason: 'No se pudo leer la resolución.' };
  const pixels = width * height;
  const mp = pixels / 1_000_000;

  if (kind === 'video') {
    const bitrateMbps = durationSeconds && size ? (size * 8) / durationSeconds / 1_000_000 : undefined;
    if (height >= 1080 && (!bitrateMbps || bitrateMbps >= 5)) return { label: 'Alta', reason: 'Resolución Full HD o superior.' };
    if (height >= 720) return { label: 'Media', reason: 'Resolución HD aceptable.' };
    return { label: 'Baja', reason: 'Resolución inferior a HD.' };
  }

  if (mp >= 8) return { label: 'Alta', reason: 'Más de 8 megapíxeles.' };
  if (mp >= 2) return { label: 'Media', reason: 'Entre 2 y 8 megapíxeles.' };
  return { label: 'Baja', reason: 'Menos de 2 megapíxeles.' };
}

export async function getMediaMetadata(item: MemoryItem): Promise<MediaMetadata | null> {
  if (item.kind !== 'image' && item.kind !== 'video') return null;

  const file = await item.handle.getFile();
  const ext = extensionOf(file.name);
  const exif = item.kind === 'image' && ['jpg', 'jpeg'].includes(ext) ? await readJpegExif(file) : {};
  const dimensions: { width?: number; height?: number; durationSeconds?: number } = item.kind === 'image' ? await getImageDimensions(file) : await getVideoDimensions(file);
  const megapixels = dimensions.width && dimensions.height ? Number(((dimensions.width * dimensions.height) / 1_000_000).toFixed(1)) : undefined;
  const bitrateMbps = item.kind === 'video' && dimensions.durationSeconds ? Number(((file.size * 8) / dimensions.durationSeconds / 1_000_000).toFixed(1)) : undefined;
  const origin = detectOrigin(item, exif);

  return {
    ...origin,
    width: dimensions.width,
    height: dimensions.height,
    megapixels,
    durationSeconds: dimensions.durationSeconds,
    bitrateMbps,
    cameraMake: exif.make,
    cameraModel: exif.model,
    software: exif.software,
    capturedAt: formatIsoFromExif(exif.dateTimeOriginal ?? exif.dateTimeDigitized ?? exif.dateTime),
    modifiedAt: new Date(file.lastModified).toLocaleString(),
    quality: assessQuality(item.kind, dimensions.width, dimensions.height, file.size, dimensions.durationSeconds),
  };
}


export async function getChronologicalDate(item: MemoryItem): Promise<Date> {
  const file = await item.handle.getFile();
  const ext = extensionOf(file.name);

  if (item.kind === 'image' && ['jpg', 'jpeg'].includes(ext)) {
    try {
      const exif = await readJpegExif(file);
      const captured = formatIsoFromExif(exif.dateTimeOriginal ?? exif.dateTimeDigitized ?? exif.dateTime);
      if (captured) {
        const normalized = captured.replace(' ', 'T');
        const parsed = new Date(normalized);
        if (!Number.isNaN(parsed.getTime())) return parsed;
      }
    } catch {
      // Si el EXIF viene dañado o incompleto, usamos la fecha del archivo.
    }
  }

  return new Date(file.lastModified || item.lastModified || Date.now());
}

export function buildChronologicalFileName(originalName: string, date: Date): string {
  const pad = (value: number) => value.toString().padStart(2, '0');
  const stamp = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('-') + '_' + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('-');

  return `${stamp}_${originalName}`;
}

export function formatDuration(seconds?: number): string | undefined {
  if (!seconds) return undefined;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60).toString().padStart(2, '0');
  return `${mins}:${secs}`;
}
