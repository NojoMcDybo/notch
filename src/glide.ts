/**
 * Übergänge der Elemente in der Notch: alles bewegt sich in eine Richtung („Gleiten“).
 * Die Form selbst (Breite, Höhe, Ecken) bleibt Sache von styles.css.
 *
 * - Auf-/Zuklappen: Cover und Wert wandern zwischen kleiner und großer Notch, der Rest blendet.
 * - Bereich wechseln: alt gleitet zur Seite hinaus, neu kommt von der anderen Seite, die Marke fährt mit.
 * - Neuer Inhalt (Titel, kleine Leiste, Karten): alt hinaus, neu hinterher.
 *
 * Nur Web-Animationen ohne bleibende Klassen: laufen sie nicht (Fenster verdeckt, weniger Bewegung), steht alles richtig.
 */

const css = (n: string) => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || "ease-out";
const calmMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** ohne Überschwingen */
export const calm = () => css("--calm");

function move(e: Element, frames: Keyframe[], o: KeyframeAnimationOptions) {
  const a = e.animate(frames, { easing: calm(), fill: "backwards", ...o });
  a.id = "glide";
  return a;
}
const mine = (e: Element) => e.getAnimations().filter((a) => a.id === "glide");

export const slideIn = (e: Element, x: number, y: number, delay = 80, duration = 420, whole = false) =>
  void (calmMotion() || move(e, whole ? [{ transform: `translate(${x}px, ${y}px)` }, {}] : [{ opacity: 0, transform: `translate(${x}px, ${y}px)` }, { opacity: 1, offset: 0.5 }, { transform: "none" }], { duration, delay }));

/** Abbild von `e` an seiner Stelle in `box` legen und hinausgleiten lassen; `whole`: ohne auszublenden, neben dem Neuen her */
export function leave(e: HTMLElement, box: HTMLElement, x: number, y: number, duration = 130, whole = false) {
  if (calmMotion() || !e.offsetParent) return;
  const r = e.getBoundingClientRect(), b = box.getBoundingClientRect();
  const g = e.cloneNode(true) as HTMLElement;
  g.setAttribute("aria-hidden", "true");
  Object.assign(g.style, {
    position: "absolute", pointerEvents: "none", margin: "0", display: getComputedStyle(e).display,
    left: `${r.x - b.x - box.clientLeft}px`, top: `${r.y - b.y - box.clientTop}px`, width: `${r.width}px`, height: `${r.height}px`,
  });
  box.append(g);
  const away = () => g.remove();
  move(g, [{ transform: "none" }, { transform: `translate(${x}px, ${y}px)`, ...(whole ? {} : { opacity: 0 }) }], { duration, fill: "both", ...(whole ? {} : { easing: "ease-out" }) });
  // auch ohne gezeichnete Bilder (Fenster verdeckt) wieder weg
  setTimeout(away, duration + 20);
}

// ---------- Auf- und Zuklappen ----------

export type Pair = [small: HTMLElement | null | undefined, big: HTMLElement | null | undefined];
type Fold = { compact: HTMLElement; expanded: HTMLElement; pairs: Pair[]; /** Breite der kleinen Notch */ smallW: number; open: boolean };

/** Teile der großen Notch, die nur blenden */
const FADE = ".nav, .voice:not([hidden]), .view:not(.v-home), .idle-info, .cards-add, .audio-row > *, .slot-card > *, .player > *, .act > *";
const FOLD_MS = 500;
let undo: (() => void) | null = null;
let undoTimer = 0;

function offset(e: HTMLElement, root: HTMLElement) {
  let x = 0, y = 0;
  for (let n: HTMLElement | null = e; n && n !== root; n = n.offsetParent as HTMLElement | null) { x += n.offsetLeft; y += n.offsetTop; }
  return [x, y];
}

