import { androidScene } from "./android.ts";
import { detect, IOS_MIN, type Detected, type Platform } from "./detect.ts";
import { MASK } from "./glyphs.ts";
import { iosScene } from "./ios.ts";
import { LABELS, pickLang, type Lang } from "./labels.ts";
import { FRAME, look, type Scene, type Still } from "./scene.ts";
import { compile } from "./timeline.ts";

export { detect, IOS_MIN, type Detected, type Platform } from "./detect.ts";
export { LABELS, LANGS, pickLang, type Lang } from "./labels.ts";

/**
 * `<install-guide>`: how to put this app on the Home Screen, shown rather than told. A short loop of the
 * real steps in the visitor's own browser (Safari on an iPhone, Chrome on Android), redrawn in HTML and CSS
 * with the app's name, icon and address in it.
 *
 * Attributes:
 * - `name`: the app's name as it will read under the icon. `long-name`: the manifest's `name`, which is
 *   what Chrome's install dialog shows (defaults to `name`).
 * - `icon`: a full-bleed square image; each platform's mask is applied here.
 * - `host`: the address as the browser shows it (defaults to this page's).
 * - `platform`: `auto` (default), `ios` or `android`. `version`: the browser's major version (Safari's or
 *   Chrome's); found automatically, and worth setting only in a demo.
 * - `lang`: `en`, `de` or `es`; by default the page's language.
 * - `theme`: `auto` (default, follows the system), `light` or `dark`.
 * - `motion`: `full`, `light` (the frames fade into each other: nothing but opacity), `none` (the frames
 *   side by side, numbered, still). By default `none` when the visitor asked for less motion, else `full`.
 *
 * Where there is no guide to show (a desktop browser, an iPad, another browser), the element shows its own
 * children instead: put the fallback line there. `data-state` says which: `guide` or `fallback`.
 *
 * Colours an app can set (all optional): `--install-guide-bg`, `--install-guide-radius`,
 * `--install-guide-page-bg`, `--install-guide-page-fg` (the app's own page inside the drawn browser),
 * `--install-guide-display` (the font of the app's name on that page and of the storyboard's numbers).
 */
export type Motion = "full" | "light" | "none";

const ATTRS = ["name", "long-name", "icon", "host", "platform", "version", "lang", "theme", "motion"] as const;
const LATEST: Record<Platform, number> = { ios: 26, android: 133 };

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)");
const darkScheme = () => matchMedia("(prefers-color-scheme: dark)");

const Base = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

export class InstallGuideElement extends Base {
  static observedAttributes = ATTRS;
  #root = this.attachShadow({ mode: "open" });
  #queued = false;
  #resize?: ResizeObserver;
  #visible?: IntersectionObserver;
  #media: [MediaQueryList, () => void][] = [];

  connectedCallback() {
    const again = () => this.#render();
    this.#media = [reducedMotion(), darkScheme()].map((query) => [query, again]);
    for (const [query, listener] of this.#media) query.addEventListener("change", listener);
    this.#render();
  }

  disconnectedCallback() {
    for (const [query, listener] of this.#media) query.removeEventListener("change", listener);
    this.#resize?.disconnect();
    this.#visible?.disconnect();
  }

  attributeChangedCallback() {
    if (this.#queued || !this.isConnected) return;
    this.#queued = true;
    queueMicrotask(() => {
      this.#queued = false;
      if (this.isConnected) this.#render();
    });
  }

  /** The guide this element shows, if any. (Methods, not getters: React assigns to any property it finds on a custom element.) */
  #guide(): Detected | undefined {
    const platform = this.getAttribute("platform") ?? "auto";
    const version = Number(this.getAttribute("version")) || undefined;
    if (platform === "ios" || platform === "android") {
      const v = version ?? LATEST[platform];
      return platform === "ios" && v < IOS_MIN ? undefined : { platform, version: v };
    }
    const found = detect();
    return found && { platform: found.platform, version: version ?? found.version };
  }

  #motion(): Motion {
    const asked = this.getAttribute("motion");
    if (asked === "full" || asked === "light" || asked === "none") return asked;
    return reducedMotion().matches ? "none" : "full";
  }

  #language(): Lang {
    const own = this.getAttribute("lang");
    return pickLang(own && own !== "auto" ? own : document.documentElement.lang || navigator.language);
  }

