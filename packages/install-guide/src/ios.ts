import { GLYPH } from "./glyphs.ts";
import type { Labels, Lang } from "./labels.ts";
import { BASE_CSS, FINGER, bar, box, esc, fingerTracks, look, page, type Scene, type SceneInput, type Tap } from "./scene.ts";
import { EASE, shown, type Track } from "./timeline.ts";

/**
 * Safari on an iPhone, iOS 26 and 27: "•••" → Share → View More → Add to Home Screen → Add, and the icon
 * on the Home Screen.
 *
 * Every position is a measurement, in points, from an iPhone 17 (402 × 874) on iOS 26.5 in the simulator:
 * the element frames XCUITest reports, checked against screenshots, in English, German and Spanish, light
 * and dark. The colours are sampled from those screenshots.
 *
 * Two things that are easy to get wrong:
 * - The simulator's Safari 27.0 shows another toolbar (three lines inside the address pill, a Tabs button
 *   where "•••" is). That is a design still behind feature flags; with them off, 27.0 is this layout, and
 *   it is what a real phone on iOS 27 shows. One layout is drawn, for 26 and 27 alike.
 * - The words move things. Where a label wraps onto another line, the menu grows upwards and the share
 *   card gets taller, so the row to tap sits somewhere else in each language: `METRICS`.
 */
const W = 402;
const H = 874;
const Z = 400 / W;

interface Metrics {
  /** Heights of the menu's rows under Share: two bookmark rows, then two tab rows. 62 where the label wraps. */
  menuRows: readonly [number, number, number, number];
  /** Lines of the longest label under the round actions: each one beyond two makes the card 16 taller. */
  actionLines: number;
  /** Lines of "View More" itself. */
  viewMoreLines: number;
  /** The last sheet's title fits between its two buttons and is centred; if not, it starts after the close button and is cut. */
  titleFits: boolean;
}
const METRICS: Record<Lang, Metrics> = {
  en: { menuRows: [42, 42, 42, 42], actionLines: 2, viewMoreLines: 1, titleFits: true },
  de: { menuRows: [62, 62, 42, 42], actionLines: 3, viewMoreLines: 2, titleFits: false },
  es: { menuRows: [42, 42, 42, 62], actionLines: 3, viewMoreLines: 1, titleFits: false },
};

/** When each tap lands, in seconds; the loop's length. */
const T = [1.0, 2.6, 4.2, 5.8, 7.4] as const;
const POP = 8.35;
const RESET = 9.6;
const BACK = 10.0;
const LENGTH = 10.6;

/** Icon slots on the Home Screen: four across, 92.5 apart, a row every 100.3. */
const slot = (col: number, row: number) => [28.3 + 92.5 * col + 2, 88 + 100.3 * row + 2.6] as const;
const NEW = slot(2, 1);
/** Safari's place in the Dock: where the app shrinks to when it closes. */
const DOCK = [157, 805] as const;

const glass = (x: number, y: number, w: number, h: number, inner: string, cls = "") => `<div class="glass ${cls}" style="${box(x, y, w, h)}">${inner}</div>`;
const glyph = (g: string, x: number, y: number, size = 24, cls = "") => `<span class="${cls}" style="${box(x, y, size, size)}">${g}</span>`;
/** A menu or list row that isn't the one to find: a dot and a bar. */
const quiet = (y: number, h: number, w: number, textX: number, dotX: number) => `<i class="sk" style="${box(dotX, y + h / 2 - 9, 18, 18)}"></i>${bar(textX, y + h / 2, w, 9)}`;

