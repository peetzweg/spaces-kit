import { GLYPH } from "./glyphs.ts";
import { androidMenuLabel, type Labels } from "./labels.ts";
import { BASE_CSS, FINGER, bar, box, esc, fingerTracks, look, page, type Scene, type SceneInput, type Tap } from "./scene.ts";
import { EASE, shown, type Track } from "./timeline.ts";

/**
 * Chrome on Android: ⋮ → "Add to Home screen" → the "Install app" dialog → Install, and the icon on the
 * home screen.
 *
 * Everything is measured, in dp, from Chrome 133 on Android 16 in the emulator (1080 × 2424 at 2.625 px per
 * dp; `uiautomator dump` bounds, checked against screenshots): browser, menu, dialog, and the launcher's
 * cells (94.1 apart, round 60 dp icons, the name 75 below the icon's top). Which other apps sit where is
 * made up; every home screen differs.
 *
 * Drawn is what a phone with a Google account does: Install, "Installing…", and the app is there. Without
 * an account (the emulator) Chrome can't have the app packaged and makes a shortcut instead, and Android
 * asks once more with an "Add to home screen" sheet. That path is not drawn.
 */
const W = 412;
const H = 924;
const Z = 400 / W;

const T = [1.0, 2.9, 4.6] as const;
const POP = 5.7;
const RESET = 7.0;
const BACK = 7.6;
const LENGTH = 8.2;

const slot = (col: number, row: number) => [34.500 + 94.100 * col, 150 + 119.600 * row] as const;
const NEW = slot(2, 1);

const glyph = (g: string, cx: number, cy: number, size = 24, cls = "") => `<span class="${cls}" style="${box(cx - size / 2, cy - size / 2, size, size)}">${g}</span>`;

/** The menu's rows, top to bottom, as measured (panel-relative tops); a gap is a divider. */
const ROWS = [48, 96, 155.100, 203.100, 262.100, 310.100, 358.100, 417.200, 465.200, 513.200, 561.200, 609.200, 668.200, 716.200];
const TARGET = 10;
const WIDTHS = [56, 118, 52, 138, 72, 74, 82, 48, 84, 70, 0, 86, 58, 110];

function menu(label: string): string {
  const top = [25.700, 77.200, 128.600, 180.200, 232].map((x) => `<i class="sk" style="${box(x - 9, 15, 18, 18)}"></i>`).join("");
  const rows = ROWS.map((y, i) => (i === TARGET ? "" : `<i class="sk" style="${box(19, y + 15, 18, 18)}"></i>${bar(51.800, y + 24, WIDTHS[i]!, 9)}`)).join("");
  const dividers = [149.500, 256.600, 411.700, 662.700].map((y) => `<i class="sep" style="${box(16, y, 226, 1)}"></i>`).join("");
  const y = ROWS[TARGET]!;
  return `<div class="menu" data-a style="${box(147.800, 59.800, 257.900, 764.200)}">
    <i class="menutop" style="${box(0, 0, 257.900, 48)}"></i>${top}${rows}${dividers}
    <i class="hl hl2" data-a style="${box(0, y, 257.900, 48)}"></i>
    ${glyph(GLYPH.toHome, 28, y + 24, 22)}<span class="txt clip" style="${box(51.800, y, 196, 48)}line-height:48px;font-size:16px">${label}</span></div>`;
}

function dialog(input: SceneInput, l: Labels): string {
  return `<i class="scrim" data-a style="${box(0, 110.100, W, H - 110.100)}"></i>
  <div class="dialog" data-a style="${box(10.300, 378.300, 390.800, 236.900)}">
    <span class="txt" style="${box(24, 16, 340, 34)}font-size:24px;line-height:34px">${l.android.installApp}</span>
    <i class="appicon" style="${box(24, 96.400, 36, 36)}border-radius:50%"></i>
    <div class="dname" style="${box(76.200, 73.100, 295, 55.600)}"><span>${esc(input.longName)}</span></div>
    <span class="txt dim" style="${box(76.200, 129.700, 295, 20)}font-size:14px">${esc(input.host)}</span>
    <span class="txt btn" style="${box(190.700, 172.700, 88, 48)}">${l.android.cancel}</span>
    <i class="hl hl3" data-a style="${box(282.700, 176.700, 96, 40)}border-radius:20px"></i>
    <span class="txt btn" style="${box(286.700, 172.700, 88, 48)}">${l.android.install}</span></div>`;
}

