/** Lage der Karten unter bzw. neben der Notch und ihr Ausgangspunkt: der Rand der Notch oder ein Kreis (devices.ts) */
export type Box = { x: number; y: number; w: number; h: number };

/** Kreis, aus dem eine Karte entsteht und in den sie zurueckgeht; `card`: linke obere Ecke der Karte */
export type Origin = {
  at: () => Box;
  /** Karte geht auf / geht zu: das Bild des Geraets fliegt mit */
  go: (card: { x: number; y: number }) => void;
  leave: (card: { x: number; y: number }) => void;
  /** Karte ist wieder im Kreis angekommen */
  back: () => void;
};

/** Abstand zur Notch = Randabstand der Karte */
export const GAP = 16;
/** Karte fliesst in ihren Kreis zurueck (kuerzer als in die Notch: er steht frueher ruhig) */
export const BACK_FROM_MS = 420;

export function layCard(goo: HTMLElement, card: HTMLElement, notch: Box, dock: string, { w, h }: { w: number; h: number }, origin: Origin | null, allowed: boolean) {
  const top = dock === "top", left = dock === "left";
  const x = top ? (innerWidth - w) / 2 : left ? notch.x + notch.w + GAP : notch.x - GAP - w;
  const y = top ? notch.y + notch.h + GAP : (innerHeight - h) / 2;
  const set = (el: HTMLElement, v: Record<string, number>) => Object.entries(v).forEach(([k, n]) => el.style.setProperty(k, `${Math.round(n)}px`));
  for (const el of [goo, card]) {
    set(el, { "--x": x, "--y": y });
    el.classList.toggle("hidden", !allowed);
    el.classList.toggle("from", !!origin);
  }
  if (origin) {
    const o = origin.at();
    set(goo, { "--hx": o.x + o.w / 2, "--hy": o.y + o.h / 2, "--hw": o.w, "--hh": o.h, "--hr": o.w / 2 });
  } else {
    // Rand der Notch, aus dem der Tropfen waechst
    set(goo, {
      "--hx": top ? innerWidth / 2 : left ? notch.x + notch.w - 12 : notch.x + 12, "--hy": top ? notch.h - 12 : innerHeight / 2,
      "--hw": top ? 90 : 22, "--hh": top ? 22 : 90, "--hr": 11,
    });
  }
  return { x: Math.round(x), y: Math.round(y) };
}