/** The "•••" menu. Its foot is fixed just above the toolbar's place; it grows upwards with its rows. */
function menu(l: Labels, m: Metrics) {
  const [a, b, c, d] = m.menuRows;
  const foot = 840;
  const tabs = foot - 77 - 11 - d - c;
  const shareY = tabs - 21 - b - a - 42;
  const top = shareY - 9;
  const y = (abs: number) => abs - top;
  const rows = quiet(y(shareY + 42), a, 118, 64, 30) + quiet(y(shareY + 42 + a), b, 104, 64, 30) + quiet(y(tabs), c, 64, 64, 30) + quiet(y(tabs + c), d, 110, 64, 30);
  const seps = [tabs - 10.500, foot - 77 - 5.500].map((abs) => `<i class="sep" style="${box(24, y(abs), 202, 1)}"></i>`).join("");
  const html = `<div class="menu" data-a style="${box(122, top, 250, foot - top)}transform-origin:222px ${816 - top}px">
    <i class="hl hl2" data-a style="${box(8, y(shareY), 234, 42)}border-radius:21px"></i>
    ${glyph(GLYPH.share, 27.500, y(shareY) + 9)}<span class="txt" style="${box(64, y(shareY), 170, 42)}line-height:42px">${l.ios.share}</span>${rows}${seps}
    <i class="sk" style="${box(54, y(foot - 62), 24, 24)}"></i>${bar(40, y(foot - 24), 52, 8)}<i class="sk" style="${box(171, y(foot - 62), 24, 24)}"></i>${bar(157, y(foot - 24), 52, 8)}</div>`;
  return { html, shareY };
}

/** Where each of the card's four columns sits when the card has grown into the full sheet: the columns spread a little. */
const SPREAD = [-5.300, -1.700, 2, 5.700] as const;

/** The share card as it first comes up: the site, a row of apps, a row of actions with "View More" last. */
function card(input: SceneInput, l: Labels, m: Metrics, height: number): string {
  const cols = [18.300, 106.700, 195, 283.300];
  const column = (i: number, inner: string) => `<div class="col c${i}" data-a>${inner}</div>`;
  const widths = [36, 60, 40, 32];
  const actions = [32, 56, 60];
  const body = cols
    .map((x, i) => {
      const app = `<i class="tile" style="${box(x + 7, 141.300, 68, 68)}"></i>${bar(x + 41 - widths[i]! / 2, 224.500, widths[i]!, 8)}`;
      if (i < 3) return column(i, `${app}<i class="round" style="${box(x + 8, 265.300, 66, 66)}"></i>${bar(x + 41 - actions[i]! / 2, 348.500, actions[i]!, 8)}`);
      const label = (cls: string, text: string) => `<span class="center ${cls} two" data-a style="${box(x, 341.300, 82, 32)}">${text}</span>`;
      return column(
        i,
        `${app}<i class="round" style="${box(x + 8, 265.300, 66, 66)}"></i><i class="hl hl3" data-a style="${box(x + 8, 265.300, 66, 66)}border-radius:50%"></i>
         ${glyph(GLYPH.chevronDown, x + 28, 285.300, 26, "vm")}${glyph(GLYPH.chevronUp, x + 28, 285.300, 26, "vl")}${label("vm", l.ios.viewMore)}${label("vl", l.ios.viewLess)}`,
      );
    })
    .join("");
  return `<div class="card" data-a style="${box(9, 66.700, 384, height)}"><i class="cardbg" data-a></i>
    <div class="col c0" data-a><div class="thumb" style="${box(24.300, 24.300, 64, 64)}"><i class="appicon" style="${box(16, 16, 32, 32)}border-radius:7px"></i></div>
      <span class="txt" style="${box(103.600, 23.500, 230, 20)}font-weight:600;font-size:15px">${esc(input.name)}</span>
      <span class="txt dim" style="${box(103.600, 43.600, 230, 20)}font-size:15px">${esc(input.host)}</span>
      <div class="pill" style="${box(103.300, 73.300, undefined, 36)}"><span>${l.ios.options}</span><span class="dim" style="width:11px;height:11px">${GLYPH.chevronRight}</span></div></div>
    <i class="sep" style="${box(19, 125, 346, 1)}"></i><i class="sep" style="${box(19, 248.300, 346, 1)}"></i>${body}</div>`;
}

