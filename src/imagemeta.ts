import exifr from 'exifr';

export interface ImageMeta {
  /** Capture time as `YYYY-MM-DDTHH:MM:SS`, in the camera's local time. */
  date: string | null;
  title: string | null;
  description: string | null;
  alt: string | null;
}

const EMPTY: ImageMeta = { date: null, title: null, description: null, alt: null };

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = text(item);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return text(obj.value ?? obj['x-default'] ?? Object.values(obj)[0]);
  }
  return null;
}

function captureDate(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
  }
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(value.trim());
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}`;
}

/** Reads the capture date, title and description embedded in an image. Returns empty values if there are none. */
export async function readImageMeta(file: string): Promise<ImageMeta> {
  try {
    const data = (await exifr.parse(file, {
      tiff: true,
      ifd0: {},
      exif: {},
      xmp: true,
      iptc: true,
      gps: false,
      interop: false,
      mergeOutput: false,
      reviveValues: false,
      translateValues: false,
    } as never)) as Record<string, Record<string, unknown> | undefined> | undefined;
    if (!data) return { ...EMPTY };
    // exifr puts each XMP namespace (dc, photoshop, Iptc4xmpCore) at the top level beside ifd0, exif and iptc.
    const pick = (segment: string, key: string): unknown => data[segment]?.[key];
    return {
      date: captureDate(pick('exif', 'DateTimeOriginal')) ?? captureDate(pick('exif', 'CreateDate')) ?? captureDate(pick('photoshop', 'DateCreated')) ?? captureDate(pick('xmp', 'CreateDate')),
      title: text(pick('dc', 'title')) ?? text(pick('iptc', 'ObjectName')) ?? text(pick('photoshop', 'Headline')),
      description: text(pick('dc', 'description')) ?? text(pick('iptc', 'Caption')) ?? text(pick('ifd0', 'ImageDescription')),
      alt: text(pick('Iptc4xmpCore', 'AltTextAccessibility')) ?? text(pick('xmp', 'AltTextAccessibility')),
    };
  } catch {
    return { ...EMPTY };
  }
}
