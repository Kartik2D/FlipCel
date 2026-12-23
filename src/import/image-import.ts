import { hexToRgb } from "../color/spaces";
import { normalizeDocumentHex } from "../document/colors";

export const MAX_IMPORT_DIM = 1024;

export function isImageFile(file: File): boolean {
  // SVGs use the direct import path (no tracer).
  if (file.type === "image/svg+xml" || /\.svg$/i.test(file.name)) return false;
  if (file.type.startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name);
}

/** Native file picker for a single image. */
export function pickImageFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.style.display = "none";
    document.body.appendChild(input);

    const cleanup = () => input.remove();

    input.addEventListener("change", () => {
      const file = input.files?.[0] ?? null;
      cleanup();
      resolve(file);
    });
    input.addEventListener("cancel", () => {
      cleanup();
      resolve(null);
    });

    input.click();
  });
}

/** Decode an image file onto a canvas, capping the longest side at `maxDim`. */
export async function fileToTraceCanvas(
  file: File,
  maxDim = MAX_IMPORT_DIM,
): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(file);
  try {
    let { width, height } = bitmap;
    const longest = Math.max(width, height);
    if (longest > maxDim) {
      const scale = maxDim / longest;
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not get 2D context");
    ctx.drawImage(bitmap, 0, 0, width, height);
    return canvas;
  } finally {
    bitmap.close();
  }
}

export function canvasToImageData(canvas: HTMLCanvasElement): ImageData {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not get 2D context");
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

export function nearestDocumentColor(hex: string, palette: string[]): string {
  if (palette.length === 0) return normalizeDocumentHex(hex);
  const [r, g, b] = hexToRgb(normalizeDocumentHex(hex));
  let best = palette[0];
  let bestDist = Infinity;
  for (const candidate of palette) {
    const [cr, cg, cb] = hexToRgb(normalizeDocumentHex(candidate));
    const dist = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return normalizeDocumentHex(best);
}