/** What "View More" adds below: the list with "Add to Home Screen" in it. */
function more(l: Labels, groupTop: number): string {
  const row = (i: number, w: number) => quiet(i * 50.300, 50.300, w, 56, 23) + `<i class="sep" style="${box(56, (i + 1) * 50.300, 298, 1)}"></i>`;
  const g = groupTop - 63;
  return `<div class="sheetbg" data-a style="${box(0, 63, W, H - 63)}">
    ${glass(342, 10, 44, 44, glyph(GLYPH.close, 11, 11, 22), "plain x")}
    <div class="group" style="${box(16, g, 370, 201.200)}">${row(0, 132)}${row(1, 124)}${row(2, 96)}
      <i class="hl hl4" data-a style="${box(0, 150.900, 370, 50.300)}"></i>
      ${glyph(GLYPH.plusSquare, 20, 164, 24)}<span class="txt" style="${box(56, 150.900, 300, 50.300)}line-height:50.300px">${l.ios.addToHome}</span></div>
    <div class="group" style="${box(16, g + 221.400, 370, 100.600)}">${row(0, 64)}${quiet(50.300, 50.300, 48, 56, 23)}</div>
    <i class="sk" style="${box(143.700, g + 342, 114.700, 34.300)}"></i></div>`;
}

/** The last sheet: the name, the address, "Open as Web App" left on, and Add. */
function confirm(input: SceneInput, l: Labels, m: Metrics): string {
  const title = m.titleFits ? `${box(60, 27, 238, 22)}text-align:center` : "left:72px;top:27px;height:22px;right:172px";
  return `<div class="a2hs" data-a style="${box(0, 72, W, H - 72)}">
    ${glass(16, 16, 44, 44, glyph(GLYPH.close, 11, 11, 22), "plain x")}
    <span class="txt clip" style="${title};font-weight:600">${l.ios.addToHome}</span>
    <div class="addbtn" style="right:19px;top:17px;height:42px"><span>${l.ios.add}</span><i class="hl hl5" data-a style="inset:0;border-radius:21px"></i></div>
    <div class="cell" style="${box(0, 88, W, 95)}">
      <i class="appicon mask-ios" style="${box(15, 18, 60, 60)}"></i>
      <span class="txt" style="${box(90, 11, 270, 22)}">${esc(input.name)}</span>
      <i class="sep" style="${box(90, 44, 312, 1)}"></i>
      <span class="txt faint" style="${box(90, 59, 290, 22)}">https://${esc(input.host)}/</span></div>
    <div class="cell" style="${box(0, 219.700, W, 52)}">
      <span class="txt" style="${box(20, 0, 280, 52)}line-height:52px">${l.ios.openAsWebApp}</span>
      <i class="switch" style="${box(319, 12, 63, 28)}"><i style="${box(26, 2, 35, 24)}"></i></i></div>
    ${bar(20, 285, 330, 8)}${bar(20, 301, 170, 8)}</div>`;
}

function home(input: SceneInput, l: Labels): string {
  const icon = (col: number, row: number, tone: number) => {
    const [x, y] = slot(col, row);
    return `<i class="other mask-ios t${tone}" style="${box(x, y, 64, 64)}"></i>${bar(x + 32 - 20, y + 75.400, 40, 7)}`;
  };
  const others = [icon(0, 0, 1), icon(1, 0, 2), icon(2, 0, 3), icon(3, 0, 1), icon(0, 1, 3), icon(1, 1, 2)].join("");
  const dock = [1, 2].map((i) => `<i class="other mask-ios t${i}" style="${box(i === 1 ? 125 : 213, 773.300, 64, 64)}"></i>`).join("");
  return `<div class="layer home"><i class="wall layer"></i>
    <span class="txt center clock" style="${box(52, 21.700, 44, 21.700)}">9:41</span>${glyph(GLYPH.status, 322, 25, 46, "statusglyph onwall")}
    ${others}
    <i class="appicon mask-ios newicon" data-a style="${box(NEW[0], NEW[1], 64, 64)}"></i>
    <span class="txt center newlabel" data-a style="${box(NEW[0] - 20, NEW[1] + 68, 104, 15)}">${esc(input.name)}</span>
    <div class="searchpill" style="top:703.700px;height:30px"><span style="width:11px;height:11px">${GLYPH.search}</span><span>${l.ios.search}</span></div>
    <i class="dock" style="${box(18, 753.700, 366, 103.300)}"></i>${dock}</div>`;
}