function home(input: SceneInput): string {
  const icon = (col: number, row: number, tone: number) => {
    const [x, y] = slot(col, row);
    return `<i class="other t${tone}" style="${box(x, y, 60, 60)}"></i>${bar(x + 30 - 21, y + 75, 42, 7)}`;
  };
  return `<div class="layer home"><i class="wall layer"></i>
    <span class="txt clock onwall" style="${box(17, 17, 60, 20)}">9:41</span>${glyph(GLYPH.status, 372, 27, 44, "onwall")}
    ${bar(24, 92, 120, 12)}
    ${[icon(0, 0, 1), icon(1, 0, 2), icon(2, 0, 3), icon(3, 0, 2), icon(0, 1, 3), icon(1, 1, 1)].join("")}
    <i class="appicon newicon" data-a style="${box(NEW[0], NEW[1], 60, 60)}border-radius:50%"></i>
    <span class="txt clip newlabel onwall" data-a style="${box(NEW[0] - 17, NEW[1] + 67, 94, 16)}">${esc(input.name)}</span>
    ${[0, 1, 2, 3].map((i) => `<i class="other t${(i % 3) + 1}" style="${box(slot(i, 0)[0], 726, 60, 60)}"></i>`).join("")}
    <i class="searchbar" style="${box(34.300, 818.700, 342.900, 62.900)}"></i></div>`;
}

export function androidScene(input: SceneInput, l: Labels, chrome: number): Scene {
  const label = androidMenuLabel(l, chrome);
  const rowY = 59.800 + ROWS[TARGET]! + 24;
  const taps: Tap[] = [
    { at: T[0], x: 387.400, y: 82 },
    { at: T[1], x: 378, y: rowY },
    { at: T[2], x: 341, y: 575 },
  ];

  const html = `<div class="phone android" style="width:${W}px;height:${H}px">
    ${home(input)}
    <div class="layer app" data-a>
      <i class="layer" style="background:var(--page-bg)"></i>
      <i class="chrome" style="${box(0, 0, W, 110.100)}"></i>
      <span class="txt clock" style="${box(17, 17, 60, 20)}">9:41</span>${glyph(GLYPH.status, 372, 27, 44)}
      ${glyph(GLYPH.home, 24, 82)}
      <div class="urlpill" style="${box(48, 63, 215, 39)}">${glyph(GLYPH.tune, 16, 19.500, 18)}<span class="txt host" style="${box(32, 0, 172, 39)}line-height:39px;font-size:16px"><bdi>${esc(input.host)}</bdi></span></div>
      ${glyph(GLYPH.plus, 289, 82)}
      <span class="tabcount" style="${box(329.400, 72, 20, 20)}">1</span>
      <i class="hl hl1" data-a style="${box(367.400, 62, 40, 40)}border-radius:50%"></i>${glyph(GLYPH.dotsV, 387.400, 82, 22)}
      <i class="sep" style="${box(0, 110.100, W, 1)}"></i>
      ${page(input, 24, 140, 340)}
      ${menu(label)}${dialog(input, l)}
    </div>${FINGER}</div>`;

  const top = look(206, 128.800, Z);
  const row = look(206, rowY - 30, Z);
  const mid = look(206, 497, Z);
  const out = look(206, 262, Z);
  const tracks: Track[] = [
    {
      sel: ".cam",
      prop: "transform",
      keys: [
        [0, top],
        [T[0] + 0.2, top, EASE.inOut],
        [T[0] + 1.1, row],
        [T[1] + 0.2, row, EASE.inOut],
        [T[1] + 0.8, mid],
        [T[2] + 0.25, mid, EASE.inOut],
        [T[2] + 1.0, out],
        [BACK, out, EASE.inOut],
        [LENGTH, top],
      ],
    },
    { sel: ".app", prop: "opacity", keys: [[T[2] + 0.25, "1", "ease-in"], [T[2] + 0.6, "0"], [BACK, "0", "ease-out"], [BACK + 0.45, "1"]] },
    { sel: ".app", prop: "transform", keys: [[T[2] + 0.25, "scale(1)", EASE.inOut], [T[2] + 0.65, "scale(0.9)"], [BACK, "scale(0.96)", EASE.out], [BACK + 0.45, "scale(1)"]] },
    shown(".menu", T[0] + 0.12, T[1] + 0.2, 0.15, 0.12),
    { sel: ".menu", prop: "transform", keys: [[T[0] + 0.12, "scale(0.7)", EASE.out], [T[0] + 0.4, "scale(1)"], [RESET, "scale(1)", EASE.hold]] },
    shown(".scrim", T[1] + 0.25, T[2] + 0.22, 0.2, 0.15),
    shown(".dialog", T[1] + 0.25, T[2] + 0.22, 0.2, 0.15),
    { sel: ".dialog", prop: "transform", keys: [[T[1] + 0.25, "scale(0.9)", EASE.out], [T[1] + 0.5, "scale(1)"], [RESET, "scale(1)", EASE.hold]] },
    { sel: ".newicon", prop: "transform", keys: [[POP, "scale(0.5)", EASE.pop], [POP + 0.45, "scale(1)"]] },
    { sel: ".newicon", prop: "opacity", keys: [[POP, "0", "ease-out"], [POP + 0.14, "1"], [BACK + 0.5, "1", EASE.hold], [BACK + 0.51, "0"]] },
    { sel: ".newlabel", prop: "opacity", keys: [[POP + 0.15, "0", "ease-out"], [POP + 0.4, "1"], [BACK + 0.5, "1", EASE.hold], [BACK + 0.51, "0"]] },
    ...fingerTracks(taps),
  ];

  return {
    w: W,
    h: H,
    html,
    css: BASE_CSS + CSS,
    tracks,
    length: LENGTH,
    stills: [
      { at: T[0] + 0.12, focus: [320, 96], zoom: 0.8 },
      { at: T[1] + 0.12, focus: [276, rowY - 10], zoom: 0.7 },
      { at: T[2] + 0.12, focus: [206, 497], zoom: 0.5 },
      { at: POP + 0.9, focus: [206, 250], zoom: 0.46 },
    ],
    steps: [l.a11y.menu, label, l.android.install],
  };
}

