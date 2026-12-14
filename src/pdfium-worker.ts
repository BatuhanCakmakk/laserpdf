// Page rendering with PDFium (WebAssembly), the engine of Chrome, Edge and PDFgear. It draws text
// at the exact positions in the file, without the whole-pixel line rounding of the browser's canvas
// text that left dots on round letters at some zoom levels. pdf.js still provides the text layer,
// links, forms and editing; this worker only turns pages into pixels.
import { init, type WrappedPdfiumModule } from "@embedpdf/pdfium";
import wasmUrl from "@embedpdf/pdfium/pdfium.wasm?url";

type Req =
  | { type: "open"; id: string; bytes: ArrayBuffer; password?: string; fontBase: string }
  | { type: "render"; id: string; page: number; w: number; h: number; quarters: number }
  | { type: "close"; id: string };

// Fonts shipped with the app, used when a PDF names a font without embedding it (common in files
// from older software). They match the metrics of Arial, Times, Courier, Calibri and Cambria and
// cover Turkish and the other Latin, Greek and Cyrillic letters. CJK fonts are not loaded here: a
// page that needs one is drawn by pdf.js instead (see "missingFont").
const FAMILIES = ["Arimo", "Tinos", "Cousine", "Carlito", "Caladea"] as const;
const STYLES = ["Regular", "Bold", "Italic", "BoldItalic"] as const;
const CJK_CHARSETS = new Set([128, 129, 134, 136]);
const FF_FIXEDPITCH = 1;
const FF_ROMAN = 16;

