/**
 * Audio-Zeile im aufgeklappten Zustand (sonar.rs): Szenen „Kopfhörer“ / „Sonos“ und die Mikrofon-Wahl.
 * Die Zeile erscheint nur, wenn SteelSeries Sonar erreichbar ist. Die Wahrheit liegt immer in Sonar:
 * nach jeder Aktion und alle 5 s (solange die Notch offen ist) wird neu gelesen.
 */
import { invoke } from "@tauri-apps/api/core";

type Dev = { id: string; name: string; kind: "kopfhoerer" | "sonos" | "andere" };
type SonarState = { available: boolean; error?: string | null; outputs: Dev[]; mics: Dev[]; mic?: string | null; scene?: "kopfhoerer" | "sonos" | "gemischt" | null };

const SCENES: { id: "kopfhoerer" | "sonos"; label: string }[] = [
  { id: "kopfhoerer", label: "Kopfhörer" },
  { id: "sonos", label: "Sonos" },
];
const EVERY = 5000;

export class AudioRow {
  private st: SonarState | null = null;
  private busy = false;
  private listOpen = false;
  private last = 0;
  private wasOpen = false;
  private scenes: HTMLElement;
  private micBtn: HTMLButtonElement;
  private list: HTMLElement;

  constructor(private root: HTMLElement, private resize: () => void) {
    this.scenes = root.querySelector(".au-scenes")!;
    this.micBtn = root.querySelector(".au-mic")!;
    this.list = root.querySelector(".au-list")!;
    this.micBtn.addEventListener("click", () => {
      if ((this.st?.mics.length ?? 0) < 2) return;
      this.listOpen = !this.listOpen;
      this.paint();
    });
  }

  /** aus dem 500-ms-Takt der Notch: lesen, sobald sie aufgeht, danach alle 5 s */
  tick(open: boolean) {
    if (open && (!this.wasOpen || Date.now() - this.last > EVERY)) void this.refresh();
    if (!open && this.wasOpen) this.listOpen = false;
    this.wasOpen = open;
  }

  async refresh() {
    this.last = Date.now();
    if (this.busy) return;
    try { this.st = await invoke<SonarState>("sonar_state"); } catch { this.st = null; }
    this.paint();
  }

  private async run(cmd: string, args: Record<string, unknown>, el: HTMLElement) {
    if (this.busy) return;
    this.busy = true;
    el.classList.add("busy");
    try {
      this.st = await invoke<SonarState>(cmd, args);
      this.listOpen = false;
    } catch (e) {
      el.title = String(e);
      el.classList.remove("nope"); void el.offsetWidth; el.classList.add("nope");
    }
    this.busy = false;
    el.classList.remove("busy");
    this.last = Date.now();
    this.paint();
  }

  private paint() {
    const s = this.st;
    const show = !!s?.available && (s.outputs.some((o) => o.kind !== "andere") || s.mics.length > 0);
    const wasHidden = this.root.hidden;
    this.root.hidden = !show;
    if (!show || !s) { if (!wasHidden) this.resize(); return; }

    this.scenes.replaceChildren();
    for (const sc of SCENES) {
      const dev = s.outputs.find((o) => o.kind === sc.id);
      if (!dev) continue;
      const b = document.createElement("button");
      b.className = "au-scene" + (s.scene === sc.id ? " on" : "");
      b.textContent = sc.label;
      b.title = sc.id === "sonos" ? `Spiel, Musik und Aux auf ${dev.name}, Chat bleibt im Kopfhörer` : `Alles auf ${dev.name}`;
      b.setAttribute("aria-pressed", String(s.scene === sc.id));
      b.addEventListener("click", () => void this.run("sonar_scene", { name: sc.id }, b));
      this.scenes.append(b);
    }

    const mic = s.mics.find((m) => m.id === s.mic);
    this.micBtn.hidden = !s.mics.length;
    this.micBtn.querySelector("span")!.textContent = mic?.name ?? "Mikrofon";
    this.micBtn.classList.toggle("pick", s.mics.length > 1);
    this.micBtn.title = s.mics.length > 1 ? "Mikrofon wählen" : "Mikrofon (nur dieses vorhanden)";

    this.list.hidden = !(this.listOpen && s.mics.length > 1);
    this.list.replaceChildren(...s.mics.map((m) => {
      const b = document.createElement("button");
      b.className = "au-opt" + (m.id === s.mic ? " on" : "");
      b.textContent = m.name;
      b.addEventListener("click", () => void this.run("sonar_mic", { id: m.id }, b));
      return b;
    }));
    if (wasHidden || this.listOpen) this.resize();
  }
}