export function iosScene(input: SceneInput, l: Labels, lang: Lang): Scene {
  const m = METRICS[lang];
  const extra = (m.actionLines - 2) * 16;
  /** The compact card's top and height, and how far it travels when it grows into the full sheet. */
  const cardTop = 477 - extra;
  const cardHeight = 387.700 + extra;
  const rise = cardTop - 66.700;
  const groupTop = 464.300 + extra;
  const { html: menuHtml, shareY } = menu(l, m);
  const taps: Tap[] = [
    { at: T[0], x: 344, y: 816 },
    { at: T[1], x: 334, y: shareY + 21 },
    { at: T[2], x: 333.300, y: cardTop + 298.300 },
    { at: T[3], x: 266, y: groupTop + 176 },
    { at: T[4], x: 352, y: 110 },
  ];
  const menuY = shareY + 96;
  const cardY = Math.min(cardTop + 263, 749);
  const listY = groupTop + 98;

  const html = `<div class="phone ios" style="width:${W}px;height:${H}px">
    ${home(input, l)}
    <div class="layer app" data-a style="transform-origin:${DOCK[0]}px ${DOCK[1]}px">
      <i class="layer" style="background:var(--page-bg)"></i>
      <span class="txt center clock" style="${box(52, 21.700, 44, 21.700)}">9:41</span>${glyph(GLYPH.status, 322, 25, 46, "statusglyph")}
      ${page(input, 24, 78, 340)}${bar(24, 660, 300, 10)}${bar(24, 684, 220, 10)}${bar(24, 708, 262, 10)}
      <div class="layer bar" data-a>
        ${glass(34, 792, 48, 48, glyph(GLYPH.back, 12, 12, 24, "faint"))}
        ${glass(90, 792, 222, 48, `${glyph(GLYPH.reader, 12, 12, 24)}<span class="txt center host" style="${box(46, 13.500, 132, 21)}"><bdi>${esc(input.host)}</bdi></span>${glyph(GLYPH.reload, 190, 14, 20)}`)}
        ${glass(320, 792, 48, 48, `${glyph(GLYPH.dots, 12, 12, 24)}<i class="hl hl1" data-a style="inset:2px;border-radius:50%"></i>`)}
      </div>
      ${menuHtml}${more(l, groupTop)}${card(input, l, m, cardHeight)}${confirm(input, l, m)}
    </div>${FINGER}</div>`;

  const down = (y: number) => `translateY(${y}px)`;
  const across = (x: number) => `translateX(${x}px)`;
  const grow = [T[2] + 0.2, T[2] + 0.75] as const;
  const tracks: Track[] = [
    {
      sel: ".cam",
      prop: "transform",
      keys: [
        [0, look(201, 749, Z)],
        [T[0] + 0.15, look(201, 749, Z), EASE.inOut],
        [T[0] + 0.8, look(201, menuY, Z)],
        [T[1] + 0.2, look(201, menuY, Z), EASE.inOut],
        [T[1] + 0.85, look(201, cardY, Z)],
        [T[2] + 0.2, look(201, cardY, Z), EASE.inOut],
        [T[2] + 0.85, look(201, listY, Z)],
        [T[3] + 0.2, look(201, listY, Z), EASE.inOut],
        [T[3] + 0.85, look(201, 198, Z)],
        [T[4] + 0.3, look(201, 198, Z), EASE.inOut],
        [T[4] + 0.95, look(201, 152, Z)],
        [BACK, look(201, 152, Z), EASE.inOut],
        [LENGTH, look(201, 749, Z)],
      ],
    },
    // Add: the app shrinks into Safari's place in the Dock, and the Home Screen is there.
    { sel: ".app", prop: "opacity", keys: [[T[4] + 0.45, "1", "ease-in"], [T[4] + 0.7, "0"], [BACK, "0", "ease-out"], [BACK + 0.45, "1"]] },
    { sel: ".app", prop: "transform", keys: [[T[4] + 0.25, "scale(1)", "cubic-bezier(0.4, 0, 0.6, 1)"], [T[4] + 0.7, "scale(0.12)"], [RESET, "scale(0.12)", EASE.hold], [RESET + 0.01, "scale(1)"]] },
    // The menu grows out of "•••", and the toolbar gives way to it.
    shown(".menu", T[0] + 0.12, T[1] + 0.22, 0.16, 0.18),
    { sel: ".menu", prop: "transform", keys: [[T[0] + 0.12, "scale(0.3)", EASE.out], [T[0] + 0.5, "scale(1)"], [RESET, "scale(1)", EASE.hold]] },
    { sel: ".bar", prop: "opacity", keys: [[T[0] + 0.12, "1", "ease-out"], [T[0] + 0.3, "0"], [RESET, "0", EASE.hold], [RESET + 0.01, "1"]] },
    { sel: ".card", prop: "transform", keys: [[T[1] + 0.25, down(rise + 430), EASE.out], [T[1] + 0.8, down(rise)], [grow[0], down(rise), EASE.out], [grow[1], down(0)], [RESET, down(0), EASE.hold], [RESET + 0.01, down(rise + 430)]] },
    ...SPREAD.map((x, i): Track => ({ sel: `.c${i}`, prop: "transform", keys: [[grow[0], across(0), EASE.out], [grow[1], across(x)], [RESET, across(x), EASE.hold], [RESET + 0.01, across(0)]] })),
    { sel: ".cardbg", prop: "opacity", keys: [[grow[0], "1", "ease-out"], [grow[0] + 0.3, "0"], [RESET, "0", EASE.hold], [RESET + 0.01, "1"]] },
    { sel: ".sheetbg", prop: "transform", keys: [[grow[0], down(rise), EASE.out], [grow[1], down(0)], [RESET, down(0), EASE.hold], [RESET + 0.01, down(rise)]] },
    { sel: ".sheetbg", prop: "opacity", keys: [[grow[0], "0", "ease-out"], [grow[0] + 0.25, "1"], [RESET, "1", EASE.hold], [RESET + 0.01, "0"]] },
    { sel: ".vm", prop: "opacity", keys: [[T[2] + 0.25, "1"], [T[2] + 0.4, "0"], [RESET, "0", EASE.hold], [RESET + 0.01, "1"]] },
    { sel: ".vl", prop: "opacity", keys: [[T[2] + 0.25, "0"], [T[2] + 0.4, "1"], [RESET, "1", EASE.hold], [RESET + 0.01, "0"]] },
    { sel: ".a2hs", prop: "transform", keys: [[T[3] + 0.22, down(830), EASE.out], [T[3] + 0.8, down(0)], [RESET, down(0), EASE.hold], [RESET + 0.01, down(830)]] },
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
      { at: T[0] + 0.1, focus: [290, 816], zoom: 0.62 },
      { at: T[1] + 0.12, focus: [247, shareY + 34], zoom: 0.5 },
      { at: T[2] + 0.12, focus: [300, cardTop + 290], zoom: 0.62 },
      { at: T[3] + 0.12, focus: [160, groupTop + 160], zoom: 0.5 },
      { at: T[4] + 0.12, focus: [300, 160], zoom: 0.52 },
      { at: POP + 0.9, focus: [NEW[0] + 32, NEW[1] + 10], zoom: 0.58 },
    ],
    steps: [l.a11y.more, l.ios.share, l.ios.viewMore, l.ios.addToHome, l.ios.add],
  };
}