let pdfium: Promise<WrappedPdfiumModule> | null = null;
/** The wasm memory; read it again after allocating, since growing the memory replaces it. */
const heap = (m: WrappedPdfiumModule) => (m.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;
let fonts: { name: string; bytes: Uint8Array }[] = [];
let missingFont = false;
const docs = new Map<string, { doc: number; buf: number }>();

function pickFont(weight: number, italic: boolean, charset: number, pitch: number, face: string): number {
  if (CJK_CHARSETS.has(charset)) {
    missingFont = true;
    return 0;
  }
  const f = face.toLowerCase();
  const family =
    /calibri/.test(f) ? "Carlito"
    : /cambria/.test(f) ? "Caladea"
    : /courier|mono|consol/.test(f) || pitch & FF_FIXEDPITCH ? "Cousine"
    : /times|roman|georgia|garamond|minion|book|palatino|serif/.test(f.replace("sans-serif", "")) || pitch & FF_ROMAN ? "Tinos"
    : "Arimo";
  const style = weight >= 600 ? (italic ? "BoldItalic" : "Bold") : italic ? "Italic" : "Regular";
  const i = fonts.findIndex((x) => x.name === `${family}-${style}`);
  return i >= 0 ? i + 1 : 0;
}

/** Hands PDFium the bundled fonts through its system font interface (FPDF_SYSFONTINFO, version 1). */
function installFonts(m: WrappedPdfiumModule): void {
  const P = m.pdfium;
  const fn = (f: (...a: number[]) => number | void, sig: string) => P.addFunction(f as (...a: number[]) => number, sig);
  const release = fn(() => {}, "vi");
  // The face names are passed as C strings, allocated once and kept for the life of the engine.
  const names = fonts.map((f) => {
    const p = P.wasmExports.malloc(f.name.length + 1);
    P.stringToUTF8(f.name, p, f.name.length + 1);
    return p;
  });
  const enumFonts = fn((_self, mapper) => {
    for (const p of names) m.FPDF_AddInstalledFont(mapper, p, 0);
  }, "vii");
  const mapFont = fn((_self, weight, italic, charset, pitch, face) => pickFont(weight, !!italic, charset, pitch, P.UTF8ToString(face)), "iiiiiiii");
  const getFont = fn((_self, face) => {
    const i = fonts.findIndex((x) => x.name === P.UTF8ToString(face));
    return i >= 0 ? i + 1 : 0;
  }, "iii");
  const getFontData = fn((_self, handle, table, buffer, size) => {
    const f = fonts[handle - 1];
    if (!f || table !== 0) return 0;
    if (buffer && size >= f.bytes.length) heap(m).set(f.bytes, buffer);
    return f.bytes.length;
  }, "iiiiii");
  const getFaceName = fn(() => 0, "iiiii");
  const getCharset = fn(() => 0, "iii");
  const deleteFont = fn(() => {}, "vii");
  const info = P.wasmExports.malloc(36);
  [1, release, enumFonts, mapFont, getFont, getFontData, getFaceName, getCharset, deleteFont].forEach((v, i) => P.setValue(info + i * 4, v, "i32"));
  m.FPDF_SetSystemFontInfo(info);
}

function engine(fontBase: string): Promise<WrappedPdfiumModule> {
  pdfium ??= (async () => {
    const [wasm, loaded] = await Promise.all([
      fetch(wasmUrl).then((r) => r.arrayBuffer()),
      Promise.all(
        FAMILIES.flatMap((fam) => STYLES.map((st) => `${fam}-${st}`)).map(async (name) => {
          const r = await fetch(fontBase + name + ".ttf");
          return r.ok ? { name, bytes: new Uint8Array(await r.arrayBuffer()) } : null;
        }),
      ),
    ]);
    fonts = loaded.filter((f) => f !== null) as { name: string; bytes: Uint8Array }[];
    const m = await init({ wasmBinary: wasm });
    m.PDFiumExt_Init();
    installFonts(m);
    return m;
  })();
  return pdfium;
}

const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10;
const FPDF_ANNOT_WIDGET = 20;
const FPDF_ANNOT_FLAG_HIDDEN = 1 << 1;

/** Draws a page turned `quarters` quarter turns in all (the page's own /Rotate included). */
function render(m: WrappedPdfiumModule, d: { doc: number }, index: number, w: number, h: number, quarters: number): ArrayBuffer {
  const page = m.FPDF_LoadPage(d.doc, index);
  if (!page) throw new Error(`page ${index} did not load (${m.FPDF_GetLastError()})`);
  try {
    // PDFium adds its rotate argument to the page's own rotation.
    const rotate = (((quarters - m.FPDFPage_GetRotation(page)) % 4) + 4) % 4;
    // Form fields are live HTML widgets drawn by the app: hide their appearances in this copy only.
    const n = m.FPDFPage_GetAnnotCount(page);
    for (let i = 0; i < n; i++) {
      const a = m.FPDFPage_GetAnnot(page, i);
      if (!a) continue;
      if (m.FPDFAnnot_GetSubtype(a) === FPDF_ANNOT_WIDGET) m.FPDFAnnot_SetFlags(a, m.FPDFAnnot_GetFlags(a) | FPDF_ANNOT_FLAG_HIDDEN);
      m.FPDFPage_CloseAnnot(a);
    }
    const bmp = m.FPDFBitmap_Create(w, h, 0);
    if (!bmp) throw new Error("bitmap");
    try {
      m.FPDFBitmap_FillRect(bmp, 0, 0, w, h, 0xffffffff);
      // Greyscale text (no FPDF_LCD_TEXT): subpixel text leaves coloured edges, as in LaserPDF 1.3.0.
      m.FPDF_RenderPageBitmap(bmp, page, 0, 0, w, h, rotate, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
      const buf = m.FPDFBitmap_GetBuffer(bmp);
      const stride = m.FPDFBitmap_GetStride(bmp);
      const out = new Uint8Array(w * h * 4);
      const mem = heap(m);
      if (stride === w * 4) out.set(mem.subarray(buf, buf + w * h * 4));
      else for (let y = 0; y < h; y++) out.set(mem.subarray(buf + y * stride, buf + y * stride + w * 4), y * w * 4);
      return out.buffer;
    } finally {
      m.FPDFBitmap_Destroy(bmp);
    }
  } finally {
    m.FPDF_ClosePage(page);
  }
}

self.onmessage = async (e: MessageEvent<Req & { seq: number }>) => {
  const req = e.data;
  try {
    if (req.type === "open") {
      const m = await engine(req.fontBase);
      const bytes = new Uint8Array(req.bytes);
      const buf = m.pdfium.wasmExports.malloc(bytes.length);
      heap(m).set(bytes, buf);
      // The buffer must stay allocated while the document is open.
      const doc = m.FPDF_LoadMemDocument(buf, bytes.length, req.password ?? "");
      if (!doc) {
        m.pdfium.wasmExports.free(buf);
        throw new Error(`document did not load (${m.FPDF_GetLastError()})`);
      }
      docs.set(req.id, { doc, buf });
      self.postMessage({ seq: req.seq, ok: true });
    } else if (req.type === "render") {
      const m = await pdfium!;
      const d = docs.get(req.id);
      if (!d) throw new Error("document not open");
      missingFont = false;
      const pixels = render(m, d, req.page, req.w, req.h, req.quarters);
      if (missingFont) self.postMessage({ seq: req.seq, ok: false, error: "missing-font" });
      else self.postMessage({ seq: req.seq, ok: true, pixels }, { transfer: [pixels] });
    } else if (req.type === "close") {
      const m = await pdfium;
      const d = docs.get(req.id);
      if (m && d) {
        m.FPDF_CloseDocument(d.doc);
        m.pdfium.wasmExports.free(d.buf);
      }
      docs.delete(req.id);
      self.postMessage({ seq: req.seq, ok: true });
    }
  } catch (err) {
    self.postMessage({ seq: req.seq, ok: false, error: String((err as Error)?.message ?? err) });
  }
};