export function fold({ compact, expanded, pairs, smallW, open }: Fold) {
  if (calmMotion()) return;
  // laufende Bewegung in der Gegenrichtung: von dort weiter, wo die Teile gerade sind
  const now = new Map<Element, { opacity: string; transform: string; translate: string }>();
  const parts = [...expanded.querySelectorAll<HTMLElement>(FADE)].filter((e) => e.offsetParent);
  if (undo) for (const e of parts) { const c = getComputedStyle(e); now.set(e, { opacity: c.opacity, transform: c.transform, translate: c.translate }); }
  clearTimeout(undoTimer);
  undo?.();
  const flying = new Set<HTMLElement>(), small: HTMLElement[] = [];
  const spring = css("--spring"), settle = css("--settle");
  for (const [s, b] of pairs) {
    if (!s?.offsetParent || !b?.offsetParent || !s.offsetHeight || flying.has(b)) continue;
    const [sx, sy] = offset(s, compact), [bx, by] = offset(b, expanded);
    const dx = s.closest(".c-trail") ? smallW - compact.offsetWidth : 0;
    // quer im Takt der Breite, hoch und Groesse im Takt der Hoehe — sonst laeuft der Wert der Kante davon
    const cover = b.classList.contains("cover-btn");
    const at = { transform: `translateY(${sy - by + expanded.scrollTop}px) scale(${s.offsetHeight / b.offsetHeight})`, transformOrigin: "0 0", ...(cover ? { borderRadius: "14px" } : {}) };
    const full = { transform: "none", transformOrigin: "0 0", ...(cover ? { borderRadius: "7px" } : {}) };
    const left = { translate: `${sx + dx - bx}px 0` }, home = { translate: "0 0" };
    const was = now.get(b), moving = was && was.transform !== "none";
    const easing = open ? spring : settle;
    move(b, [{ ...(open ? at : full), ...(moving ? { transform: was.transform } : {}) }, open ? full : at], { duration: open ? 550 : 620, easing, fill: "both" });
    move(b, [moving ? { translate: was.translate === "none" ? "0 0" : was.translate } : open ? left : home, open ? home : left], { duration: open ? 700 : 620, easing, fill: "both" });
    flying.add(b);
    small.push(s);
    s.style.visibility = "hidden";
  }
  for (const e of parts) {
    if (flying.has(e)) continue;
    const was = now.get(e)?.opacity;
    if (open) move(e, [{ opacity: was ?? 0 }, {}], { duration: 260, delay: was ? 0 : 60, easing: "ease-out" });
    else move(e, [was ? { opacity: was } : {}, { opacity: 0 }], { duration: 130, fill: "both", easing: "ease-out" });
  }
  undo = () => {
    undo = null;
    for (const e of parts) mine(e).forEach((a) => a.cancel());
    for (const s of small) s.style.visibility = "";
  };
  undoTimer = window.setTimeout(() => undo?.(), open ? 720 : FOLD_MS);
}

// ---------- Bereiche ----------

/** Marke hinter dem aktiven Knopf */
export function marker(i: HTMLElement, to: HTMLElement | null, glide: boolean) {
  i.hidden = !to?.offsetParent;
  if (!to || i.hidden) return;
  const a = { l: i.offsetLeft, w: i.offsetWidth }, b = { l: to.offsetLeft, w: to.offsetWidth };
  if (a.l === b.l && a.w === b.w) return;
  Object.assign(i.style, { left: `${b.l}px`, width: `${b.w}px` });
  if (!glide || !a.w || calmMotion()) return;
  const l = Math.min(a.l, b.l), r = Math.max(a.l + a.w, b.l + b.w);
  const from = { left: `${a.l}px`, width: `${a.w}px` }, to2 = { left: `${b.l}px`, width: `${b.w}px` };
  // zum Nachbarn streckt sie sich, ueber die ganze Leiste (Uhrzeit) faehrt sie nur hin
  if (r - l > 110) move(i, [from, to2], { duration: 280 });
  else move(i, [{ ...from, easing: "ease-in-out" }, { left: `${l}px`, width: `${r - l}px`, offset: 0.35 }, to2], { duration: 280, easing: "linear" });
}

// ---------- kleine Leiste ----------

const keys = (box: HTMLElement) => [...box.children].map((c) => (c as HTMLElement).dataset.key + (c.getAttribute("src") ?? "").slice(-60)).join("|");

/** `change` baut links und rechts neu; wechselt dort die Quelle, geht das Alte nach oben hinaus und das Neue kommt von unten */
export function swap(boxes: HTMLElement[], root: HTMLElement, on: boolean, change: () => void) {
  if (!on || calmMotion()) { change(); return; }
  const before = boxes.map((b) => ({ b, k: keys(b), old: b.childElementCount ? (b.cloneNode(true) as HTMLElement) : null, w: b.offsetWidth, l: b.offsetLeft }));
  change();
  const w = root.offsetWidth;
  for (const { b, k, old, w: bw, l } of before) {
    if (keys(b) === k) continue;
    if (old) {
      old.setAttribute("aria-hidden", "true");
      // am eigenen Rand festmachen: die Notch aendert gleichzeitig ihre Breite
      Object.assign(old.style, { position: "absolute", top: "0", width: `${bw}px`, height: "100%", ...(l > w / 2 ? { right: `${w - l - bw}px` } : { left: `${l}px` }) });
      root.append(old);
      move(old, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-14px)" }], { duration: 180, fill: "both", easing: "ease-out" });
      setTimeout(() => old.remove(), 200);
    }
    if (b.childElementCount) slideIn(b, 0, 18, 90, 400);
  }
}

// ---------- Karten ----------

/** Lage merken, `change` ausfuehren, dann auf den neuen Platz gleiten lassen */
export function follow(list: { e: HTMLElement; y: number }[]) {
  if (calmMotion()) return;
  for (const { e, y } of list) {
    const d = y - e.offsetTop;
    if (Math.abs(d) > 0.5) move(e, [{ translate: `0 ${d}px` }, { translate: "0 0" }], { duration: 550, easing: css("--spring") });
  }
}
