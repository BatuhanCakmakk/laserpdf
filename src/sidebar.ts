import type { DocSession } from "./doc";
import type { OutlineItem, PageRef } from "./model";
import { displaySize, pageRotation, uid } from "./model";
import { h, promptDialog, showMenu } from "./ui";
import { icon } from "./icons";
import { t } from "./i18n";
import { movePages } from "./pages";
import { renderObj } from "./objects";

export interface GridHost {
  goTo(index: number): void;
  pageMenu(ids: string[], x: number, y: number): void;
  activate?(index: number): void;
}

const thumbCache = new Map<string, Promise<ImageBitmap | null>>();
let thumbChain: Promise<unknown> = Promise.resolve();

/** Renders a page thumbnail (cached, serialised so it never competes heavily with the main view). */
export function thumbnail(doc: DocSession, ref: PageRef, width: number): Promise<ImageBitmap | null> {
  const key = `${doc.id}:${ref.src}:${ref.index}:${pageRotation(ref)}:${width}`;
  let p = thumbCache.get(key);
  if (p) return p;
  p = (thumbChain = thumbChain.then(async () => {
    if (!ref.src) return null;
    const src = doc.sources.get(ref.src);
    if (!src) return null;
    const page = await src.pdf.getPage(ref.index + 1);
    const base = page.getViewport({ scale: 1, rotation: pageRotation(ref) });
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const vp = page.getViewport({ scale: (width / base.width) * ratio, rotation: pageRotation(ref) });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(vp.width);
    canvas.height = Math.ceil(vp.height);
    await page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport: vp, background: "#ffffff" }).promise;
    return createImageBitmap(canvas);
  }).catch(() => null)) as Promise<ImageBitmap | null>;
  thumbCache.set(key, p);
  return p;
}

export function clearThumbs(docId: string): void {
  for (const k of thumbCache.keys()) if (k.startsWith(docId + ":")) thumbCache.delete(k);
}

/** A list/grid of page thumbnails supporting selection and drag-to-reorder. */
export class PageGrid {
  readonly el: HTMLDivElement;
  doc: DocSession | null = null;
  selection = new Set<string>();
  private anchor: string | null = null;
  private items = new Map<string, HTMLElement>();
  private io: IntersectionObserver;
  private current = -1;

