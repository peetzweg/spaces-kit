import { EASE, shown, type Track } from "./timeline.ts";

/** The frame every scene is drawn for, in its own units: 16:10. The element scales it to whatever room it gets. */
export const FRAME = { w: 400, h: 250 };

export interface SceneInput {
  name: string;
  longName: string;
  icon: string;
  host: string;
}

/** One moment worth a still frame: the storyboard shows these side by side, the light tier fades through them. */
export interface Still {
  at: number;
  /** What the frame is about, in the phone's points; and how close to look. */
  focus: readonly [x: number, y: number];
  zoom: number;
}

export interface Scene {
  /** The drawn phone's size in points. */
  w: number;
  h: number;
  html: string;
  css: string;
  tracks: Track[];
  /** Seconds a loop takes. */
  length: number;
  stills: Still[];
  /** The same steps in words, for a screen reader. */
  steps: string[];
}

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** `left/top/width/height` for something placed by measurement. */
export const box = (x: number, y: number, w?: number, h?: number) => `left:${x}px;top:${y}px;${w === undefined ? "" : `width:${w}px;`}${h === undefined ? "" : `height:${h}px;`}`;
/** A grey bar where the real UI has words that don't matter here. */
export const bar = (x: number, y: number, w: number, h = 8) => `<i class="sk" style="${box(x, y - h / 2, w, h)}"></i>`;

/** Looks at a point of the phone: it lands in the middle of the frame. */
export const look = (x: number, y: number, zoom: number, frame = FRAME) => `translate(${+(frame.w / 2 - x * zoom).toFixed(2)}px,${+(frame.h / 2 - y * zoom).toFixed(2)}px) scale(${+zoom.toFixed(4)})`;

export interface Tap {
  at: number;
  x: number;
  y: number;
}

/** The finger: glides to each target, presses, and leaves after the last. Each tap also lights `.hl<n>`. */
export function fingerTracks(taps: readonly Tap[]): Track[] {
  const first = taps[0]!;
  const last = taps[taps.length - 1]!;
  const to = (t: Tap) => `translate(${t.x}px,${t.y}px)`;
  const move: [number, string, string?][] = [[first.at - 0.9, `translate(${first.x + 36}px,${first.y + 44}px)`, EASE.inOut]];
  const press: [number, string, string?][] = [];
  taps.forEach((tap, i) => {
    move.push([tap.at - 0.3, to(tap), EASE.hold], [tap.at + 0.3, to(tap), EASE.inOut]);
    press.push([tap.at - 0.02, "scale(1)", "ease-out"], [tap.at + 0.1, "scale(0.76)", "ease-out"], [tap.at + 0.34, "scale(1)"]);
    void i;
  });
  return [
    { sel: ".finger", prop: "transform", keys: move },
    shown(".finger", first.at - 0.9, last.at + 0.34, 0.3, 0.25),
    { sel: ".finger i", prop: "transform", keys: press },
    ...taps.map((tap, i) => shown(`.hl${i + 1}`, tap.at, tap.at + 0.22, 0.06, 0.3)),
  ];
}

export const FINGER = '<div class="finger" data-a><i data-a></i></div>';

/** What both phones share: everything is placed by measurement, in points. */
export const BASE_CSS = `
.phone{position:absolute;left:0;top:0;overflow:hidden;background:var(--page);color:var(--label);font-size:17px;line-height:1.2;letter-spacing:-.01em}
.phone *{position:absolute;box-sizing:border-box}
.phone bdi{position:static}
.phone svg{position:static;display:block;width:100%;height:100%}
.txt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sk{background:var(--skeleton);border-radius:99px}
.hl{opacity:0;background:var(--press)}
.layer{inset:0}
.finger{left:-19px;top:-19px;width:38px;height:38px;opacity:0;z-index:9}
.finger i{inset:0;border-radius:50%;background:var(--finger);box-shadow:0 0 0 1.5px var(--finger-ring),0 6px 14px rgba(0,0,0,.18)}
.appicon{background:var(--icon) center/cover no-repeat}
.wiki{-webkit-mask:var(--mask-wikipedia) center/100% 100% no-repeat;mask:var(--mask-wikipedia) center/100% 100% no-repeat}
.pagetitle{font-family:var(--display);font-weight:800;font-size:34px;line-height:1.02;letter-spacing:-.035em;color:var(--page-fg);white-space:normal;overflow:hidden}
`;

/** The app's own page behind the browser's chrome: its icon, its name, and a few lines that stand for the rest. */
export const page = (input: SceneInput, x: number, y: number, w: number) =>
  `<div class="appicon wiki" style="${box(x, y, 52, 52)}"></div>
   <div class="pagetitle" style="${box(x, y + 66, w, 72)}">${esc(input.name)}</div>
   ${bar(x, y + 160, w * 0.62, 10)}${bar(x, y + 184, w * 0.8, 10)}${bar(x, y + 208, w * 0.44, 10)}`;
