export type PadKind = "gamesir" | "xbox" | "dualsense" | "switch";
export type Model = PadKind | "mouse" | "headset";
export type Pad3D = {
  /** Modell zeigen (kommt von unten und richtet sich auf; `there`: steht gleich in Ruhelage) */
  show(kind: Model, there?: boolean): Promise<void>;
  hide(): void;
  big(on: boolean): void;
  /** Lage gegen die Ruhelage in Bogenmass: vor/zurueck, drehen, kippen */
  tilt(pitch: number, yaw: number, roll: number): void;
  hover(x: number, y: number): void;
  low(on: boolean): void;
  buzz(ms: number): void;
  /** Sticks (lx, ly, rx, ry) und 17 Tasten in der Standardbelegung, je 0..1 */
  input(axes: number[], buttons: number[]): void;
  /** einmal je Bild; true, wenn sich noch etwas bewegt */
  frame(now: number): boolean;
};
/** null ohne WebGL 2 */
export function pad3d(canvas: HTMLCanvasElement, load: (kind: Model) => Promise<{ head: unknown; buf: ArrayBuffer }>): Pad3D | null;
/** Modell zur Geraetekennung der Gamepad-Schnittstelle */
export function kind(id: string): PadKind;