  constructor(private host: GridHost, private width: number, private className: string) {
    this.el = h("div", { class: `page-grid ${className}`, tabIndex: 0 });
    this.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) this.paint(e.target as HTMLElement);
      },
      { root: this.el, rootMargin: "300px" },
    );
    this.el.addEventListener("keydown", (e) => this.onKey(e));
  }

  setWidth(w: number): void {
    this.width = w;
    this.el.style.setProperty("--thumb-w", w + "px");
    this.refresh();
  }

  setDoc(doc: DocSession | null): void {
    this.doc = doc;
    this.selection.clear();
    this.refresh();
  }

  refresh(): void {
    const doc = this.doc;
    this.io.disconnect();
    this.items.clear();
    if (!doc) {
      this.el.replaceChildren();
      return;
    }
    const ids = new Set(doc.pages.map((p) => p.id));
    for (const id of this.selection) if (!ids.has(id)) this.selection.delete(id);
    const frag = document.createDocumentFragment();
    doc.pages.forEach((ref, i) => {
      const { w, h: hh } = displaySize(ref);
      const tw = this.width;
      const th = Math.round((tw * hh) / w);
      const canvas = h("canvas", { class: "thumb-canvas", width: tw, height: th });
      canvas.style.width = tw + "px";
      canvas.style.height = th + "px";
      const box = h("div", { class: "thumb-box", style: { width: tw + "px", height: th + "px" } }, canvas);
      const item = h("div", {
        class: `thumb ${this.selection.has(ref.id) ? "selected" : ""} ${i === this.current ? "current" : ""}`,
        dataset: { id: ref.id, idx: String(i) },
        title: `${t("page")} ${i + 1}`,
      }, box, h("div", { class: "thumb-label" }, String(i + 1)));
      item.addEventListener("pointerdown", (e) => this.onPointerDown(e, ref.id, i));
      item.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        if (!this.selection.has(ref.id)) this.selectOnly(ref.id);
        this.host.pageMenu([...this.selection], e.clientX, e.clientY);
      });
      item.addEventListener("dblclick", () => this.host.activate?.(i));
      this.items.set(ref.id, item);
      frag.append(item);
      this.io.observe(item);
    });
    this.el.replaceChildren(frag);
  }

  private async paint(item: HTMLElement): Promise<void> {
    const doc = this.doc;
    const ref = doc?.page(item.dataset.id!);
    if (!doc || !ref || item.dataset.painted) return;
    item.dataset.painted = "1";
    const canvas = item.querySelector("canvas")!;
    const box = item.querySelector<HTMLElement>(".thumb-box")!;
    const bmp = await thumbnail(doc, ref, this.width);
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(this.width * ratio);
    canvas.height = Math.round((this.width * displaySize(ref).h / displaySize(ref).w) * ratio);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (bmp) ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    this.paintObjects(box, ref);
  }

  /** Shows annotation objects on the thumbnail using the same DOM renderer. */
  private paintObjects(box: HTMLElement, ref: PageRef): void {
    const doc = this.doc!;
    box.querySelector(".thumb-objs")?.remove();
    const objs = doc.objectsOn(ref.id);
    if (!objs.length) return;
    const s = this.width / displaySize(ref).w;
    const layer = h("div", { class: "thumb-objs" });
    const a = ref.w * s;
    const b = ref.h * s;
    const r = pageRotation(ref);
    layer.style.width = a + "px";
    layer.style.height = b + "px";
    layer.style.transform = r === 90 ? `translate(${b}px,0) rotate(90deg)` : r === 180 ? `translate(${a}px,${b}px) rotate(180deg)` : r === 270 ? `translate(0,${a}px) rotate(270deg)` : "";
    for (const o of objs) layer.append(renderObj(o, s, doc));
    box.append(layer);
  }

  /** Re-draws annotation overlays on all painted thumbnails. */
  refreshObjects(): void {
    if (!this.doc) return;
    for (const [id, item] of this.items) {
      const ref = this.doc.page(id);
      if (ref && item.dataset.painted) this.paintObjects(item.querySelector<HTMLElement>(".thumb-box")!, ref);
    }
  }

  setCurrent(index: number): void {
    if (index === this.current) return;
    const prev = this.el.querySelector(".thumb.current");
    prev?.classList.remove("current");
    this.current = index;
    const id = this.doc?.pages[index]?.id;
    const item = id && this.items.get(id);
    if (item) {
      item.classList.add("current");
      const r = item.getBoundingClientRect();
      const pr = this.el.getBoundingClientRect();
      if (r.top < pr.top || r.bottom > pr.bottom) item.scrollIntoView({ block: "nearest" });
    }
  }

  private paintSelection(): void {
    for (const [id, el] of this.items) el.classList.toggle("selected", this.selection.has(id));
    this.el.dispatchEvent(new CustomEvent("selectionchange"));
  }

  selectOnly(id: string): void {
    this.selection = new Set([id]);
    this.anchor = id;
    this.paintSelection();
  }

  selectAll(): void {
    if (!this.doc) return;
    this.selection = new Set(this.doc.pages.map((p) => p.id));
    this.paintSelection();
  }

  /** Selected page ids in document order. */
  selected(): string[] {
    return this.doc ? this.doc.pages.filter((p) => this.selection.has(p.id)).map((p) => p.id) : [];
  }

  private onKey(e: KeyboardEvent): void {
    const doc = this.doc;
    if (!doc) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      e.stopPropagation();
      this.selectAll();
    } else if (e.key === "Delete" || e.key === "Backspace") {
      if (!this.selection.size) return;
      e.preventDefault();
      e.stopPropagation();
      this.el.dispatchEvent(new CustomEvent("deleteselected"));
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const ids = doc.pages.map((p) => p.id);
      const cur = this.anchor ? ids.indexOf(this.anchor) : this.current;
      const cols = Math.max(1, Math.round(this.el.clientWidth / (this.width + 28)));
      const step = e.key === "ArrowDown" ? (this.className === "organizer" ? cols : 1) : e.key === "ArrowUp" ? (this.className === "organizer" ? -cols : -1) : e.key === "ArrowRight" ? 1 : -1;
      const next = Math.max(0, Math.min(ids.length - 1, cur + step));
      e.preventDefault();
      e.stopPropagation();
      this.selectOnly(ids[next]);
      this.items.get(ids[next])?.scrollIntoView({ block: "nearest" });
      this.host.goTo(next);
    }
  }

  private onPointerDown(e: PointerEvent, id: string, index: number): void {
    if (e.button === 2) return;
    if (e.button !== 0) return;
    this.el.focus({ preventScroll: true });
    const doc = this.doc!;
    const additive = e.ctrlKey || e.metaKey;
    if (e.shiftKey && this.anchor) {
      const ids = doc.pages.map((p) => p.id);
      const a = ids.indexOf(this.anchor);
      const [lo, hi] = a < index ? [a, index] : [index, a];
      this.selection = new Set(ids.slice(lo, hi + 1));
      this.paintSelection();
      return;
    }
    if (additive) {
      if (this.selection.has(id)) this.selection.delete(id);
      else this.selection.add(id);
      this.anchor = id;
      this.paintSelection();
      return;
    }
    const wasSelected = this.selection.has(id);
    if (!wasSelected) this.selectOnly(id);
    this.host.goTo(index);

    // Drag to reorder.
    const start = { x: e.clientX, y: e.clientY };
    let dragging = false;
    let ghost: HTMLElement | null = null;
    let marker: HTMLElement | null = null;
    let dropIndex = -1;
    let scrollTimer = 0;
    const item = this.items.get(id)!;
    const move = (ev: PointerEvent) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 6) return;
        dragging = true;
        item.setPointerCapture(ev.pointerId);
        const n = this.selection.size;
        ghost = h("div", { class: "drag-ghost" }, item.querySelector(".thumb-box")!.cloneNode(true), n > 1 ? h("span", { class: "drag-count" }, String(n)) : null);
        const c = ghost.querySelector("canvas");
        const src = item.querySelector("canvas");
        if (c && src) c.getContext("2d")!.drawImage(src, 0, 0);
        document.body.append(ghost);
        marker = h("div", { class: "drop-marker" });
        this.el.append(marker);
        this.el.classList.add("dragging");
      }
      ghost!.style.left = ev.clientX + 8 + "px";
      ghost!.style.top = ev.clientY + 8 + "px";
      dropIndex = this.dropIndexAt(ev.clientX, ev.clientY, marker!);
      // Auto-scroll near the edges.
      const r = this.el.getBoundingClientRect();
      clearInterval(scrollTimer);
      const edge = ev.clientY < r.top + 40 ? -1 : ev.clientY > r.bottom - 40 ? 1 : 0;
      if (edge) scrollTimer = window.setInterval(() => (this.el.scrollTop += edge * 12), 16);
    };
    const up = () => {
      item.removeEventListener("pointermove", move);
      item.removeEventListener("pointerup", up);
      item.removeEventListener("pointercancel", up);
      clearInterval(scrollTimer);
      if (!dragging) {
        if (wasSelected && this.selection.size > 1) this.selectOnly(id);
        return;
      }
      ghost?.remove();
      marker?.remove();
      this.el.classList.remove("dragging");
      if (dropIndex >= 0) movePages(doc, this.selected(), dropIndex);
    };
    item.addEventListener("pointermove", move);
    item.addEventListener("pointerup", up);
    item.addEventListener("pointercancel", up);
  }

  private dropIndexAt(x: number, y: number, marker: HTMLElement): number {
    const list = Array.from(this.items.values());
    if (!list.length) return -1;
    let best = 0;
    let bestD = Infinity;
    let after = false;
    list.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const d = Math.hypot(x - cx, (y - cy) * 1.2);
      if (d < bestD) {
        bestD = d;
        best = i;
        after = this.className === "organizer" ? x > cx : y > cy;
      }
    });
    const target = list[best];
    const r = target.getBoundingClientRect();
    const pr = this.el.getBoundingClientRect();
    if (this.className === "organizer") {
      marker.style.left = (after ? r.right + 6 : r.left - 8) - pr.left + this.el.scrollLeft + "px";
      marker.style.top = r.top - pr.top + this.el.scrollTop + "px";
      marker.style.height = r.height + "px";
      marker.style.width = "";
    } else {
      marker.style.top = (after ? r.bottom + 4 : r.top - 6) - pr.top + this.el.scrollTop + "px";
      marker.style.left = r.left - pr.left + "px";
      marker.style.width = r.width + "px";
      marker.style.height = "";
    }
    return best + (after ? 1 : 0);
  }
}

