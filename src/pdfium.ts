// Main-thread side of the PDFium page renderer (see pdfium-worker.ts). Every call can fail; the
// viewer then draws the page with pdf.js as before, so PDFium only ever improves the picture.
import type { Source } from "./model";
import { uid } from "./model";

type Reply = { seq: number; ok: boolean; error?: string; pixels?: ArrayBuffer };

let worker: Worker | null = null;
let seq = 0;
const waiting = new Map<number, (r: Reply) => void>();
/** Source id -> opened in the worker (or failed, then pdf.js is used for it). */
const opened = new Map<string, Promise<boolean>>();

/** PDFium is on unless turned off for comparison: localStorage "laserpdf.renderer" = "pdfjs". */
export function pdfiumEnabled(): boolean {
  try {
    return localStorage.getItem("laserpdf.renderer") !== "pdfjs";
  } catch {
    return true;
  }
}

function call(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<Reply> {
  if (!worker) {
    worker = new Worker(new URL("./pdfium-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<Reply>) => {
      waiting.get(e.data.seq)?.(e.data);
      waiting.delete(e.data.seq);
    };
  }
  const n = ++seq;
  return new Promise((resolve) => {
    waiting.set(n, resolve);
    worker!.postMessage({ ...msg, seq: n }, transfer);
  });
}

/** What the renderer needs of a source: also used for the one-page copies with edited text removed. */
export type RenderSource = Pick<Source, "id" | "name" | "bytes" | "password">;

function ensureOpen(src: RenderSource): Promise<boolean> {
  let p = opened.get(src.id);
  if (!p) {
    const bytes = src.bytes.slice().buffer;
    p = call({ type: "open", id: src.id, bytes, password: src.password, fontBase: new URL("./fonts/", document.baseURI).href }, [bytes]).then((r) => {
      if (!r.ok) console.warn("PDFium could not open", src.name, r.error);
      return r.ok;
    });
    opened.set(src.id, p);
  }
  return p;
}

/**
 * Renders a page of a source into an exact-size RGBA bitmap, or returns null when PDFium cannot
 * (the caller then uses pdf.js). `rotation` is the page's displayed rotation in degrees, the
 * file's own /Rotate included.
 */
export async function renderPage(src: RenderSource, index: number, w: number, h: number, rotation: number): Promise<ImageData | null> {
  if (!pdfiumEnabled() || !(await ensureOpen(src))) return null;
  const r = await call({ type: "render", id: src.id, page: index, w, h, quarters: Math.round(rotation / 90) & 3 });
  if (!r.ok || !r.pixels) {
    if (r.error !== "missing-font") console.warn("PDFium render failed", r.error);
    return null;
  }
  return new ImageData(new Uint8ClampedArray(r.pixels), w, h);
}

/** A source for bytes that are not a document's own source (a page with edited text removed). */
export function tempSource(bytes: Uint8Array, name: string): RenderSource {
  return { id: uid("tmp"), name, bytes, password: undefined };
}

/** Closes the sources of a closed document; with nothing left open the worker ends and frees its memory. */
export async function closeSources(ids: Iterable<string>): Promise<void> {
  for (const id of ids) {
    if (!opened.has(id)) continue;
    opened.delete(id);
    await call({ type: "close", id });
  }
  if (!opened.size && worker && !waiting.size) {
    // WebAssembly memory never shrinks; a fresh worker next time gives it back.
    worker.terminate();
    worker = null;
  }
}
