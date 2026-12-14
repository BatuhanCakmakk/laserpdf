// End-to-end smoke tests: starts the dev server, drives the app in Chromium
// and verifies the saved PDFs. Run with `npm test`.
// Set CHROMIUM_PATH to use a specific browser binary.
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import { PDFDocument, PDFName, PDFString, PDFHexString, StandardFonts, degrees, rgb } from "pdf-lib";
import { unzipSync, strFromU8 } from "fflate";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import fontkit from "@pdf-lib/fontkit";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "laserpdf-test-"));
let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? "  ✓" : "  ✗"} ${msg}`);
  if (!cond) failures++;
};

/** A JPEG with an EXIF block holding `orientation` and a marker string, as cameras write them. */
function withExif(jpeg, orientation, marker) {
  const tiff = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff, Buffer.from(marker, "latin1")]);
  const seg = Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
  return Buffer.concat([jpeg.subarray(0, 2), seg, jpeg.subarray(2)]);
}

/** A PDF from raw objects (for fonts pdf-lib does not write: non-embedded, with an encoding). */
function rawPdf(objects) {
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** Test pages for the PDFium renderer: body text, Turkish in a font that is not embedded, a form field, a note box and a rotated page. */
async function renderPdfs() {
  const text = await PDFDocument.create();
  text.registerFontkit(fontkit);
  const carlito = await text.embedFont(readFileSync("node_modules/@expo-google-fonts/carlito/400Regular/Carlito_400Regular.ttf"), { subset: true });
  const p = text.addPage([595, 842]);
  // Round letters on lines that start a fraction of a pixel apart: where pdf.js left dots on top of letters.
  let y = 800;
  for (const size of [9, 10, 10.5, 11, 12])
    for (let k = 0; k < 8; k++) {
      p.drawText("assessment of oceans, scenes and reasons", { x: 50, y: y + k / 12, size, font: carlito });
      y -= size * 1.9;
    }
  // A form field whose value pdf-lib also draws into the page; the app shows it as an HTML input instead.
  const form = text.getForm();
  const field = form.createTextField("name");
  field.setText("WWWWWWWWWW");
  field.addToPage(text.addPage([595, 842]), { x: 100, y: 600, width: 300, height: 40 });
  // A red square note without an appearance stream: the renderer has to draw it from /C.
  const p3 = text.addPage([595, 842]);
  const square = text.context.obj({ Type: "Annot", Subtype: "Square", Rect: [100, 500, 300, 700], C: [1, 0, 0], Border: [0, 0, 6], F: 4 });
  p3.node.set(PDFName.of("Annots"), text.context.obj([text.context.register(square)]));
  // A page turned by the file itself (/Rotate 90) with an arrow-like mark in one corner.
  const p4 = text.addPage([400, 600]);
  p4.drawRectangle({ x: 20, y: 500, width: 120, height: 80, color: rgb(0.1, 0.3, 0.8) });
  p4.setRotation(degrees(90));
  const turkish = rawPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    "<< /Length 41 >>\nstream\nBT /F1 24 Tf 10 40 Td (\x80\x81\x82\x83\x84\x85) Tj ET\nendstream",
    "<< /Type /Font /Subtype /TrueType /BaseFont /Arial /FirstChar 32 /LastChar 255 /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [128 /scedilla /gbreve /dotlessi /Scedilla /Gbreve /Idotaccent] >> /FontDescriptor 6 0 R >>",
    "<< /Type /FontDescriptor /FontName /Arial /Flags 32 /FontBBox [-665 -325 2000 1006] /ItalicAngle 0 /Ascent 905 /Descent -212 /CapHeight 716 /StemV 80 >>",
  ]);
  return { main: Buffer.from(await text.save()), turkish };
}

async function samplePdf(jpeg) {
  const doc = await PDFDocument.create();
  // Hidden information that cleaning removes.
  doc.setAuthor("Secret Author");
  doc.setCreator("Secret Writer");
  const xmp = doc.context.register(doc.context.stream("<x:xmpmeta>Secret XMP</x:xmpmeta>", { Type: "Metadata", Subtype: "XML" }));
  doc.catalog.set(PDFName.of("Metadata"), xmp);
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const fb = await doc.embedFont(StandardFonts.HelveticaBold);
  doc.registerFontkit(fontkit);
  // Metric twin of Calibri, standing in for a PDF made with Word.
  const carlito = await doc.embedFont(readFileSync("node_modules/@expo-google-fonts/carlito/400Regular/Carlito_400Regular.ttf"), { subset: true });
  for (let i = 1; i <= 4; i++) {
    const p = doc.addPage([595, 842]);
    p.drawText(`Sample page ${i}`, { x: 50, y: 780, size: 24, font: f });
    for (let j = 0; j < 10; j++) p.drawText(`Line ${j} on page ${i}`, { x: 50, y: 700 - j * 22, size: 12, font: f });
    if (i === 1) {
      // A table row: pdf.js reports the gaps between the cells as whitespace items.
      p.drawText("Lab-I", { x: 77, y: 400, size: 11, font: fb });
      p.drawText("19.10.2026", { x: 155, y: 400, size: 11, font: f });
      p.drawText("General problem", { x: 233, y: 400, size: 11, font: f });
      for (const x of [70, 148, 226, 500]) p.drawLine({ start: { x, y: 394 }, end: { x, y: 414 }, thickness: 1 });
      // "28th July" with a raised, smaller "th" between two runs on the main baseline.
      const date = "Effective Date: 28";
      const dx = 56 + f.widthOfTextAtSize(date, 11);
      p.drawText(date, { x: 56, y: 300, size: 11, font: f });
      p.drawText("th", { x: dx, y: 304, size: 7, font: f });
      p.drawText("July 2025", { x: dx + f.widthOfTextAtSize("th ", 7), y: 300, size: 11, font: f });
      p.drawText("Calibri paragraph", { x: 56, y: 260, size: 11, font: carlito });
      // Text across two background colours: a single-colour cover cannot hide it cleanly.
      p.drawRectangle({ x: 50, y: 210, width: 50, height: 25, color: rgb(0.95, 0.77, 0.88) });
      p.drawRectangle({ x: 100, y: 210, width: 200, height: 25, color: rgb(0.77, 0.83, 0.95) });
      p.drawText("Colour text here", { x: 60, y: 218, size: 11, font: f });
      // Links on "Line 8" (whited out in the test) and "Line 9".
      const link = (y, uri) =>
        doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: [50, y - 3, 140, y + 11], Border: [0, 0, 0], A: { S: "URI", URI: PDFString.of(uri) } }));
      p.node.set(PDFName.of("Annots"), doc.context.obj([link(524, "https://example.com/line8"), link(502, "https://example.com/line9")]));
    }
    if (i === 2) {
      // An image that a whiteout box cannot cut.
      const png = await doc.embedPng(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
      p.drawImage(png, { x: 50, y: 100, width: 100, height: 50 });
      // A photo with camera metadata and a comment by a named author.
      p.drawImage(await doc.embedJpg(new Uint8Array(withExif(jpeg, 1, "GPS-SECRET"))), { x: 300, y: 100, width: 40, height: 20 });
      p.node.set(PDFName.of("Annots"), doc.context.obj([doc.context.obj({ Type: "Annot", Subtype: "Text", Rect: [400, 400, 420, 420], T: PDFString.of("Alice Secret"), Contents: PDFString.of("note") })]));
      p.node.set(PDFName.of("PieceInfo"), doc.context.obj({ App: { Private: PDFString.of("Secret data") } }));
      // A table without borders: amounts in both conventions, codes, an identifier and a date.
      const cells = [
        ["Ürün", "Adet", "Tutar", "Kod"],
        ["Kalem", "12", "1.234,56", "0042"],
        ["Silgi", "3", "33,030.00", "3425202311155"],
        ["Defter", "7", "2,5", "12.10.2026"],
      ];
      cells.forEach((row, r) => row.forEach((c, k) => p.drawText(c, { x: [60, 160, 240, 340][k], y: 440 - r * 20, size: 11, font: r ? f : fb })));
    }
    if (i === 3) p.setRotation(degrees(90));
  }
  const path = join(dir, "sample.pdf");
  writeFileSync(path, await doc.save());
  return path;
}

async function pdfText(bytes) {
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const tc = await (await pdf.getPage(i)).getTextContent();
    pages.push(tc.items.map((it) => it.str).join(" "));
  }
  return pages;
}

/** Name of the font used for the text item containing `str` on the first page. */
async function fontOf(bytes, str) {
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes), fontExtraProperties: true }).promise;
  const pg = await pdf.getPage(1);
  await pg.getOperatorList();
  const item = (await pg.getTextContent()).items.find((it) => it.str.includes(str));
  return item ? (pg.commonObjs.get(item.fontName).name ?? "") : "";
}

const server = await createServer({ server: { port: 1430, strictPort: false }, logLevel: "error" });
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const page = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const requests = [];
page.on("request", (r) => requests.push(r.url()));

const exportBytes = () =>
  page.evaluate(async () => {
    const m = await import("/src/export.ts");
    return Array.from(await m.exportPdf(window.laserPdf.active));
  });

try {
  // A real JPEG, drawn by the browser: 40 x 20 px.
  const jpeg = Buffer.from(await page.evaluate(async () => {
    const c = new OffscreenCanvas(40, 20);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#c33";
    ctx.fillRect(0, 0, 40, 20);
    return Array.from(new Uint8Array(await (await c.convertToBlob({ type: "image/jpeg" })).arrayBuffer()));
  }));
  const sample = await samplePdf(jpeg);
  await page.goto(url);
  await page.waitForSelector(".welcome-action.primary");

  console.log("First-run tour");
  await page.waitForSelector(".modal-back.show .tour", { timeout: 5000 }).catch(() => {});
  check((await page.locator(".modal-back.show .tour").count()) === 1, "the first start shows the feature tour");
  check((await page.locator(".tour-dots span").count()) === 4, "the tour has four steps");
  const tourTexts = [];
  for (let i = 0; i < 4; i++) {
    tourTexts.push(await page.locator(".tour-step").textContent());
    if (i < 3) await page.locator(".modal-back.show .modal-foot .primary").click();
  }
  check(new Set(tourTexts).size === 4 && !tourTexts.some((x) => /\{|tour\d/.test(x)), "each step has its own filled-in text");
  check(tourTexts[0].includes("(E)") && tourTexts[1].includes("(W)") && /MCP/.test(tourTexts[3]), "the steps cover editing text, redaction and the local MCP server");
  check(!(await page.locator(".modal-back.show .modal-foot .btn:not(.primary)").isVisible()), "the last step has no Skip button");
  await page.locator(".modal-back.show .modal-foot .primary").click();
  await page.waitForSelector(".modal-back", { state: "detached", timeout: 3000 }).catch(() => {});
  check((await page.locator(".modal-back").count()) === 0 && (await page.evaluate(() => JSON.parse(localStorage.getItem("laserpdf.prefs")).tourDone === true)), "finishing the tour closes it and remembers that");
  await page.reload();
  await page.waitForSelector(".welcome-action.primary");
  await page.waitForTimeout(400);
  check((await page.locator(".tour").count()) === 0, "the tour is not shown on the next start");
  await page.evaluate(() => window.laserPdf.cmd("tour").run());
  await page.waitForSelector(".modal-back.show .tour");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".modal-back", { state: "detached", timeout: 3000 }).catch(() => {});
  check((await page.locator(".tour").count()) === 0, "the tour can be opened again from the commands and closed with Escape");

  console.log("Open");
  const fc = page.waitForEvent("filechooser");
  await page.click(".welcome-action.primary");
  await (await fc).setFiles(sample);
  await page.waitForSelector(".page-raster");
  check((await page.locator(".page").count()) === 4, "4 pages shown");
  await page.waitForSelector(".page .linkAnnotation a");
  const linksOnTop = await page.evaluate(() =>
    [...document.querySelectorAll(".page:first-child .linkAnnotation a")].map((a) => {
      const r = a.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === a;
    }),
  );
  check(linksOnTop.length === 2 && linksOnTop.every(Boolean), `links over text can be clicked, the first one on the page too (${linksOnTop})`);
  // The top of page 1 holds only black text. Subpixel (ClearType) smoothing would tint its edges.
  const tinted = await page.evaluate(() => {
    const c = document.querySelector(".page:first-child .page-raster");
    const h = Math.round(c.height * (842 - 560) / 842);
    const d = c.getContext("2d").getImageData(0, 0, c.width, h).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) > 40) n++;
    return n;
  });
  check(tinted === 0, `black text is drawn without coloured edges (${tinted} tinted pixels)`);
  const ribbon = () => page.evaluate(() => {
    const tb = document.querySelector(".toolbar");
    return {
      fits: [...tb.querySelectorAll(".tb-row")].every((r) => r.scrollWidth <= r.clientWidth + 1),
      compact: tb.classList.contains("compact"),
      labels: Array.from(tb.querySelectorAll(".ribbon .tb-label"), (e) => e.textContent),
    };
  });
  const tabs = await page.$$eval(".rb-tab", (b) => b.map((x) => x.dataset.tab));
  check(tabs.join() === "home,comment,edit,pages,tools,view", `the toolbar has six tabs (${tabs})`);
  const crowded = [];
  for (const tab of tabs) {
    await page.click(`.rb-tab[data-tab="${tab}"]`);
    const r = await ribbon();
    if (!r.fits || r.compact || r.labels.length < 6) crowded.push(tab);
  }
  check(!crowded.length, `every tab's tools fit the window with their names (${crowded})`);
  await page.click('.rb-tab[data-tab="tools"]');
  const toolNames = (await ribbon()).labels;
  check(toolNames.includes("OCR") && toolNames.some((x) => /^(Table|Tablo)$/.test(x)), `text recognition and table export are on the Tools tab (${toolNames.join(", ")})`);
  await page.click('.rb-tab[data-tab="home"]');
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.waitForTimeout(300);
  check((await ribbon()).fits, "the toolbar still fits a narrow window");
  await page.setViewportSize({ width: 1300, height: 1000 });
  await page.waitForTimeout(300);

  console.log("Add text");
  const p1 = await page.locator(".page").first().boundingBox();
  await page.keyboard.press("t");
  await page.mouse.click(p1.x + 300, p1.y + 120);
  await page.keyboard.type("Merhaba Dünya ğüşıöçİ");
  await page.keyboard.press("Escape");
  check(await page.evaluate(() => window.laserPdf.active.objects.some((o) => o.text === "Merhaba Dünya ğüşıöçİ")), "text object created");

  console.log("Undo/redo");
  await page.keyboard.press("Control+z");
  check(await page.evaluate(() => window.laserPdf.active.objects.length === 0), "undo removes text in one step");
  await page.keyboard.press("Control+y");
  check(await page.evaluate(() => window.laserPdf.active.objects.length === 1), "redo restores text");

  console.log("Shapes and highlight");
  await page.keyboard.press("r");
  await page.mouse.move(p1.x + 60, p1.y + 500);
  await page.mouse.down();
  await page.mouse.move(p1.x + 300, p1.y + 600, { steps: 4 });
  await page.mouse.up();
  const shapeW = () => page.evaluate(() => window.laserPdf.active.objects.find((o) => o.type === "shape").w);
  const w0 = await shapeW();
  const hb = await page.locator(".handle.h-se").boundingBox();
  await page.mouse.move(hb.x + 5, hb.y + 5);
  await page.mouse.down();
  await page.mouse.move(hb.x + 105, hb.y + 55, { steps: 5 });
  await page.mouse.up();
  const scale = await page.evaluate(() => window.laserPdf.viewer.scale);
  check(Math.abs((await shapeW()) - w0 - 100 / scale) < 2, "resize handle follows the whole drag");
  await page.keyboard.press("Escape");
  await page.keyboard.press("m");
  const lineY = p1.y + (842 - 700 - 4) * (p1.height / 842);
  await page.mouse.move(p1.x + 40, lineY);
  await page.mouse.down();
  await page.mouse.move(p1.x + 250, lineY, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const types = await page.evaluate(() => window.laserPdf.active.objects.map((o) => o.type));
  check(types.includes("shape") && types.includes("mark"), "rectangle and highlight created");

  console.log("Edit existing text");
  await page.keyboard.press("e");
  await page.waitForSelector(".hit");
  await page.locator(".page").first().locator(".hit").first().click();
  await page.waitForTimeout(200);
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Edited title");
  await page.keyboard.press("Escape");
  check(await page.evaluate(() => window.laserPdf.active.objects.some((o) => o.type === "shape" && o.cover)), "cover added for edited text");
  // Clicking the edited text with the same tool edits it again.
  await page.keyboard.press("e");
  await page.waitForSelector(".hit");
  const titleId = await page.evaluate(() => window.laserPdf.active.objects.find((o) => o.text === "Edited title").id);
  await page.locator(`.obj-layer .obj[data-id="${titleId}"]`).click();
  await page.waitForTimeout(200);
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await page.keyboard.press("Escape");
  check(await page.evaluate((id) => window.laserPdf.active.obj(id)?.text === "Edited title!", titleId), "edited text can be edited again");

  console.log("Edit text in a table cell");
  await page.keyboard.press("e");
  await page.waitForSelector(".hit");
  // Click inside "Lab-I" (page coordinates x 80, baseline 842 - 400).
  await page.mouse.click(p1.x + 80 * (p1.width / 595), p1.y + (842 - 400 - 4) * (p1.height / 842));
  await page.waitForTimeout(200);
  // Inspect the text while it is being edited: left unchanged, it is removed again on Escape.
  const cell = await page.evaluate(() => window.laserPdf.active.objects.filter((o) => o.type === "text").at(-1));
  await page.keyboard.press("Escape");
  check(cell?.text === "Lab-I", `only the clicked cell is edited (got ${JSON.stringify(cell?.text)})`);
  check(cell?.bold === true, "bold text stays bold");
  // Helvetica-Bold "Lab-I" at 11 pt is 26.3 pt wide; the box adds 2 pt padding on each side.
  check(Math.abs(cell?.w - 4 - 26.3) < 1, `edited text keeps the original width (got ${cell?.w?.toFixed(1)})`);

  console.log("Unchanged edit");
  const objCount = () => page.evaluate(() => window.laserPdf.active.objects.length);
  const before = await objCount();
  await page.keyboard.press("e");
  await page.waitForSelector(".hit");
  const hitCount = await page.locator(".page").first().locator(".hit").count();
  // Click inside "Line 5 on page 1" (x 60, baseline 842 - 590) and leave it unchanged.
  await page.mouse.click(p1.x + 60 * (p1.width / 595), p1.y + (842 - 590 - 4) * (p1.height / 842));
  await page.waitForTimeout(200);
  await page.keyboard.press("Escape");
  check((await objCount()) === before, "leaving a text unchanged adds nothing to the page");
  await page.keyboard.press("e");
  await page.waitForSelector(".hit");
  check((await page.locator(".page").first().locator(".hit").count()) === hitCount, "the text can be edited again");
  await page.keyboard.press("v");

  console.log("Superscript");
  const lineRuns = await page.evaluate(async () => {
    const m = await import("/src/engine.ts");
    const src = [...window.laserPdf.active.sources.values()][0];
    const items = await m.getTextItems(await src.pdf.getPage(1));
    return items.map((it) => it.str).filter((s) => /Effective|July|^th$/.test(s));
  });
  check(lineRuns.includes("Effective Date: 28") && lineRuns.includes("th"), `runs are not merged across a superscript (${JSON.stringify(lineRuns)})`);

  console.log("Calibri text");
  await page.keyboard.press("e");
  await page.waitForSelector(".hit");
  await page.mouse.click(p1.x + 70 * (p1.width / 595), p1.y + (842 - 260 - 4) * (p1.height / 842));
  await page.waitForTimeout(200);
  await page.keyboard.press("End");
  await page.keyboard.type(" Şğ fi");
  await page.keyboard.press("Escape");
  const calibri = await page.evaluate(() => window.laserPdf.active.objects.filter((o) => o.type === "text").at(-1));
  check(calibri?.text === "Calibri paragraph Şğ fi" && calibri?.font === "carlito", `Calibri text is edited with its metric twin (got ${calibri?.font})`);

  console.log("Text on a coloured background");
  await page.keyboard.press("e");
  await page.waitForSelector(".hit");
  // The line is near the bottom of the window: scroll it into view first.
  await page.evaluate(() => (window.laserPdf.viewer.el.scrollTop += 300));
  await page.waitForTimeout(200);
  const p1s = await page.locator(".page").first().boundingBox();
  await page.mouse.click(p1s.x + 70 * (p1s.width / 595), p1s.y + (842 - 218 - 4) * (p1s.height / 842));
  await page.waitForTimeout(200);
  await page.keyboard.press("Control+a");
  await page.keyboard.type("C");
  await page.keyboard.press("Escape");
  await page.evaluate(() => (window.laserPdf.viewer.el.scrollTop = 0));
  // The editor shows the page without the original text instead of drawing covers over it.
  await page.waitForFunction(() => document.querySelector(".page").querySelectorAll(".obj.cover").length === 0, null, { timeout: 5000 }).catch(() => {});
  const drawnCovers = await page.evaluate(() => document.querySelector(".page").querySelectorAll(".obj.cover").length);
  const allCovers = await page.evaluate(() => window.laserPdf.active.objects.filter((o) => o.cover && o.page === window.laserPdf.active.pages[0].id).length);
  check(allCovers >= 3 && drawnCovers === 0, `edited texts are removed from the page, not covered (${drawnCovers} of ${allCovers} covers drawn)`);

  console.log("Whiteout");
  // Cover the words "Line 8" (x 50, baseline 842 - 524) with a whiteout box.
  const pw = await page.locator(".page").first().boundingBox();
  const ks = pw.width / 595;
  await page.keyboard.press("w");
  await page.mouse.move(pw.x + 45 * ks, pw.y + 302 * ks);
  await page.mouse.down();
  await page.mouse.move(pw.x + 86 * ks, pw.y + 322 * ks, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.press("v");
  const wo = await page.evaluate(() => window.laserPdf.active.objects.filter((o) => o.type === "shape" && !o.cover).map((o) => ({ ...o })));
  check(wo.some((o) => o.redact), `whiteout box created ${JSON.stringify(wo.map((o) => [o.x, o.y, o.w, o.h, o.redact]))}`);
  await page.waitForFunction(() => {
    const t = document.querySelector(".page .textLayer")?.textContent ?? "";
    return t.includes("Line 9") && !t.includes("Line 8");
  }, null, { timeout: 5000 }).catch(() => {});
  const layer8 = await page.evaluate(() => document.querySelector(".page .textLayer")?.textContent ?? "");
  check(!layer8.includes("Line 8") && layer8.includes("Line 9"), "text under a whiteout box cannot be selected");

  console.log("Table to Excel");
  // The table row on page 1 (between rules at x 70, 148, 226, 500), selected with the table tool.
  const pt = await page.locator(".page").first().boundingBox();
  const kt = pt.width / 595;
  await page.evaluate(async () => (await import("/src/state.ts")).editor.setTool("table"));
  await page.mouse.move(pt.x + 60 * kt, pt.y + 424 * kt);
  await page.mouse.down();
  await page.mouse.move(pt.x + 520 * kt, pt.y + 452 * kt, { steps: 4 });
  await page.mouse.up();
  await page.waitForSelector(".modal .table-preview", { timeout: 5000 });
  const previewCells = await page.locator(".modal .table-preview td").allTextContents();
  check(JSON.stringify(previewCells) === JSON.stringify(["Lab-I", "19.10.2026", "General problem"]), `the table tool previews the cells between the rules (${JSON.stringify(previewCells)})`);
  await page.locator(".modal-foot .btn").first().click();
  await page.waitForSelector(".modal-back", { state: "detached" });
  const sheet = await page.evaluate(async () => {
    const { buildTable, pageRules, xlsx } = await import("/src/table.ts");
    const m = await import("/src/engine.ts");
    const doc = window.laserPdf.active;
    const ref = doc.pages[1];
    const src = doc.sources.get(ref.src);
    const rows = buildTable(await m.getTextItems(await src.pdf.getPage(ref.index + 1)), { x: 40, y: 380, w: 410, h: 95 }, await pageRules(src, ref));
    return { rows, bytes: Array.from(xlsx(rows, "Sayfa 2")) };
  });
  check(JSON.stringify(sheet.rows.map((r) => r.map((c) => c.text))) === JSON.stringify([["Ürün", "Adet", "Tutar", "Kod"], ["Kalem", "12", "1.234,56", "0042"], ["Silgi", "3", "33,030.00", "3425202311155"], ["Defter", "7", "2,5", "12.10.2026"]]), "a table without borders is split into rows and columns");
  const zip = unzipSync(new Uint8Array(sheet.bytes));
  const sx = strFromU8(zip["xl/worksheets/sheet1.xml"]);
  check(["[Content_Types].xml", "xl/workbook.xml", "xl/styles.xml"].every((f) => zip[f]) && /<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">Ürün<\/t>/.test(sx), "the workbook is a valid .xlsx with a bold header");
  check(/<c r="C2"><v>1234.56<\/v>/.test(sx) && /<c r="C3"><v>33030<\/v>/.test(sx) && /<c r="C4"><v>2.5<\/v>/.test(sx) && /<c r="B2"><v>12<\/v>/.test(sx), "amounts in either convention become numbers");
  check([">0042<", ">3425202311155<", ">12.10.2026<"].every((v) => sx.includes(v)), "codes, long identifiers and dates stay text");

  console.log("Fallback font");
  await page.keyboard.press("t");
  await page.mouse.click(p1.x + 300, p1.y + 200);
  await page.keyboard.type("Georgian ა");
  await page.keyboard.press("Escape");

  console.log("Page operations");
  await page.locator(".thumb").nth(1).click();
  await page.click(".side-foot .tool-btn >> nth=1");
  check(await page.evaluate(() => window.laserPdf.active.pages[1].rot === 90), "page 2 rotated right");
  await page.locator(".thumb").nth(3).click({ button: "right" });
  await page.click(".menu-item.danger");
  check(await page.evaluate(() => window.laserPdf.active.pages.length === 3), "page deleted");

  console.log("Save");
  const bytes = await exportBytes();
  const out = await PDFDocument.load(new Uint8Array(bytes));
  check(out.getPageCount() === 3, "saved PDF has 3 pages");
  check(out.getPage(1).getRotation().angle === 90, "rotation saved");
  const text = await pdfText(bytes);
  check(text[0].includes("Merhaba Dünya ğüşıöçİ"), "added Turkish text is extractable");
  check(text[0].includes("Edited title"), "edited text saved");
  check((await fontOf(bytes, "ა")).includes("DejaVu"), "character missing from the main font is saved with the fallback font");
  check((await fontOf(bytes, "Calibri paragraph")).includes("Carlito"), "Calibri text is saved with Carlito");
  check(!text[0].includes("Sample page 1") && !text[0].includes("Colour text here"), "the original of edited text is removed from the saved page");
  check(text[0].includes("Line 5 on page 1") && text[0].includes("19.10.2026"), "other text on the page is kept");
  check(!text[0].includes("Line 8") && text[0].split("on page 1").length - 1 === 10, "text under a whiteout box is removed from the file, the rest of its line is kept");
  const links = (await (await (await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise).getPage(1)).getAnnotations()).map((a) => a.url);
  check(JSON.stringify(links) === JSON.stringify(["https://example.com/line9"]), `a link under a whiteout box is removed (${JSON.stringify(links)})`);

  console.log("Document information");
  const outInfo = PDFDocument.load(new Uint8Array(bytes), { updateMetadata: false });
  check((await outInfo).getAuthor() === "Secret Author" && (await outInfo).getProducer() === "LaserPDF", "document information is kept on a normal save");
  const props = await page.evaluate(async () => {
    const { propertiesDialog } = await import("/src/dialogs.ts");
    const done = propertiesDialog(window.laserPdf.active);
    while (!document.querySelector(".modal .check input")) await new Promise((r) => setTimeout(r, 50));
    const shown = document.querySelector(".modal .info-grid").textContent;
    document.querySelector(".modal .check input").click();
    const emptied = [...document.querySelectorAll(".modal .form-grid input")].every((i) => !i.value);
    document.querySelector(".modal .btn.primary").click();
    await done;
    return { shown, emptied, meta: window.laserPdf.active.meta };
  });
  check(props.shown.includes("Secret Writer"), "properties show the program that created the file");
  check(props.emptied && props.meta.clean === true && !props.meta.author, "choosing to clean empties the fields and is remembered");
  const cleanBytes = Buffer.from(await exportBytes());
  const cleaned = await PDFDocument.load(cleanBytes, { updateMetadata: false });
  const p2 = cleaned.getPage(1).node;
  const note = p2.lookup(PDFName.of("Annots")).asArray().map((r) => cleaned.context.lookup(r)).find((a) => a.get(PDFName.of("Subtype")) === PDFName.of("Text"));
  check(!cleaned.getAuthor() && !cleaned.getCreator() && !cleaned.getProducer() && !cleaned.getCreationDate() && !cleaned.getModificationDate(), "cleaning removes author, programs and dates");
  check(!cleaned.catalog.get(PDFName.of("Metadata")) && !p2.get(PDFName.of("PieceInfo")) && !cleaned.context.trailerInfo.ID, "cleaning removes XMP metadata, private application data and the file ID");
  check(note && !note.get(PDFName.of("T")) && note.get(PDFName.of("Contents")), "cleaning removes comment authors but keeps comments");
  check(bytes.length && Buffer.from(bytes).includes("GPS-SECRET") && !cleanBytes.includes("GPS-SECRET"), "cleaning removes photo metadata from the file's images");
  check((await pdfText(cleanBytes))[0].includes("Line 5 on page 1"), "the cleaned file still has its content");
  await page.evaluate(() => (window.laserPdf.active.meta = { title: "", author: "", subject: "", keywords: "" }));

  console.log("Inserted photos");
  const photos = await page.evaluate(async (b64) => {
    const { imageAsset } = await import("/src/pages.ts");
    const bytes = (o) => Uint8Array.from(atob(o), (c) => c.charCodeAt(0));
    const plain = await imageAsset(bytes(b64[0]));
    const turned = await imageAsset(bytes(b64[1]));
    const has = (a) => new TextDecoder("latin1").decode(a.bytes).includes("GPS-SECRET");
    // Pixel size stored in the JPEG frame header (SOF0).
    const sof = (b) => {
      for (let i = 2; i < b.length; ) {
        if (b[i + 1] === 0xc0 || b[i + 1] === 0xc2) return [(b[i + 7] << 8) | b[i + 8], (b[i + 5] << 8) | b[i + 6]];
        i += 2 + ((b[i + 2] << 8) | b[i + 3]);
      }
      return null;
    };
    return { plainSecret: has(plain), turnedSecret: has(turned), turned: [turned.width, turned.height], turnedSof: sof(turned.bytes) };
  }, [withExif(jpeg, 1, "GPS-SECRET").toString("base64"), withExif(jpeg, 6, "GPS-SECRET").toString("base64")]);
  check(!photos.plainSecret && !photos.turnedSecret, "inserted photos lose their camera and location data");
  check(JSON.stringify(photos.turned) === "[20,40]" && JSON.stringify(photos.turnedSof) === "[20,40]", `a rotated photo is stored upright (${JSON.stringify(photos)})`);

  console.log("Whiteout over an image");
  const unsafe = await page.evaluate(async () => {
    const m = await import("/src/export.ts");
    const doc = window.laserPdf.active;
    const base = { type: "shape", shape: "rect", rot: 0, opacity: 1, stroke: null, fill: "#ffffff", width: 1, redact: true };
    // Over the image on page 2, and over plain text on page 3.
    doc.objects.push({ ...base, id: "wo-img", page: doc.pages[1].id, x: 40, y: 680, w: 130, h: 80 });
    doc.objects.push({ ...base, id: "wo-txt", page: doc.pages[2].id, x: 45, y: 302, w: 41, h: 20 });
    const unsafePages = [];
    await m.exportPdf(doc, { unsafePages });
    return unsafePages.map((id) => doc.pages.findIndex((p) => p.id === id));
  });
  check(JSON.stringify(unsafe) === "[1]", `a whiteout over an image is reported, one over text is not (${JSON.stringify(unsafe)})`);
  void page.evaluate(() => window.laserPdf.save());
  await page.waitForSelector(".modal .btn.primary");
  check((await page.locator(".modal-foot .btn").count()) === 3, "saving offers to flatten pages whose whiteout covers an image");
  await page.locator(".modal-foot .btn").first().click();
  await page.evaluate(() => {
    const doc = window.laserPdf.active;
    doc.objects = doc.objects.filter((o) => !o.id.startsWith("wo-"));
  });
  // Where the old text was, the saved page shows both background colours, not a single-colour box.
  const bg = await page.evaluate(async (bytes) => {
    const { pdfjs } = await import("/src/engine.ts");
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
    const pg = await pdf.getPage(1);
    const vp = pg.getViewport({ scale: 2 });
    const c = document.createElement("canvas");
    c.width = vp.width;
    c.height = vp.height;
    const ctx = c.getContext("2d");
    await pg.render({ canvas: c, canvasContext: ctx, viewport: vp }).promise;
    const at = (x, y) => Array.from(ctx.getImageData(x * 2, (842 - y) * 2, 1, 1).data.slice(0, 3));
    return [at(90, 222), at(130, 222)];
  }, bytes);
  check(bg[0][0] > 230 && bg[0][2] < 235 && bg[1][2] > 230 && bg[1][0] < 205, `edited text on a coloured background leaves no box (${JSON.stringify(bg)})`);
  // A broken font subset leaves most letters blank: compare the ink of the saved text with the same text drawn by the browser.
  const ink = await page.evaluate(async ({ bytes, o }) => {
    const { pdfjs } = await import("/src/engine.ts");
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
    const pg = await pdf.getPage(1);
    const k = 3;
    const c = document.createElement("canvas");
    const vp = pg.getViewport({ scale: k });
    c.width = vp.width;
    c.height = vp.height;
    await pg.render({ canvas: c, canvasContext: c.getContext("2d"), viewport: vp, background: "#fff" }).promise;
    const dark = (ctx, w, h) => {
      const d = ctx.getImageData(0, 0, w, h).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 384) n++;
      return n;
    };
    const w = Math.ceil(o.w * k), h = Math.ceil(o.h * k);
    const crop = document.createElement("canvas");
    crop.width = w;
    crop.height = h;
    crop.getContext("2d").drawImage(c, -o.x * k, -o.y * k);
    const ref = document.createElement("canvas");
    ref.width = w;
    ref.height = h;
    const rc = ref.getContext("2d");
    rc.fillStyle = "#fff";
    rc.fillRect(0, 0, w, h);
    rc.fillStyle = "#000";
    rc.font = `${o.size * k}px 'PS Carlito'`;
    rc.textBaseline = "middle";
    rc.fillText(o.text, 2 * k, h / 2);
    return dark(crop.getContext("2d"), w, h) / dark(rc, w, h);
  }, { bytes, o: calibri });
  check(ink > 0.8 && ink < 1.25, `Calibri text is drawn completely in the saved PDF (ink ratio ${ink.toFixed(2)})`);

  console.log("Search");
  await page.keyboard.press("Control+f");
  await page.keyboard.type("Line 3");
  await page.waitForFunction(() => /\d+ \/ \d+/.test(document.querySelector(".search-count")?.textContent ?? ""));
  check((await page.locator(".search-hit").count()) > 0, "search highlights shown");
  const searchCount = async (q) => {
    await page.fill(".search-input", q);
    await page.waitForTimeout(600);
    return page.locator(".search-hit").count();
  };
  check((await searchCount("Edited title")) === 1, "search finds edited text");
  check((await searchCount("Sample page 1")) === 0, "search no longer finds the replaced original text");
  await searchCount("Line 8");
  check(/\/ 2$/.test(await page.locator(".search-count").textContent()), "search skips text under a whiteout box (Line 8 only on pages 2 and 3)");
  await page.keyboard.press("v");
  await page.waitForFunction(() => document.querySelector(".page .textLayer")?.textContent.includes("Line 3"), null, { timeout: 5000 }).catch(() => {});
  const layerText = await page.evaluate(() => document.querySelector(".page .textLayer")?.textContent ?? "");
  check(layerText.includes("Line 3") && !layerText.includes("Sample page 1"), "replaced original text cannot be selected");
  await page.keyboard.press("Escape");

  console.log("Sharp rendering");
  // At a zoom where the page width is fractional, the bitmap must still map 1:1 to screen pixels.
  await page.evaluate(() => {
    window.laserPdf.viewer.fit = null;
    // 595 pt x 1.7915 = 1065.94 px: a width that rounds and floors differently.
    window.laserPdf.viewer.setScale(1.7915);
  });
  await page.waitForFunction(() => {
    const c = document.querySelector(".page-raster");
    // Wait for the re-render at the new zoom.
    return c && Math.abs(c.width - c.getBoundingClientRect().width * devicePixelRatio) < 3;
  });
  const fitsPixels = await page.evaluate(() => {
    const c = document.querySelector(".page-raster");
    const r = c.getBoundingClientRect();
    return [c.width, c.height, Math.round(r.width * devicePixelRatio), Math.round(r.height * devicePixelRatio)];
  });
  check(fitsPixels[0] === fitsPixels[2] && fitsPixels[1] === fitsPixels[3], `page bitmap is not stretched (${fitsPixels.join(", ")})`);

  console.log("Saved state");
  // A fresh copy of the sample in its own tab.
  const openSample = () => page.evaluate(async (bytes) => {
    await window.laserPdf.openFiles([{ name: "fresh.pdf", path: null, bytes: new Uint8Array(bytes) }]);
    return window.laserPdf.active.pages.map((p) => p.id);
  }, Array.from(readFileSync(sample)));
  const fresh = await openSample();
  await page.waitForTimeout(300);
  const dirty = () => page.evaluate(() => ({ doc: window.laserPdf.active.dirty, button: !!document.querySelector(".toolbar button.attention") }));
  check(!(await dirty()).doc, "an opened file has nothing to save");
  await page.evaluate((id) => {
    const doc = window.laserPdf.active;
    doc.change("objects", () => doc.objects.push({ id: "o-undo", page: id, type: "shape", shape: "rect", x: 100, y: 100, w: 50, h: 50, rot: 0, opacity: 1, stroke: "#ff0000", fill: null, width: 2 }));
  }, fresh[0]);
  check((await dirty()).doc, "a change makes it unsaved");
  await page.keyboard.press("Control+z");
  const undone = await dirty();
  check(!undone.doc && !undone.button, "undoing every change leaves nothing to save");
  await page.keyboard.press("Control+y");
  check((await dirty()).doc, "redoing it makes it unsaved again");

  console.log("Crop");
  const modalPrimary = async () => {
    await page.waitForSelector(".modal-back.show .modal-foot .primary");
    await page.locator(".modal-back.show .modal-foot .primary").click();
    await page.waitForTimeout(250);
  };
  void page.evaluate((id) => window.laserPdf.cropPages(window.laserPdf.active.page(id), { x: 50, y: 50, w: 300, h: 400 }), fresh[0]);
  await page.waitForSelector(".modal-back.show");
  check(/hidden|gizlenir/i.test(await page.locator(".modal-back.show .modal").textContent()), "the crop dialog says hidden content stays in the file");
  await modalPrimary();
  await page.waitForFunction(() => window.laserPdf.active.pages[0].w === 300);
  const cropped = await page.evaluate(() => {
    const doc = window.laserPdf.active;
    return { p: doc.pages[0], other: doc.pages[1], obj: doc.obj("o-undo"), srcs: new Set(doc.pages.map((p) => p.src)).size };
  });
  check(cropped.p.h === 400 && cropped.p.vx === 50 && cropped.p.vy === 392, `the page shows the selected area (${cropped.p.vx}, ${cropped.p.vy}, ${cropped.p.w} × ${cropped.p.h})`);
  check(cropped.other.w === 595 && cropped.srcs === 1, "other pages keep their size and stay in the same document");
  check(cropped.obj.x === 50 && cropped.obj.y === 50, "objects stay where they were on the page");
  const croppedFile = await PDFDocument.load(Uint8Array.from(await exportBytes()));
  const cb = croppedFile.getPage(0).getCropBox();
  check(cb.x === 50 && cb.y === 392 && cb.width === 300 && cb.height === 400 && croppedFile.getPage(1).getCropBox().width === 595, "the saved file has the crop box");
  check(/Line 0 on page 1/.test((await pdfText(Uint8Array.from(await exportBytes())))[0]), "cropping keeps the page's text");
  await page.keyboard.press("Control+z");
  check(await page.evaluate(() => window.laserPdf.active.pages[0].w === 595 && window.laserPdf.active.obj("o-undo").x === 100), "undo restores the page and the object");

  console.log("Links and bookmarks");
  await page.evaluate((ids) => {
    const doc = window.laserPdf.active;
    doc.change("objects", () =>
      doc.objects.push(
        { id: "l-web", page: ids[0], type: "link", url: "https://example.org/x", x: 60, y: 60, w: 120, h: 20, rot: 0, opacity: 1 },
        { id: "l-page", page: ids[0], type: "link", dest: ids[2], x: 60, y: 100, w: 120, h: 20, rot: 0, opacity: 1 },
      ),
    );
  }, fresh);
  // A link drawn with the tool asks for its target.
  await page.evaluate(() => window.laserPdf.setTool("link"));
  const lp = await page.locator(".page").first().boundingBox();
  await page.mouse.move(lp.x + 300, lp.y + 300);
  await page.mouse.down();
  await page.mouse.move(lp.x + 420, lp.y + 330, { steps: 4 });
  await page.mouse.up();
  await page.waitForSelector(".modal-back.show .link-dialog");
  await page.keyboard.type("not a url");
  await page.locator(".modal-back.show .modal-foot .primary").click();
  check(await page.locator(".modal-back.show input.invalid").count() === 1, "an address that cannot work keeps the link dialog open");
  await page.locator(".modal-back.show input.invalid").fill("laserpdf.example");
  await modalPrimary();
  check(await page.evaluate(() => window.laserPdf.active.objects.some((o) => o.type === "link" && o.url === "https://laserpdf.example")), "a link drawn with the tool gets the typed address");
  // Bookmarks: added from the sidebar, then nested and renamed through the model.
  await page.locator(".side-tab").nth(1).click();
  await page.locator(".outline-add").click();
  await page.waitForSelector(".modal-back.show input");
  await page.locator(".modal-back.show input").fill("Başlangıç");
  await modalPrimary();
  check((await page.locator(".outline-item").count()) === 1, "an added bookmark is listed");
  await page.evaluate((ids) => {
    const doc = window.laserPdf.active;
    doc.change("meta", () => doc.outline[0].items.push({ id: "bm-x", title: "Üçüncü sayfa", page: ids[2], top: null, items: [] }));
  }, fresh);
  const linked = Uint8Array.from(await exportBytes());
  const lpdf = await pdfjs.getDocument({ data: linked.slice() }).promise;
  const annots = await (await lpdf.getPage(1)).getAnnotations();
  const destPage = async (d) => lpdf.getPageIndex(Array.isArray(d) ? d[0] : (await lpdf.getDestination(d))[0]);
  const pageLink = annots.find((a) => a.subtype === "Link" && a.dest);
  check(annots.some((a) => a.url === "https://example.org/x") && annots.some((a) => /^https:\/\/laserpdf\.example\/?$/.test(a.url ?? "")), `web links are in the saved file (${JSON.stringify(annots.map((a) => a.url ?? a.unsafeUrl ?? a.dest))})`);
  check(pageLink && (await destPage(pageLink.dest)) === 2, "a page link goes to its page");
  const outline = await lpdf.getOutline();
  check(outline?.length === 1 && outline[0].title === "Başlangıç" && outline[0].items[0]?.title === "Üçüncü sayfa", `bookmarks are saved with their nesting (${JSON.stringify(outline?.map((o) => o.title))})`);
  check(outline && (await destPage(outline[0].dest)) === 0 && (await destPage(outline[0].items[0].dest)) === 2, "bookmarks go to their pages");
  // Deleting the third page drops the bookmark and the link to it.
  await page.evaluate((id) => {
    const doc = window.laserPdf.active;
    doc.change("pages", () => (doc.pages = doc.pages.filter((p) => p.id !== id)));
  }, fresh[2]);
  const pruned = await pdfjs.getDocument({ data: Uint8Array.from(await exportBytes()) }).promise;
  const prunedOutline = await pruned.getOutline();
  check(prunedOutline?.length === 1 && prunedOutline[0].items.length === 0 && !(await (await pruned.getPage(1)).getAnnotations()).some((a) => a.dest), "bookmarks and links to a deleted page are left out");

  // Bookmarks are reordered and nested by dragging.
  await page.evaluate(() => {
    const doc = window.laserPdf.active;
    const p = doc.pages[0].id;
    doc.change("meta", () => (doc.outline = ["A", "B", "C"].map((t) => ({ id: `bm-${t}`, title: t, page: p, top: null, items: [] }))));
  });
  await page.waitForFunction(() => document.querySelectorAll(".outline-item").length === 3);
  const tree = () => page.evaluate(() => JSON.stringify(window.laserPdf.active.outline.map((n) => [n.title, n.items.map((m) => m.title)])));
  const dragBm = async (from, to, where, cancel = false) => {
    const a = await page.locator(`.outline-item[data-id="bm-${from}"]`).boundingBox();
    const b = await page.locator(`.outline-item[data-id="bm-${to}"]`).boundingBox();
    const y = where === "before" ? b.y + 2 : where === "after" ? b.y + b.height - 2 : b.y + b.height / 2;
    await page.mouse.move(a.x + 20, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + 20, a.y + a.height / 2 + 10, { steps: 3 });
    await page.mouse.move(b.x + 20, y, { steps: 6 });
    if (cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
    await page.waitForTimeout(100);
  };
  await dragBm("C", "A", "before");
  check((await tree()) === JSON.stringify([["C", []], ["A", []], ["B", []]]), `dropping on the top edge of a bookmark moves it above (${await tree()})`);
  await dragBm("B", "C", "inside");
  check((await tree()) === JSON.stringify([["C", ["B"]], ["A", []]]), `dropping on the middle of a bookmark puts it inside (${await tree()})`);
  await dragBm("A", "C", "inside", true);
  check((await tree()) === JSON.stringify([["C", ["B"]], ["A", []]]), "Escape cancels a bookmark drag");
  await page.keyboard.press("Control+z");
  check((await tree()) === JSON.stringify([["C", []], ["A", []], ["B", []]]), `a bookmark move can be undone (${await tree()})`);
  await page.locator(".side-tab").nth(0).click();

  console.log("Notes panel");
  {
    // A file with annotations made in another app: a highlight and a sticky note, each with an author.
    const ad = await PDFDocument.create();
    const ap = ad.addPage([595, 842]);
    ad.addPage([595, 842]);
    const annot = (d) => ad.context.register(ad.context.obj(d));
    ap.node.set(PDFName.of("Annots"), ad.context.obj([
      annot({ Type: "Annot", Subtype: "Highlight", Rect: [100, 700, 300, 720], QuadPoints: [100, 720, 300, 720, 100, 700, 300, 700], C: [1, 0.9, 0], Contents: PDFHexString.fromText("Önemli kısım"), T: PDFHexString.fromText("Ayşe") }),
      annot({ Type: "Annot", Subtype: "Text", Rect: [400, 80, 420, 100], Contents: PDFHexString.fromText("Sayfa sonu notu"), T: PDFHexString.fromText("Mehmet") }),
      annot({ Type: "Annot", Subtype: "Link", Rect: [100, 600, 200, 620], A: { S: "URI", URI: PDFString.of("https://example.org") } }),
    ]));
    const annotBytes = await ad.save();
    await page.evaluate(async (b) => { await window.laserPdf.openFiles([{ name: "annotated.pdf", bytes: new Uint8Array(b) }]); }, Array.from(annotBytes));
    await page.waitForTimeout(300);
    await page.locator(".side-tab").nth(2).click();
    await page.waitForSelector(".annot-item.from-file", { timeout: 5000 }).catch(() => {});
    const fileItems = await page.locator(".annot-item.from-file").evaluateAll((els) => els.map((e) => e.textContent));
    check(fileItems.length === 2, `annotations already in the file are listed, without links (${fileItems.length})`);
    check(fileItems.some((t) => t.includes("Önemli kısım") && t.includes("Ayşe")) && fileItems.some((t) => t.includes("Sayfa sonu notu") && t.includes("Mehmet")), `they show their text and author (${JSON.stringify(fileItems)})`);
    await page.evaluate(() => window.laserPdf.viewer.scrollToPage(1));
    await page.waitForTimeout(200);
    await page.locator(".annot-item.from-file", { hasText: "Önemli" }).click();
    await page.waitForTimeout(150);
    const flash = await page.evaluate(() => {
      const f = document.querySelector(".annot-flash");
      const v = window.laserPdf.viewer;
      return { shown: !!f, page: v.currentIndex, inPage: !!f?.closest('.page[data-page="' + window.laserPdf.active.pages[0].id + '"]') };
    });
    check(flash.shown && flash.inPage && flash.page === 0, `clicking one goes to it and outlines it on its page (${JSON.stringify(flash)})`);
    // The app's own annotations can be deleted from the list.
    await page.evaluate(() => {
      const doc = window.laserPdf.active;
      doc.change("objects", () => doc.objects.push({ id: "o-panel-note", page: doc.pages[1].id, type: "note", text: "Kendi notum", color: "#ffd60a", x: 50, y: 50, w: 24, h: 24, rot: 0, opacity: 1 }));
    });
    await page.locator(".annot-item:not(.from-file)", { hasText: "Kendi notum" }).click({ button: "right" });
    await page.locator(".menu .menu-item.danger").click();
    check(!(await page.evaluate(() => window.laserPdf.active.objects.some((o) => o.id === "o-panel-note"))), "an own annotation can be deleted from the list's menu");
    check((await page.locator(".annot-item.from-file").count()) === 2, "the file's annotations stay listed after a change");
    await page.locator(".side-tab").nth(0).click();
    // Closed without the unsaved-changes question: the note was added and deleted by the test.
    await page.evaluate(() => { window.laserPdf.active.markSaved(); return window.laserPdf.closeDoc(window.laserPdf.active); });
  }

  console.log("Stamps");
  await page.click('.rb-tab[data-tab="home"]');
  await page.locator(".toolbar button", { hasText: /Stamp|Damga/ }).first().click();
  const stampMenu = await page.locator(".menu").textContent();
  check(/\d{1,2}:\d{2}/.test(stampMenu) && /name|İsimli/i.test(stampMenu), "the stamp menu has date-and-time and named stamps");
  await page.keyboard.press("Escape");

  console.log("Reading mode");
  await page.locator(".viewer").click({ position: { x: 5, y: 5 } });
  await page.evaluate(() => window.laserPdf.viewer.scrollToPage(0));
  await page.keyboard.press("Control+h");
  check(await page.evaluate(() => document.getElementById("app").classList.contains("reading") && getComputedStyle(document.querySelector(".toolbar")).display === "none" && getComputedStyle(document.querySelector(".reading-bar")).display === "flex"), "Ctrl+H hides the toolbars and shows the reading bar");
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => window.laserPdf.viewer.currentIndex === 1, null, { timeout: 5000 });
  check(/^2 \/ \d+$/.test(await page.locator(".reading-page").textContent()), "the arrow keys turn pages and the bar shows the page");
  await page.keyboard.press("t");
  check(await page.evaluate(() => document.querySelector(".stage").dataset.tool === "select"), "tool keys do nothing while reading");
  await page.keyboard.press("Escape");
  check(await page.evaluate(() => !document.getElementById("app").classList.contains("reading")), "Esc leaves reading mode");

  console.log("Booklet");
  const unbound = await page.evaluate(() => ({ pages: window.laserPdf.active.pages.map((p) => p.id), objects: window.laserPdf.active.objects.length }));
  void page.evaluate(() => window.laserPdf.makeBooklet());
  await modalPrimary();
  await page.waitForFunction((n) => window.laserPdf.active.pages.length !== n, unbound.pages.length, { timeout: 10000 });
  const booklet = Uint8Array.from(await exportBytes());
  const bdoc = await PDFDocument.load(booklet);
  const bsize = bdoc.getPage(0).getSize();
  check(bdoc.getPageCount() === 2 && Math.round(bsize.width) === 842 && Math.round(bsize.height) === 595, `3 pages make one A4 sheet, both sides (${bdoc.getPageCount()} pages, ${Math.round(bsize.width)} × ${Math.round(bsize.height)})`);
  // Pages 1, 2 and 4 are left. Outside of the sheet: [blank | 1]; inside: [2 | 4].
  const halves = await (async () => {
    const pdf = await pdfjs.getDocument({ data: booklet.slice() }).promise;
    const out = [];
    for (let i = 1; i <= 2; i++) {
      const items = (await (await pdf.getPage(i)).getTextContent()).items.filter((it) => /^Line 0 on page \d/.test(it.str));
      out.push(items.map((it) => `${it.transform[4] < 421 ? "L" : "R"}${it.str.at(-1)}`).sort().join(" "));
    }
    return out;
  })();
  check(halves[0] === "R1" && halves[1] === "L2 R4", `pages sit in booklet order (${JSON.stringify(halves)})`);
  check(await page.evaluate(() => window.laserPdf.active.dirty && window.laserPdf.active.canUndo && !window.laserPdf.active.objects.length), "the booklet replaces the pages of the document");
  await page.evaluate(() => window.laserPdf.undo());
  const rebound = await page.evaluate(() => ({ pages: window.laserPdf.active.pages.map((p) => p.id), objects: window.laserPdf.active.objects.length }));
  check(JSON.stringify(rebound) === JSON.stringify(unbound), "undo brings back the pages and annotations from before the booklet");

  console.log("Two pages side by side");
  const tops = () => page.evaluate(() => Array.from(document.querySelectorAll(".page"), (p) => p.offsetTop));
  await page.locator(".viewer").click({ position: { x: 5, y: 5 } });
  await page.evaluate(() => window.laserPdf.viewer.scrollToPage(0));
  await page.click('.statusbar [data-cmd="layoutDouble"]');
  let t3 = await tops();
  check(t3[0] === t3[1] && t3[2] > t3[1], `pages 1 and 2 sit side by side (${t3})`);
  await page.keyboard.press("PageDown");
  await page.waitForFunction(() => window.laserPdf.viewer.currentIndex === 2, null, { timeout: 3000 }).catch(() => {});
  check((await page.evaluate(() => window.laserPdf.viewer.currentIndex)) === 2, "Page Down moves to the next pair of pages");
  await page.click('.statusbar [data-cmd="layoutCover"]');
  t3 = await tops();
  check(t3[1] > t3[0] && t3[1] === t3[2], `with a cover, page 1 is alone and pages 2 and 3 are a pair (${t3})`);
  await page.click('.statusbar [data-cmd="layoutSingle"]');
  t3 = await tops();
  check(t3[1] > t3[0] && t3[2] > t3[1], "single pages are below each other again");

  console.log("Zoom field");
  const zoomScale = () => page.evaluate(() => window.laserPdf.viewer.scale);
  const typeZoom = async (text) => {
    await page.fill(".statusbar .zoom-input", text);
    await page.press(".statusbar .zoom-input", "Enter");
    await page.waitForTimeout(100);
  };
  await page.evaluate(() => window.laserPdf.viewer.setFit("width"));
  await typeZoom("137");
  check(Math.abs((await zoomScale()) - 1.37) < 1e-6, "typing 137 in the zoom field zooms to 137%");
  check((await page.evaluate(() => window.laserPdf.viewer.fit)) === null, "a typed zoom turns off fit to width");
  check((await page.inputValue(".statusbar .zoom-input")) === "137%", "the zoom field shows 137% after Enter");
  await typeZoom("62,5%");
  check(Math.abs((await zoomScale()) - 0.625) < 1e-6, "the zoom field accepts a decimal comma and a % sign");
  await typeZoom("9999");
  check(Math.abs((await zoomScale()) - 8) < 1e-6 && (await page.inputValue(".statusbar .zoom-input")) === "800%", "a zoom above the range stops at 800%");
  await typeZoom("3");
  check(Math.abs((await zoomScale()) - 0.1) < 1e-6, "a zoom below the range stops at 10%");
  await typeZoom("abc");
  check(Math.abs((await zoomScale()) - 0.1) < 1e-6 && (await page.inputValue(".statusbar .zoom-input")) === "10%", "text that is not a number leaves the zoom as it was");
  await page.fill(".statusbar .zoom-input", "250");
  await page.press(".statusbar .zoom-input", "Escape");
  check(Math.abs((await zoomScale()) - 0.1) < 1e-6 && (await page.inputValue(".statusbar .zoom-input")) === "10%", "Escape puts the current zoom back without applying");
  await page.click(".statusbar .zoom-input");
  await page.keyboard.press("ArrowUp");
  check(Math.abs((await zoomScale()) - 0.15) < 1e-6, "the up arrow in the zoom field steps to the next zoom");
  await page.keyboard.press("Escape");
  await page.click(".statusbar .zoom-menu-btn");
  await page.locator(".menu .menu-item", { hasText: "150%" }).click();
  check(Math.abs((await zoomScale()) - 1.5) < 1e-6, "the arrow next to the zoom field still offers the presets");
  await page.evaluate(() => window.laserPdf.viewer.zoomTo(1));

  console.log("Alignment guides");
  {
    await page.evaluate(() => {
      const v = window.laserPdf.viewer;
      v.zoomTo(1);
      v.scrollToPage(0);
      window.laserPdf.setTool("select");
      const doc = window.laserPdf.active;
      const p = doc.pages[0].id;
      const box = (id, x, y, w, h) => ({ id, page: p, type: "shape", shape: "rect", x, y, w, h, rot: 0, opacity: 1, stroke: "#2563eb", fill: null, width: 2 });
      doc.change("objects", () => doc.objects.push(box("snap-a", 100, 100, 100, 50), box("snap-b", 300, 300, 80, 40)));
    });
    await page.waitForTimeout(200);
    const objB = () => page.evaluate(() => { const o = window.laserPdf.active.obj("snap-b"); return { x: o.x, y: o.y, w: o.w }; });
    const dragBy = async (sel, dx, alt = false) => {
      const b = await page.locator(sel).boundingBox();
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      if (alt) await page.keyboard.down("Alt");
      await page.mouse.move(x + dx / 2, y, { steps: 3 });
      await page.mouse.move(x + dx, y, { steps: 3 });
      const guides = await page.locator(".snap-guide").count();
      await page.mouse.up();
      if (alt) await page.keyboard.up("Alt");
      await page.waitForTimeout(80);
      return guides;
    };
    // Moving B so its left edge comes 3 px from A's left edge.
    let g = await dragBy('.viewer .obj[data-id="snap-b"]', -197);
    let b = await objB();
    check(Math.abs(b.x - 100) < 1e-6 && g > 0, `a moved object snaps to another object's edge and shows a guide (x=${b.x.toFixed(2)}, ${g} guides)`);
    check(Math.abs(b.y - 300) < 1e-6, "the other axis stays where it was dragged");
    check((await page.locator(".snap-guide").count()) === 0, "the guide goes away when the drag ends");
    await page.keyboard.press("Control+z");
    g = await dragBy('.viewer .obj[data-id="snap-b"]', -197, true);
    b = await objB();
    check(Math.abs(b.x - 103) < 0.6 && g === 0, `holding Alt places it freely (x=${b.x.toFixed(2)})`);
    await page.keyboard.press("Control+z");
    // Resizing: B's right edge (380) dragged to 398 snaps to... nothing; dragged near A's right after moving under it.
    await page.evaluate(() => { const doc = window.laserPdf.active; doc.change("objects", () => Object.assign(doc.obj("snap-b"), { x: 100, y: 300, w: 80 })); window.laserPdf.select?.("snap-b"); });
    await page.locator('.viewer .obj[data-id="snap-b"]').click();
    g = await dragBy('.viewer .obj[data-id="snap-b"] .handle.h-e', 17);
    b = await objB();
    check(Math.abs(b.w - 100) < 1e-6 && Math.abs(b.x - 100) < 1e-6, `a resized edge snaps too (width ${b.w.toFixed(2)})`);
    await page.evaluate(() => { const doc = window.laserPdf.active; doc.change("objects", () => (doc.objects = doc.objects.filter((o) => !o.id.startsWith("snap-")))); });
  }

  console.log("Pinch zoom");
  {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    const vb = await page.locator(".viewer").boundingBox();
    const cx = vb.x + vb.width / 2;
    const cy = vb.y + vb.height / 2;
    const touch = (type, pts) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
    await touch("touchStart", [[cx - 50, cy], [cx + 50, cy]]);
    for (const d of [70, 90, 100]) {
      await touch("touchMove", [[cx - d, cy], [cx + d, cy]]);
      await page.waitForTimeout(40);
    }
    await touch("touchEnd", []);
    await page.waitForTimeout(100);
    check(Math.abs((await zoomScale()) - 2) < 0.02, `spreading two fingers zooms in (to ${Math.round((await zoomScale()) * 100)}%)`);
    await touch("touchStart", [[cx - 100, cy], [cx + 100, cy]]);
    await touch("touchMove", [[cx - 50, cy], [cx + 50, cy]]);
    await page.waitForTimeout(60);
    await touch("touchEnd", []);
    await page.waitForTimeout(100);
    check(Math.abs((await zoomScale()) - 1) < 0.02, `pinching zooms out again (to ${Math.round((await zoomScale()) * 100)}%)`);
    // A stroke started by one finger is dropped when a second finger turns it into a pinch.
    const inks = () => page.evaluate(() => window.laserPdf.active.objects.filter((o) => o.type === "ink").length);
    await page.evaluate(() => window.laserPdf.setTool("draw"));
    const before = await inks();
    await touch("touchStart", [[cx - 40, cy]]);
    for (let i = 1; i <= 4; i++) await touch("touchMove", [[cx - 40 + i * 15, cy + i * 5]]);
    await touch("touchEnd", []);
    await page.waitForTimeout(150);
    check((await inks()) === before + 1, "one finger still draws with the pen");
    await page.evaluate(() => window.laserPdf.setTool("draw"));
    const inks0 = await inks();
    await touch("touchStart", [[cx - 40, cy]]);
    await touch("touchMove", [[cx - 30, cy + 10]]);
    await touch("touchStart", [[cx - 30, cy + 10], [cx + 60, cy]]);
    await touch("touchMove", [[cx - 50, cy + 10], [cx + 80, cy]]);
    await page.waitForTimeout(60);
    await touch("touchEnd", []);
    await page.waitForTimeout(150);
    check((await inks()) === inks0, "a pinch does not leave a half-drawn stroke");
    // An object dragged by one finger goes back where it was when a second finger starts a pinch.
    await page.evaluate(() => {
      window.laserPdf.setTool("select");
      window.laserPdf.viewer.zoomTo(1);
      const doc = window.laserPdf.active;
      const p = doc.pages[window.laserPdf.viewer.currentIndex].id;
      doc.change("objects", () => doc.objects.push({ id: "pinch-box", page: p, type: "shape", shape: "rect", x: 150, y: 150, w: 120, h: 80, rot: 0, opacity: 1, stroke: "#2563eb", fill: "#cfe8ff", width: 2 }));
    });
    await page.waitForTimeout(150);
    const pb = await page.locator('.viewer .obj[data-id="pinch-box"]').boundingBox();
    const px = pb.x + pb.width / 2;
    const py = pb.y + pb.height / 2;
    // A tap selects it; a selected object can then be dragged with one finger.
    await touch("touchStart", [[px, py]]);
    await touch("touchEnd", []);
    await page.waitForTimeout(80);
    await touch("touchStart", [[px, py]]);
    await touch("touchMove", [[px + 20, py + 10]]);
    await touch("touchMove", [[px + 40, py + 20]]);
    await page.waitForTimeout(60);
    const dragging = await page.evaluate(() => window.laserPdf.active.obj("pinch-box").x);
    check(dragging > 155, `a selected object can be dragged with one finger (x ${dragging.toFixed(1)})`);
    await touch("touchMove", [[px + 20, py + 10]]);
    await touch("touchMove", [[px + 40, py + 20]]);
    await touch("touchStart", [[px + 40, py + 20], [px + 160, py + 20]]);
    await touch("touchMove", [[px + 30, py + 20], [px + 170, py + 20]]);
    await page.waitForTimeout(60);
    await touch("touchEnd", []);
    await page.waitForTimeout(150);
    const pbox = await page.evaluate(() => { const o = window.laserPdf.active.obj("pinch-box"); return [o.x, o.y]; });
    check(pbox[0] === 150 && pbox[1] === 150, `a pinch puts an object being dragged back in place (${pbox})`);
    await page.evaluate(() => { const doc = window.laserPdf.active; doc.change("objects", () => (doc.objects = doc.objects.filter((o) => o.id !== "pinch-box"))); });
    await page.evaluate(() => { window.laserPdf.setTool("select"); window.laserPdf.viewer.zoomTo(1); });
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await cdp.detach();
  }

  console.log("Shortcuts dialog");
  await page.evaluate(() => window.laserPdf.cmd("shortcuts").run());
  const sc = await page.evaluate(() => ({
    groups: document.querySelectorAll(".modal .sc-group").length,
    labels: [...document.querySelectorAll(".modal .sc-group span")].map((e) => e.textContent),
    tools: document.querySelectorAll(".modal .sc-tool").length,
    keys: [...document.querySelectorAll(".modal .sc-group kbd")].map((e) => e.textContent),
  }));
  check(sc.groups === 5, `shortcuts are grouped (${sc.groups} groups)`);
  check(sc.tools === 15, `all 15 tools are listed (${sc.tools})`);
  check(["U", "K", "I", "V", "N"].every((k) => sc.keys.includes(k)), "every tool key is listed on its own row, including U, K and I");
  check(!sc.labels.some((l) => /^(tb|sc)_/.test(l)), "every shortcut has a translated label");
  check(sc.keys.some((k) => k.includes("Tab")) && sc.keys.some((k) => k.endsWith("+X")), "switching tabs and cut are listed");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".modal-back", { state: "detached", timeout: 3000 }).catch(() => {});
  check((await page.locator(".modal-back").count()) === 0, "Escape closes the shortcuts dialog");

  console.log("Back and forward");
  await page.evaluate(() => window.laserPdf.viewer.scrollToPage(0));
  await page.fill(".page-input", "3");
  await page.press(".page-input", "Enter");
  await page.waitForFunction(() => window.laserPdf.viewer.currentIndex === 2, null, { timeout: 3000 });
  check(!(await page.locator('.statusbar [data-cmd="goBack"]').isDisabled()), "going to a page number can be undone with Back");
  await page.keyboard.press("Alt+ArrowLeft");
  await page.waitForFunction(() => window.laserPdf.viewer.currentIndex === 0, null, { timeout: 3000 }).catch(() => {});
  check((await page.evaluate(() => window.laserPdf.viewer.currentIndex)) === 0, "Alt+Left goes back to page 1");
  await page.keyboard.press("Alt+ArrowRight");
  await page.waitForFunction(() => window.laserPdf.viewer.currentIndex === 2, null, { timeout: 3000 }).catch(() => {});
  check((await page.evaluate(() => window.laserPdf.viewer.currentIndex)) === 2, "Alt+Right goes forward to page 3 again");

  console.log("Reopening where a file was left");
  const openWithPath = () => page.evaluate(async (bytes) => {
    await window.laserPdf.openFiles([{ name: "resume.pdf", path: "C:\\docs\\resume.pdf", bytes: new Uint8Array(bytes) }]);
  }, Array.from(readFileSync(sample)));
  await openWithPath();
  await page.waitForTimeout(200);
  await page.evaluate(() => window.laserPdf.viewer.zoomTo(1.37));
  await page.evaluate(() => window.laserPdf.viewer.scrollToPage(2));
  await page.evaluate(() => window.laserPdf.closeDoc(window.laserPdf.active));
  await openWithPath();
  await page.waitForTimeout(300);
  const resumed = await page.evaluate(() => ({ i: window.laserPdf.viewer.currentIndex, name: window.laserPdf.active.name, scale: window.laserPdf.viewer.scale, fit: window.laserPdf.viewer.fit }));
  check(resumed.name === "resume.pdf" && resumed.i === 2, `a file opens again at the page it was left on (page ${resumed.i + 1})`);
  check(Math.abs(resumed.scale - 1.37) < 1e-6 && resumed.fit === null, `and at the zoom it was left at (${Math.round(resumed.scale * 100)}%)`);
  check(/3/.test(await page.locator(".toast").last().textContent()), "and says which page that is");
  await page.evaluate(() => window.laserPdf.closeDoc(window.laserPdf.active));

  console.log("Find and redact");
  const redactBoxes = () => page.evaluate(() => window.laserPdf.active.objects.filter((o) => o.redact).length);
  const boxesBefore = await redactBoxes();
  await page.keyboard.press("Control+f");
  await page.fill(".search-input", "Line 3 on");
  await page.waitForSelector(".search-redact:not([disabled])", { timeout: 10000 });
  const found = Number((await page.locator(".search-count").textContent()).split("/").pop());
  await page.click(".search-redact");
  await modalPrimary();
  check(found >= 1 && (await redactBoxes()) - boxesBefore === found, `every result is covered with a redaction box (${found})`);
  await page.waitForFunction(() => document.querySelector(".search-count").classList.contains("none"), null, { timeout: 10000 }).catch(() => {});
  check(await page.locator(".search-count").evaluate((e) => e.classList.contains("none")), "the redacted text is no longer found");
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.laserPdf.undo());
  check((await redactBoxes()) === boxesBefore, "one undo removes all the boxes");

  console.log("Copy an area as an image");
  await page.evaluate(() => {
    window.__clip = null;
    navigator.clipboard.write = async (items) => {
      window.__clip = await items[0].getType("image/png");
    };
    window.laserPdf.viewer.scrollToPage(0);
    window.laserPdf.setTool("snapshot");
  });
  check((await page.locator(".st-hint").textContent()).length > 10, "the status bar explains the tool");
  const area = await page.locator(".page").first().boundingBox();
  await page.mouse.move(area.x + 40, area.y + 40);
  await page.mouse.down();
  await page.mouse.move(area.x + 240, area.y + 140, { steps: 5 });
  await page.mouse.up();
  await page.waitForFunction(() => window.__clip, null, { timeout: 10000 });
  const clip = await page.evaluate(async () => {
    const b = await createImageBitmap(window.__clip);
    return { w: b.width, h: b.height, scale: window.laserPdf.viewer.scale, tool: document.querySelector(".stage").dataset.tool };
  });
  const expectW = Math.round((200 / clip.scale) * (200 / 72));
  check(Math.abs(clip.w - expectW) <= 3 && Math.abs(clip.h - expectW / 2) <= 3, `the area is copied as a 200 dpi image (${clip.w} × ${clip.h}, expected about ${expectW} × ${Math.round(expectW / 2)})`);
  check(clip.tool === "select", "the tool goes back to Select afterwards");

  console.log("Command search");
  const rotLabel = await page.evaluate(() => window.laserPdf.cmds.get("rotateRight").label);
  const rots = () => page.evaluate(() => window.laserPdf.active.pages.reduce((n, p) => n + p.rot, 0));
  const rotBefore = await rots();
  await page.keyboard.press("Control+k");
  await page.keyboard.type(rotLabel.slice(0, 6));
  check((await page.locator(".palette-item").first().textContent()).includes(rotLabel), `typing part of a name finds the command (${rotLabel})`);
  await page.keyboard.press("Enter");
  check((await rots()) === rotBefore + 90 && !(await page.locator(".palette").count()), "Enter runs it and closes the search");
  await page.evaluate(() => window.laserPdf.undo());

  console.log("Settings");
  await page.evaluate(() => window.laserPdf.settingsDialog());
  await page.waitForSelector(".modal-back.show .settings");
  const zoomSelect = page.locator(".settings select").nth(3);
  await zoomSelect.selectOption("page");
  check(await page.evaluate(() => window.laserPdf.viewer.fit === "page" && JSON.parse(localStorage.getItem("laserpdf.prefs")).zoom === "page"), "the default zoom applies at once and is kept");
  await zoomSelect.selectOption("auto");
  await modalPrimary();

  console.log("Text recognition");
  // A "scan": text drawn on an A4 bitmap at the given dpi, opened as an image.
  const scan = (dpi) => page.evaluate(async (dpi) => {
    const k = dpi / 72;
    const c = new OffscreenCanvas(Math.round(595 * k), Math.round(842 * k));
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = "#111";
    ctx.font = `${14 * k}px Arial`;
    ctx.fillText("Merhaba Dünya, bu taranmış bir sayfadır.", 60 * k, 120 * k);
    ctx.fillText("Şehir ılık ve güneşli: 17 Ekim 2026", 60 * k, 160 * k);
    ctx.lineWidth = 1.5 * k;
    ctx.strokeRect(55 * k, 95 * k, 420 * k, 80 * k);
    const bytes = new Uint8Array(await (await c.convertToBlob({ type: "image/jpeg", quality: 0.9 })).arrayBuffer());
    await window.laserPdf.imagesToDoc([{ name: `scan-${dpi}.jpg`, bytes, path: null }]);
    return window.laserPdf.active.pages.map((p) => p.id);
  }, dpi);
  const scanIds = await scan(300);
  await page.waitForSelector(".toast-action", { timeout: 10000 });
  check(true, "opening a scan suggests text recognition");
  await page.evaluate((ids) => window.laserPdf.recognizeText(ids), scanIds);
  const ocrText = await page.evaluate(async () => {
    const doc = window.laserPdf.active;
    const ref = doc.pages[0];
    const tc = await (await doc.sources.get(ref.src).pdf.getPage(ref.index + 1)).getTextContent();
    return tc.items.map((it) => it.str).join(" ");
  });
  check(/Merhaba D[üu]nya/.test(ocrText) && /taranm[ıi][şs]/.test(ocrText) && /Şehir/.test(ocrText), `a scanned page gets searchable Turkish text (${JSON.stringify(ocrText.slice(0, 90))})`);
  const scanSaved = await pdfText(await exportBytes());
  check(/Merhaba/.test(scanSaved[0]), "the recognized text is in the saved file");
  await scan(72);
  void page.evaluate(() => window.laserPdf.recognizeText(window.laserPdf.active.pages.map((p) => p.id)));
  await page.waitForSelector(".modal", { timeout: 10000 });
  check(/\d+ dpi/.test(await page.locator(".modal").textContent()), "a low-resolution scan gets a warning with its resolution instead of being recognized");
  await page.locator(".modal-foot .btn").first().click();

  console.log("Recovery");
  // The desktop layer, faked: files live in memory, keyed by path.
  const fakeDesktop = (initial) => {
    const files = new Map(initial.map(([k, v]) => [k, new Uint8Array(v)]));
    const dir = "C:\\rec";
    window.__files = files;
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
      transformCallback: () => 0,
      invoke: async (cmd, args, opts) => {
        if (cmd === "recovery_dir") return dir;
        if (cmd === "recovery_list") return [...files.keys()].map((k) => k.slice(dir.length + 1));
        if (cmd === "recovery_remove") return void files.delete(dir + "\\" + args.name);
        if (cmd === "write_file") return void files.set(decodeURIComponent(opts.headers.path), new Uint8Array(args));
        if (cmd === "read_file") {
          const b = files.get(args.path);
          if (!b) throw new Error("missing " + args.path);
          return b.slice().buffer;
        }
        if (cmd === "startup_files") return [];
        return null;
      },
    };
  };
  const desk = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
  desk.on("pageerror", (e) => errors.push("desktop: " + e.message));
  await desk.addInitScript(fakeDesktop, []);
  await desk.addInitScript(() => localStorage.setItem("laserpdf.prefs", JSON.stringify({ tourDone: true })));
  await desk.goto(url);
  await desk.waitForSelector(".welcome-action.primary");
  await desk.waitForFunction(() => window.laserPdf.recovery.enabled);
  await desk.evaluate(async (bytes) => {
    await window.laserPdf.openFiles([{ name: "crash.pdf", path: "C:\\docs\\crash.pdf", bytes: new Uint8Array(bytes) }]);
    const doc = window.laserPdf.active;
    doc.change("objects", () => doc.objects.push({ id: "o-rec", page: doc.pages[1].id, type: "link", url: "https://example.org/rec", x: 10, y: 10, w: 50, h: 20, rot: 0, opacity: 1 }));
    await window.laserPdf.recovery.save(window.laserPdf.docs);
  }, Array.from(readFileSync(sample)));
  const left = await desk.evaluate(() => [...window.__files].map(([k, v]) => [k, Array.from(v)]));
  check(left.some(([k]) => k.endsWith(".json")) && left.some(([k]) => k.endsWith(".pdf")), `unsaved work is written to the recovery folder (${left.map(([k]) => k.split("\\").pop().replace(/^doc\w+/, "…")).join(", ")})`);
  // An unchanged document writes nothing new; a saved one removes its files.
  const writes = await desk.evaluate(async () => {
    const before = window.__files.size;
    await window.laserPdf.recovery.save(window.laserPdf.docs);
    return before === window.__files.size;
  });
  check(writes, "nothing is written again while the document is unchanged");
  await desk.close();
  // The app "crashed": a new start finds the files.
  const again = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
  again.on("pageerror", (e) => errors.push("desktop: " + e.message));
  await again.addInitScript(fakeDesktop, left);
  await again.addInitScript(() => localStorage.setItem("laserpdf.prefs", JSON.stringify({ tourDone: true })));
  await again.goto(url);
  await again.waitForSelector(".modal-back.show .recovery-list", { timeout: 10000 });
  check(/crash\.pdf/.test(await again.locator(".recovery-list").textContent()), "the next start offers to recover the document");
  await again.locator(".modal-back.show .modal-foot .primary").click();
  await again.waitForFunction(() => window.laserPdf.active?.obj("o-rec"));
  // Removing the old files follows the restore.
  await again.waitForFunction(() => window.__files.size === 0, null, { timeout: 3000 }).catch(() => {});
  const back = await again.evaluate(() => {
    const doc = window.laserPdf.active;
    return { dirty: doc.dirty, path: doc.path, pages: doc.pages.length, files: [...window.__files.keys()].length };
  });
  check(back.dirty && back.path === "C:\\docs\\crash.pdf" && back.pages === 4, "the recovered document has its changes, its path and is unsaved");
  check(back.files === 0, "the recovered files are removed");
  await again.evaluate(async () => {
    await window.laserPdf.recovery.save(window.laserPdf.docs);
    window.laserPdf.active.markSaved();
    await window.laserPdf.recovery.save(window.laserPdf.docs);
  });
  check((await again.evaluate(() => window.__files.size)) === 0, "saving a document removes its recovery files");
  await again.close();

  console.log("PDFium page rendering");
  {
    const pdfs = await renderPdfs();
    const openBytes = (name, bytes) => page.evaluate(async ([name, b]) => {
      await window.laserPdf.openFiles([{ name, bytes: new Uint8Array(b) }]);
    }, [name, Array.from(bytes)]);
    /** Waits for page `i` to be drawn by `engine` and returns its pixels with the page size. */
    const raster = (i, engine) => page.evaluate(async ([i, engine]) => {
      const v = window.laserPdf.viewer;
      const id = window.laserPdf.active.pages[i].id;
      v.scrollToPage(i);
      for (let t = 0; t < 200; t++) {
        const c = document.querySelector(`.page[data-page="${id}"] .page-raster`);
        if (c && c.dataset.engine === engine && c.width > 10) {
          const d = c.getContext("2d").getImageData(0, 0, c.width, c.height);
          return { w: c.width, h: c.height, px: Array.from(d.data) };
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return null;
    }, [i, engine]);
    const useEngine = (name) => page.evaluate((name) => {
      localStorage.setItem("laserpdf.renderer", name);
      const v = window.laserPdf.viewer;
      // Drop the drawn pages so they are drawn again with the other engine.
      for (const p of window.laserPdf.active.pages) {
        const pv = v.views.get(p.id);
        if (pv) pv.renderedScale = 0;
        v.refreshPage(p.id);
      }
    }, name);
    // Isolated dark pixels above a lighter one below: the dots the old renderer left on round letters.
    const dots = (r) => {
      const g = (x, y) => 255 - r.px[(y * r.w + x) * 4];
      let n = 0;
      for (let y = 1; y < r.h - 1; y++)
        for (let x = 1; x < r.w - 1; x++) {
          const c = g(x, y);
          if (c > 90 && g(x, y - 1) < 30 && g(x, y + 1) > 150 && g(x - 1, y) < c * 0.4 && g(x + 1, y) < c * 0.4) n++;
        }
      return n;
    };
    const ink = (r, test) => {
      let n = 0;
      for (let i = 0; i < r.px.length; i += 4) if (test(r.px[i], r.px[i + 1], r.px[i + 2])) n++;
      return n;
    };
    /** Mean difference of two renders of the same page, on a coarse grid (0 = same picture). */
    const diff = (a, b) => {
      if (!a || !b || Math.abs(a.w - b.w) > 1 || Math.abs(a.h - b.h) > 1) return 255;
      let sum = 0, n = 0;
      for (let y = 0; y < Math.min(a.h, b.h); y += 4)
        for (let x = 0; x < Math.min(a.w, b.w); x += 4) {
          const i = (y * a.w + x) * 4, j = (y * b.w + x) * 4;
          sum += Math.abs(a.px[i] - b.px[j]) + Math.abs(a.px[i + 2] - b.px[j + 2]);
          n += 2;
        }
      return sum / n;
    };

    await openBytes("render.pdf", pdfs.main);
    await page.evaluate(() => window.laserPdf.viewer.zoomTo(1.5));
    const pd = await raster(0, "pdfium");
    check(pd !== null, "pages are drawn with PDFium");
    await useEngine("pdfjs");
    const pj = await raster(0, "pdfjs");
    await useEngine("pdfium");
    check(pd && pj && dots(pd) < dots(pj) * 0.5, `fewer stray dots on letters at 150% than with pdf.js (${pd && dots(pd)} vs ${pj && dots(pj)})`);
    check(pd && ink(pd, (r, g, b) => Math.max(r, g, b) - Math.min(r, g, b) > 40) === 0, "PDFium text has no coloured edges");
    check(diff(pd, pj) < 6, `PDFium and pdf.js draw the same page (difference ${diff(pd, pj).toFixed(2)})`);
    // A white redaction box over the first lines: the text under it is taken out of the drawn page.
    await page.evaluate(() => {
      const doc = window.laserPdf.active;
      const pid = doc.pages[0].id;
      doc.change("objects", () => doc.objects.push({ id: "pdfium-redact", page: pid, type: "shape", shape: "rect", x: 40, y: 30, w: 400, h: 60, rot: 0, opacity: 1, stroke: null, fill: "#ffffff", width: 1, redact: true }));
    });
    let erasedPd = null;
    for (let t = 0; t < 60 && !erasedPd; t++) {
      await page.waitForTimeout(100);
      if (await page.evaluate(() => { const v = window.laserPdf.viewer; return !!v.views.get(window.laserPdf.active.pages[0].id)?.erased; })) erasedPd = await raster(0, "pdfium");
    }
    const under = (() => {
      if (!erasedPd) return -1;
      const k = erasedPd.w / 595;
      let n = 0;
      for (let y = Math.round(35 * k); y < Math.round(85 * k); y++)
        for (let x = Math.round(50 * k); x < Math.round(430 * k); x++) if (erasedPd.px[(y * erasedPd.w + x) * 4] < 128) n++;
      return n;
    })();
    check(under === 0, `a page with removed text is drawn with PDFium too, without that text (${under} dark px under the box)`);
    await page.evaluate(() => { const doc = window.laserPdf.active; doc.change("objects", () => (doc.objects = doc.objects.filter((o) => o.id !== "pdfium-redact"))); });
    const fieldPage = await raster(1, "pdfium");
    const sx = fieldPage.w / 595;
    const inField = (r, g, b) => r < 120 && g < 120 && b < 120;
    const fieldInk = (() => {
      let n = 0;
      for (let y = Math.round((842 - 640) * sx); y < Math.round((842 - 600) * sx); y++)
        for (let x = Math.round(100 * sx); x < Math.round(400 * sx); x++) {
          const i = (y * fieldPage.w + x) * 4;
          if (inField(fieldPage.px[i], fieldPage.px[i + 1], fieldPage.px[i + 2])) n++;
        }
      return n;
    })();
    check(fieldInk === 0, `form field values are not drawn into the page (the HTML field shows them) (${fieldInk} px)`);
    check((await page.locator(".viewer .annotationLayer input").count()) > 0, "the form field is still an HTML field");
    const notePage = await raster(2, "pdfium");
    const red = ink(notePage, (r, g, b) => r > 180 && g < 90 && b < 90);
    check(red > 500, `notes in the file are drawn (${red} red px)`);
    const rotPd = await raster(3, "pdfium");
    await useEngine("pdfjs");
    const rotPj = await raster(3, "pdfjs");
    await useEngine("pdfium");
    check(rotPd && rotPd.w > rotPd.h && diff(rotPd, rotPj) < 6, `a page turned by the file is drawn the right way (${rotPd?.w}x${rotPd?.h}, difference ${diff(rotPd, rotPj).toFixed(2)})`);
    await page.evaluate(async () => {
      const m = await import("/src/pages.ts");
      const a = window.laserPdf.active;
      m.rotatePages(a, [a.pages[3].id], 90);
    });
    await page.waitForTimeout(300);
    const rot2Pd = await raster(3, "pdfium");
    await useEngine("pdfjs");
    const rot2Pj = await raster(3, "pdfjs");
    await useEngine("pdfium");
    check(rot2Pd && rot2Pd.h > rot2Pd.w && diff(rot2Pd, rot2Pj) < 6, `a page turned again in the app is drawn the right way (difference ${diff(rot2Pd, rot2Pj).toFixed(2)})`);
    await page.evaluate(() => { window.laserPdf.active.markSaved(); window.laserPdf.closeDoc(window.laserPdf.active); });

    await openBytes("turkish.pdf", pdfs.turkish);
    await page.evaluate(() => window.laserPdf.viewer.zoomTo(2));
    const trPd = await raster(0, "pdfium");
    await useEngine("pdfjs");
    const trPj = await raster(0, "pdfjs");
    await useEngine("pdfium");
    const dark = (r) => (r ? ink(r, (a) => a < 128) : 0);
    check(dark(trPd) > dark(trPj) * 0.7, `Turkish letters in a font the file does not include are drawn (ş ğ ı Ş Ğ İ: ${dark(trPd)} vs ${dark(trPj)} px)`);
    await page.evaluate(() => window.laserPdf.closeDoc(window.laserPdf.active));
    const origin = new URL(url).origin;
    const outside = requests.filter((u) => !u.startsWith(origin) && !/^(data|blob):/.test(u));
    check(outside.length === 0, `no requests leave the computer${outside.length ? ": " + outside.slice(0, 3).join(", ") : ""}`);
  }

  check(errors.length === 0, `no page errors${errors.length ? ": " + errors.join("; ") : ""}`);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  await browser.close();
  await server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