/** Bookmarks of the first source, as an editable list (loaded once per document). */
const sourceOutlines = new WeakMap<DocSession, Promise<OutlineItem[]>>();

function loadOutline(doc: DocSession): Promise<OutlineItem[]> {
  let p = sourceOutlines.get(doc);
  if (!p) {
    p = readOutline(doc);
    sourceOutlines.set(doc, p);
  }
  return p;
}

async function readOutline(doc: DocSession): Promise<OutlineItem[]> {
  const first = doc.sources.values().next().value;
  if (!first) return [];
  const outline = await first.pdf.getOutline().catch(() => null);
  if (!outline?.length) return [];
  const resolve = async (dest: unknown): Promise<{ page: string | null; top: number | null }> => {
    try {
      const d = typeof dest === "string" ? await first.pdf.getDestination(dest) : (dest as unknown[]);
      if (!d) return { page: null, top: null };
      const ref = d[0];
      const pageIndex = typeof ref === "number" ? ref : await first.pdf.getPageIndex(ref as never);
      const page = doc.pages.find((p) => p.src === first.id && p.index === pageIndex)?.id ?? null;
      // [page, /XYZ left top zoom] or [page, /FitH top]
      const kind = (d[1] as { name?: string } | undefined)?.name;
      const top = kind === "XYZ" ? d[3] : kind === "FitH" || kind === "FitBH" ? d[2] : null;
      return { page, top: typeof top === "number" ? top : null };
    } catch {
      return { page: null, top: null };
    }
  };
  type Node = { title: string; dest: unknown; items: Node[]; url?: string | null };
  const convert = (nodes: Node[]): Promise<OutlineItem[]> =>
    Promise.all(
      nodes.map(async (n) => ({
        id: uid("bm"),
        title: n.title,
        ...(n.url ? { url: n.url, page: null } : await resolve(n.dest)),
        items: await convert(n.items ?? []),
      })),
    );
  return convert(outline as unknown as Node[]);
}