const CSS = `
.ios{font-family:-apple-system,"SF Pro Text",system-ui,sans-serif;border-radius:56px;
  --glass:#f1f1f1;--menu:#f7f7f7;--card:#f6f5f4;--sheet:#fafaf9;--fill:rgba(0,0,0,.115);--groupfill:rgba(0,0,0,.056);--xbtn:#fbfbff;--ios-accent:#0088ff}
.dark .ios{--glass:#191919;--menu:#121212;--card:#121311;--sheet:#2d2e2d;--fill:rgba(255,255,255,.115);--groupfill:rgba(255,255,255,.13);--xbtn:#252527;--ios-accent:#4693ff}
.ios .clock{font-weight:600;font-size:17px;line-height:21.700px;text-align:center}
.ios .center{text-align:center}
.ios .dim{color:var(--label2)}
.ios .faint{color:var(--label3)}
.ios .glass{border-radius:99px;background:var(--glass);box-shadow:0 0 0 .5px var(--line),0 6px 18px rgba(0,0,0,.1)}
.ios .glass.plain{box-shadow:0 0 0 .5px var(--line)}
.ios .glass.x{background:var(--xbtn)}
.ios .host{direction:rtl;text-overflow:clip;font-size:15px}
.ios .menu{border-radius:28px;background:var(--menu);box-shadow:0 0 0 .5px var(--line),0 18px 50px rgba(0,0,0,.22);opacity:0}
.ios .sep{background:var(--sep)}
.ios .card{transform:translateY(840px)}
.ios .cardbg{inset:0;border-radius:38px;background:var(--card);box-shadow:0 0 0 .5px var(--line),0 -6px 40px rgba(0,0,0,.14)}
.ios .col{inset:0}
.ios .two{font-size:12px;line-height:15px;white-space:normal;text-align:center}
.ios .thumb{border-radius:14px;background:var(--thumb);box-shadow:0 2px 10px rgba(0,0,0,.14)}
.ios .pill{border-radius:18px;background:var(--fill);display:flex;align-items:center;gap:6px;padding:0 11px 0 13px}
.ios .pill span,.ios .addbtn span,.ios .searchpill span{position:static;white-space:nowrap}
.ios .tile{border-radius:15px;background:var(--fill)}
.ios .round{border-radius:50%;background:var(--fill)}
.ios .vl{opacity:0}
.ios .sheetbg{border-radius:38px 38px 0 0;background:var(--sheet);opacity:0}
.ios .group{border-radius:26px;background:var(--groupfill);overflow:hidden}
.ios .a2hs{border-radius:38px 38px 0 0;background:var(--grouped);box-shadow:0 -10px 40px rgba(0,0,0,.16);transform:translateY(830px)}
.ios .cell{background:var(--cell);overflow:hidden}
.ios .addbtn{border-radius:21px;background:var(--ios-accent);color:#fff;font-weight:600;overflow:hidden;min-width:62px;padding:0 16px;display:flex;align-items:center;justify-content:center}
.ios .addbtn .hl{background:rgba(0,0,0,.28)}
.ios .switch{border-radius:14px;background:var(--ios-on)}
.ios .switch i{border-radius:12px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25)}
.mask-ios{-webkit-mask:var(--mask-ios) center/100% 100% no-repeat;mask:var(--mask-ios) center/100% 100% no-repeat}
.ios .wall{background:var(--wall)}
.ios .home .clock,.ios .onwall,.ios .newlabel{color:var(--wall-label)}
.ios .home .sk{background:var(--wall-skeleton)}
.ios .other.t1{background:var(--tone1)}.ios .other.t2{background:var(--tone2)}.ios .other.t3{background:var(--tone3)}
.ios .newicon{opacity:0}
.ios .newlabel{font-size:12px;font-weight:500;opacity:0}
.ios .searchpill{border-radius:18px;background:var(--wall-glass);color:var(--wall-label);left:0;right:0;margin:0 auto;width:fit-content;display:flex;align-items:center;gap:4px;padding:0 12px 0 11px;font-size:12px}
.ios .dock{border-radius:34px;background:var(--wall-glass)}
`;