const CSS = `
.android{font-family:"Google Sans Text",Roboto,system-ui,sans-serif;letter-spacing:0;border-radius:36px}
.android .clock{font-size:14px;font-weight:500;line-height:20px}
.android .host{direction:rtl;text-overflow:clip;text-align:left}
.android .dim{color:var(--label2)}
.android .chrome{background:var(--chrome)}
.android .urlpill{border-radius:20px;background:var(--fill)}
.android .tabcount{border:2px solid currentColor;border-radius:6px;font-size:11px;font-weight:700;line-height:16px;text-align:center}
.android .sep{background:var(--sep)}
.android .menu{border-radius:12px;background:var(--menu);box-shadow:0 2px 6px rgba(0,0,0,.16),0 10px 30px rgba(0,0,0,.2);transform-origin:240px 22px;opacity:0;overflow:hidden}
.android .menutop{background:var(--fill)}
.android .scrim{background:rgba(0,0,0,.6);opacity:0}
.android .dialog{border-radius:28px;background:var(--sheet);opacity:0}
.android .dname{display:flex;align-items:center;font-size:20px;line-height:27.800px}
.android .dname span{position:static;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.android .btn{color:var(--android-accent);font-size:14px;font-weight:500;line-height:48px;text-align:center}
.android .wall{background:var(--wall)}
.android .onwall{color:var(--wall-label)}
.android .home .sk{background:var(--wall-skeleton)}
.android .other{border-radius:50%}
.android .other.t1{background:var(--tone1)}.android .other.t2{background:var(--tone2)}.android .other.t3{background:var(--tone3)}
.android .newicon{opacity:0}
.android .newlabel{font-size:14px;text-align:center;opacity:0}
.android .searchbar{border-radius:32px;background:var(--wall-glass)}
`;