  #render() {
    this.#resize?.disconnect();
    this.#visible?.disconnect();
    const guide = this.#guide();
    this.dataset.state = guide ? "guide" : "fallback";
    if (!guide) {
      this.#root.innerHTML = "<slot></slot>";
      return;
    }

    
    const name = this.getAttribute("name") ?? document.title;
    const input = { name, longName: this.getAttribute("long-name") ?? name, icon: this.getAttribute("icon") ?? "", host: this.getAttribute("host") ?? location.host };
    const lang = this.#language();
    const labels = LABELS[lang];
    const scene = guide.platform === "ios" ? iosScene(input, labels, lang) : androidScene(input, labels, guide.version);
    const motion = this.#motion();
    const theme = this.getAttribute("theme");
    const dark = theme === "dark" || (theme !== "light" && darkScheme().matches);
    const said = `${labels.a11y.tap} ${scene.steps.join(`, ${labels.a11y.then} `)}.`;

    this.#root.innerHTML = `<style>${SHELL}${scene.css}${compile(scene.tracks, scene.length, "ig")}${motion === "light" ? lightCss(scene) : ""}</style>
      <div class="stage ${dark ? "dark" : ""} ${motion}" role="img" aria-label="${said.replace(/"/g, "&quot;")}" style='--icon:url("${encodeURI(input.icon).replace(/'/g, "%27")}");--mask-wikipedia:${MASK.wikipedia};--mask-ios:${MASK.ios}'>
        <div class="fit">${motion === "full" ? view(scene) : motion === "light" ? layers(scene) : storyboard(scene)}</div>
      </div>`;

    const stage = this.#root.querySelector<HTMLElement>(".stage")!;
    const fit = this.#root.querySelector<HTMLElement>(".fit")!;
    const size = () => {
      const width = stage.clientWidth;
      if (width) fit.style.zoom = String(width / FRAME.w);
    };
    size();
    if (typeof ResizeObserver !== "undefined") (this.#resize = new ResizeObserver(size)).observe(stage);
    // Out of sight, nothing moves: no frames drawn behind a closed sheet or below the fold.
    if (motion !== "none" && typeof IntersectionObserver !== "undefined") {
      this.#visible = new IntersectionObserver(([entry]) => stage.classList.toggle("off", !entry?.isIntersecting));
      this.#visible.observe(stage);
    }
  }
}

const view = (scene: Scene) => `<div class="view"><div class="cam" data-a>${scene.html}</div></div>`;

/** The light tier: the stills, one over the other, each fading in at its turn. Only opacity ever changes. */
const layers = (scene: Scene) => scene.stills.map((still, i) => `<div class="view lay lay${i} still" style="--at:${-still.at}s"><div class="cam" data-a>${scene.html}</div></div>`).join("");

function lightCss(scene: Scene): string {
  const { length, stills } = scene;
  const each = length / stills.length;
  const pct = (t: number) => `${+((t / length) * 100).toFixed(3)}%`;
  return stills
    .slice(1)
    .map((_, n) => {
      const i = n + 1;
      const start = i * each;
      return `@keyframes lay${i}{0%,${pct(start)}{opacity:0}${pct(start + 0.4)},${pct(length - 0.4)}{opacity:1}100%{opacity:0}}.lay${i}{animation:lay${i} ${length}s ease-in-out infinite both}`;
    })
    .join("");
}

/** Less motion asked for: the same moments as numbered still frames, side by side. */
function storyboard(scene: Scene): string {
  const count = scene.stills.length;
  const cols = count <= 3 ? count : count === 4 ? 2 : 3;
  const rows = Math.ceil(count / cols);
  const gap = 6;
  const w = (FRAME.w - gap * (cols - 1)) / cols;
  const h = (FRAME.h - gap * (rows - 1)) / rows;
  return scene.stills
    .map((still, i) => {
      const x = (i % cols) * (w + gap);
      const y = Math.floor(i / cols) * (h + gap);
      return `<div class="frame still" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;--at:${-still.at}s">
        <div class="cam fixed" style="transform:${aim(still, scene, w, h)}">${scene.html}</div><b class="num">${i + 1}</b></div>`;
    })
    .join("");
}

/** A still's camera: its subject in the middle, but never looking past the phone's edge. */
function aim(still: Still, scene: Scene, w: number, h: number): string {
  const within = (focus: number, seen: number, total: number) => (seen >= total ? total / 2 : Math.min(Math.max(focus, seen / 2), total - seen / 2));
  const x = within(still.focus[0], w / still.zoom, scene.w);
  const y = within(still.focus[1], h / still.zoom, scene.h);
  return look(x, y, still.zoom, { w, h });
}

const LIGHT = `--page:#fff;--label:#000;--label2:rgba(60,60,67,.6);--label3:rgba(60,60,67,.3);--glass:rgba(255,255,255,.94);--line:rgba(0,0,0,.1);--menu:#fbfbfd;--sheet:#fff;--thumb:#fff;--fill:rgba(120,120,128,.14);--sep:rgba(60,60,67,.14);--grouped:#f2f2f7;--cell:#fff;--chrome:#f3f3f6;--skeleton:rgba(120,120,128,.2);--press:rgba(120,120,128,.3);--finger:rgba(110,110,118,.24);--finger-ring:rgba(60,60,67,.55);--wall:linear-gradient(160deg,#ecedf0,#c6c9d0);--wall-label:#111;--wall-skeleton:rgba(0,0,0,.2);--wall-glass:rgba(255,255,255,.55);--tone1:#fff;--tone2:#8e9096;--tone3:#2b2c30;--stage:#ededf0;--edge:rgba(0,0,0,.12)`;
const DARK = `--page:#000;--label:#fff;--label2:rgba(235,235,245,.6);--label3:rgba(235,235,245,.3);--glass:rgba(44,44,46,.95);--line:rgba(255,255,255,.14);--menu:#242426;--sheet:#1c1c1e;--thumb:#2c2c2e;--fill:rgba(120,120,128,.3);--sep:rgba(235,235,245,.14);--grouped:#1c1c1e;--cell:#2c2c2e;--chrome:#1f1f22;--skeleton:rgba(160,160,170,.26);--press:rgba(210,210,220,.26);--finger:rgba(225,225,235,.28);--finger-ring:rgba(255,255,255,.75);--wall:linear-gradient(160deg,#2b2c31,#0f1013);--wall-label:#fff;--wall-skeleton:rgba(255,255,255,.3);--wall-glass:rgba(255,255,255,.13);--tone1:#e9e9ee;--tone2:#6d6f76;--tone3:#3a3b40;--stage:#161618;--edge:rgba(255,255,255,.16)`;

const SHELL = `
:host{display:block}
.stage{${LIGHT};--ios-accent:#0a84ff;--ios-on:#34c759;--android-accent:#445e91;
  --page-bg:var(--install-guide-page-bg,var(--page));--page-fg:var(--install-guide-page-fg,var(--label));--display:var(--install-guide-display,inherit);
  position:relative;aspect-ratio:16/10;width:100%;overflow:hidden;border-radius:var(--install-guide-radius,20px);background:var(--install-guide-bg,var(--stage));contain:layout paint;user-select:none;-webkit-user-select:none;pointer-events:none}
.stage.dark{${DARK};--android-accent:#aac7ff}
.stage.none{background:none;border-radius:0}
.fit{position:absolute;left:0;top:0;width:${FRAME.w}px;height:${FRAME.h}px}
.view{position:absolute;inset:0;overflow:hidden}
.cam{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}
.phone{box-shadow:0 0 0 1px var(--edge)}
.frame{position:absolute;overflow:hidden;border-radius:12px;background:var(--stage);box-shadow:inset 0 0 0 1px var(--edge)}
.num{position:absolute;left:6px;bottom:6px;min-width:20px;height:20px;border-radius:10px;background:var(--label);color:var(--page);font-family:var(--display);font-weight:800;font-size:12px;line-height:20px;text-align:center;font-variant-numeric:tabular-nums}
.still *,.cam.fixed{animation-play-state:paused!important;animation-delay:var(--at)!important}
.cam.fixed{animation:none!important;will-change:auto}
.lay{opacity:1}
.off [data-a],.off .lay{animation-play-state:paused!important}
`;

/** Registers `<install-guide>` (or another tag name). Importing this module does it once, in a browser. */
export function defineInstallGuide(tag = "install-guide") {
  if (typeof customElements !== "undefined" && !customElements.get(tag)) customElements.define(tag, InstallGuideElement);
}
defineInstallGuide();