export interface OutlineHost {
  /** Shows a page, at a vertical position in PDF user space when given. */
  goTo(index: number, top: number | null): void;
  /** Index of the page in view. */
  current(): number;
}

/** Where a bookmark sits: the list holding it, its index there, and the bookmark that holds the list. */
function locate(list: OutlineItem[], id: string, parent: OutlineItem | null = null): { list: OutlineItem[]; i: number; parent: OutlineItem | null } | null {
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === id) return { list, i, parent };
    const r = locate(list[i].items, id, list[i]);
    if (r) return r;
  }
  return null;
}

/** Bookmarks that are shown expanded, per document. */
const openItems = new WeakMap<DocSession, Set<string>>();
let outlineRender = 0;

/** Bookmarks of the document, with adding, renaming, moving and deleting. */
export async function renderOutline(doc: DocSession, container: HTMLElement, host: OutlineHost): Promise<void> {
  const token = ++outlineRender;
  const items = doc.outline ?? (await loadOutline(doc));
  if (token !== outlineRender) return;
  let open = openItems.get(doc);
  if (!open) {
    open = new Set(items.filter((n) => n.items.length).map((n) => n.id));
    openItems.set(doc, open);
  }
  const opened = open;

  const edit = (fn: (list: OutlineItem[]) => void) => {
    const next = structuredClone(items);
    fn(next);
    doc.change("meta", () => (doc.outline = next));
  };
  const rename = async (n: OutlineItem) => {
    const v = await promptDialog(t("rename"), t("bookmarkTitle"), n.title);
    if (v?.trim() && v.trim() !== n.title) edit((l) => (locate(l, n.id)!.list.find((x) => x.id === n.id)!.title = v.trim()));
  };
  const add = async () => {
    const cur = host.current();
    const ref = doc.pages[cur];
    if (!ref) return;
    const v = await promptDialog(t("bookmarkAdd"), t("bookmarkTitle"), `${t("page")} ${cur + 1}`);
    if (!v?.trim()) return;
    edit((l) => {
      // Top level, in page order.
      const at = l.findIndex((x) => x.page !== null && doc.pageIndex(x.page) > cur);
      l.splice(at < 0 ? l.length : at, 0, { id: uid("bm"), title: v.trim(), page: ref.id, top: null, items: [] });
    });
  };
  const menu = (n: OutlineItem, x: number, y: number) => {
    const at = locate(items, n.id)!;
    showMenu(
      [
        { label: t("rename"), icon: "pen", action: () => rename(n) },
        { label: t("bookmarkToPage"), icon: "bookmark", action: () => edit((l) => {
          const it = locate(l, n.id)!;
          Object.assign(it.list[it.i], { page: doc.pages[host.current()]?.id ?? null, top: null, url: undefined });
        }) },
        { separator: true },
        { label: t("moveUp"), icon: "arrowUp", disabled: at.i === 0, action: () => edit((l) => {
          const it = locate(l, n.id)!;
          it.list.splice(it.i - 1, 0, ...it.list.splice(it.i, 1));
        }) },
        { label: t("moveDown"), icon: "arrowDown", disabled: at.i === at.list.length - 1, action: () => edit((l) => {
          const it = locate(l, n.id)!;
          it.list.splice(it.i + 1, 0, ...it.list.splice(it.i, 1));
        }) },
        { label: t("indent"), icon: "indent", disabled: at.i === 0, action: () => edit((l) => {
          const it = locate(l, n.id)!;
          const prev = it.list[it.i - 1];
          prev.items.push(...it.list.splice(it.i, 1));
          opened.add(prev.id);
        }) },
        { label: t("outdent"), icon: "outdent", disabled: !at.parent, action: () => edit((l) => {
          const it = locate(l, n.id)!;
          const up = locate(l, it.parent!.id)!;
          up.list.splice(up.i + 1, 0, ...it.list.splice(it.i, 1));
        }) },
        { separator: true },
        { label: t("delete"), icon: "trash", danger: true, action: () => edit((l) => {
          const it = locate(l, n.id)!;
          it.list.splice(it.i, 1);
        }) },
      ],
      x, y,
    );
  };

  // Drag a bookmark onto the top or bottom edge of another to move it there, or onto its middle
  // to put it inside. Pointer events rather than HTML drag and drop, which the webview's file drop
  // handling can swallow.
  let dragged = false;
  const startDrag = (n: OutlineItem, btn: HTMLElement, e: PointerEvent) => {
    if (e.button !== 0) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let active = false;
    let target: { id: string; zone: "before" | "after" | "inside"; el: HTMLElement } | null = null;
    dragged = false;
    const clearMark = () => container.querySelectorAll(".drop-before, .drop-after, .drop-inside").forEach((el) => el.classList.remove("drop-before", "drop-after", "drop-inside"));
    const self = locate(items, n.id)!;
    // A bookmark cannot go inside itself or anything under it.
    const inside = new Set<string>();
    const walk = (m: OutlineItem) => {
      inside.add(m.id);
      m.items.forEach(walk);
    };
    walk(self.list[self.i]);
    const move = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
        active = true;
        btn.setPointerCapture(ev.pointerId);
        btn.classList.add("dragging");
      }
      clearMark();
      target = null;
      const box = container.getBoundingClientRect();
      if (ev.clientY < box.top + 24) container.scrollTop -= 8;
      else if (ev.clientY > box.bottom - 24) container.scrollTop += 8;
      const over = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>(".outline-item");
      const id = over?.dataset.id;
      if (!over || !id || inside.has(id)) return;
      const r = over.getBoundingClientRect();
      const f = (ev.clientY - r.top) / r.height;
      const zone = f < 0.3 ? "before" : f > 0.7 ? "after" : "inside";
      target = { id, zone, el: over };
      over.classList.add(`drop-${zone}`);
    };
    const end = (drop: boolean) => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("keydown", key, true);
      btn.classList.remove("dragging");
      clearMark();
      if (!active) return;
      dragged = true;
      setTimeout(() => (dragged = false));
      const tgt = target;
      if (!drop || !tgt) return;
      edit((l) => {
        const from = locate(l, n.id)!;
        const [node] = from.list.splice(from.i, 1);
        const to = locate(l, tgt.id)!;
        if (tgt.zone === "inside") {
          to.list[to.i].items.push(node);
          opened.add(tgt.id);
        } else to.list.splice(to.i + (tgt.zone === "after" ? 1 : 0), 0, node);
      });
    };
    const up = () => end(true);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !active) return;
      ev.preventDefault();
      ev.stopPropagation();
      end(false);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("keydown", key, true);
  };

  const build = (nodes: OutlineItem[]): HTMLElement => {
    const ul = h("ul", { class: "outline-list" });
    for (const n of nodes) {
      const hasKids = n.items.length > 0;
      const li = h("li", { class: hasKids && opened.has(n.id) ? "open" : "" });
      const toggle = h("button", { class: `outline-toggle ${hasKids ? "" : "leaf"}`, tabIndex: -1 }, hasKids ? "▸" : "");
      const index = n.page ? doc.pageIndex(n.page) : -1;
      const btn = h("button", { class: `outline-item ${!n.url && index < 0 ? "missing" : ""}`, title: n.title }, toggle, h("span", {}, n.title));
      toggle.addEventListener("click", (e) => {
        e.stopPropagation();
        if (li.classList.toggle("open")) opened.add(n.id);
        else opened.delete(n.id);
      });
      btn.dataset.id = n.id;
      btn.addEventListener("click", () => {
        // A drag that just ended also produces a click; it must not jump to the page.
        if (dragged) return;
        if (index >= 0) host.goTo(index, n.top ?? null);
      });
      btn.addEventListener("pointerdown", (e) => startDrag(n, btn, e));
      btn.addEventListener("dblclick", () => rename(n));
      btn.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        menu(n, e.clientX, e.clientY);
      });
      li.append(btn);
      if (hasKids) li.append(build(n.items));
      ul.append(li);
    }
    return ul;
  };
  const addBtn = h("button", { class: "btn small outline-add" }, icon("bookmarkPlus", 15), t("bookmarkAdd"));
  addBtn.addEventListener("click", add);
  container.replaceChildren(
    addBtn,
    items.length ? build(items) : h("div", { class: "empty-note" }, t("noOutline")),
  );
}
