/**
 * Looks at the guide from outside: plays every variant in Chrome (and WebKit, if installed), checks what can
 * be checked by a machine, and writes stills and short recordings to look at.
 *
 *   pnpm -F @spaces-kit/install-guide dev          # the demo, on 5186
 *   pnpm -F @spaces-kit/install-guide shots        # OUT=/tmp/install-guide by default; VIDEO=1 for recordings
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { chromium, webkit, type Page } from "playwright-core";

const BASE = process.env.BASE ?? "http://localhost:5186";
const OUT = process.env.OUT ?? "/tmp/install-guide";
const VIDEO = process.env.VIDEO === "1";
mkdirSync(OUT, { recursive: true });

let failed = 0;
const check = (what: string, ok: boolean, detail?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? "✓" : "✗"} ${what}${ok || detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};

const url = (q: Record<string, string>) => `${BASE}/?${new URLSearchParams(q)}`;
const guide = (page: Page, n = 0) => page.locator("install-guide").nth(n);

/** Stops every animation in the guide at `seconds`. */
const seek = (page: Page, seconds: number, n = 0) =>
  page.evaluate(
    ([t, i]) => {
      for (const a of document.querySelectorAll("install-guide")[i!]!.shadowRoot!.getAnimations()) {
        a.pause();
        a.currentTime = t! * 1000;
      }
    },
    [seconds, n],
  );

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 430, height: 900 }, deviceScaleFactor: 3 });
const page = await context.newPage();
page.on("pageerror", (e) => check(`no script error (${e.message})`, false));

for (const platform of ["ios", "android"]) {
  for (const version of platform === "ios" ? ["26"] : ["133", "152"]) {
    for (const lang of ["en", "de", "es"]) {
      for (const theme of ["light", "dark"]) {
        const tag = `${platform}${version}-${lang}-${theme}`;
        await page.emulateMedia({ colorScheme: theme as "light" | "dark" });
        await page.goto(url({ platform, version, lang, theme, motion: "full", only: "0" }));
        await page.waitForFunction(() => document.querySelector("install-guide")?.shadowRoot?.querySelector(".cam"));
        const facts = await page.evaluate(() => {
          const root = document.querySelector("install-guide")!.shadowRoot!;
          const animations = root.getAnimations();
          const props = new Set<string>();
          const durations = new Set<number>();
          for (const a of animations) {
            durations.add(Number(a.effect!.getComputedTiming().duration));
            for (const frame of (a.effect as KeyframeEffect).getKeyframes()) for (const key of Object.keys(frame)) if (!["offset", "easing", "composite", "computedOffset"].includes(key)) props.add(key);
          }
          const stage = root.querySelector<HTMLElement>(".stage")!;
          const rect = stage.getBoundingClientRect();
          // Words that don't fit their measured box would be cut off: the German and Spanish labels are longer.
          const cut = [...root.querySelectorAll<HTMLElement>(".txt")].filter((el) => el.scrollWidth > el.clientWidth + 1 && !el.classList.contains("host") && !el.classList.contains("faint") && !el.classList.contains("clip")).map((el) => el.textContent);
          return { count: animations.length, props: [...props].sort(), durations: [...durations], ratio: rect.width / rect.height, label: stage.getAttribute("aria-label"), cut, state: document.querySelector("install-guide")!.getAttribute("data-state") };
        });
        check(`${tag}: plays, and only transform and opacity ever change`, facts.count > 10 && facts.props.join() === "opacity,transform", facts.props);
        check(`${tag}: every animation has the loop's one length`, facts.durations.length === 1, facts.durations);
        check(`${tag}: the frame is 16:10`, Math.abs(facts.ratio - 1.6) < 0.01, facts.ratio);
        check(`${tag}: no label is cut off`, facts.cut.length === 0, facts.cut);
        check(`${tag}: the steps are there in words for a screen reader`, (facts.label ?? "").length > 20, facts.label);
        if (lang !== "es") {
          const length = facts.durations[0]! / 1000;
          if (VIDEO && version !== "152" && lang !== "es") {
            const dir = `${OUT}/frames-${tag}`;
            rmSync(dir, { recursive: true, force: true });
            mkdirSync(dir, { recursive: true });
            const fps = 30;
            for (let f = 0; f < length * fps; f++) {
              await seek(page, f / fps);
              await guide(page).screenshot({ path: `${dir}/${String(f).padStart(4, "0")}.png` });
            }
            execFileSync("ffmpeg", ["-v", "error", "-y", "-framerate", String(fps), "-i", `${dir}/%04d.png`, "-vf", "scale=780:-2", "-pix_fmt", "yuv420p", "-crf", "20", `${OUT}/${tag}.mp4`]);
            rmSync(dir, { recursive: true, force: true });
          }
        }
        // The still frames, as someone who asked for less motion gets them.
        await page.goto(url({ platform, version, lang, theme, motion: "none", only: "0" }));
        await page.waitForFunction(() => document.querySelector("install-guide")?.shadowRoot?.querySelector(".frame"));
        const still = await page.evaluate(() => {
          const root = document.querySelector("install-guide")!.shadowRoot!;
          return { cells: root.querySelectorAll(".frame").length, running: root.getAnimations().filter((a) => a.playState === "running").length };
        });
        check(`${tag}: less motion gets numbered still frames, and nothing runs`, still.cells >= 3 && still.running === 0, still);
        await guide(page).screenshot({ path: `${OUT}/${tag}-storyboard.png` });
      }
    }
  }
}

// The light tier: frames fade into each other.
await page.goto(url({ platform: "ios", lang: "en", theme: "light", motion: "light", only: "0" }));
await page.waitForFunction(() => document.querySelector("install-guide")?.shadowRoot?.querySelector(".lay"));
const light = await page.evaluate(() => {
  const root = document.querySelector("install-guide")!.shadowRoot!;
  const running = root.getAnimations().filter((a) => a.playState === "running");
  const props = new Set<string>();
  for (const a of running) for (const frame of (a.effect as KeyframeEffect).getKeyframes()) for (const key of Object.keys(frame)) if (!["offset", "easing", "composite", "computedOffset"].includes(key)) props.add(key);
  return { running: running.length, props: [...props] };
});
check("light tier: the only thing running is opacity", light.running > 0 && light.props.join() === "opacity", light);

// A browser with no guide shows the element's own children.
await page.goto(url({ platform: "auto", lang: "en", theme: "light", motion: "full" }));
const fallback = await page.evaluate(() => ({ state: document.querySelector("install-guide")!.getAttribute("data-state"), text: document.querySelector("install-guide")!.textContent }));
check("a desktop browser gets the fallback line, not a guide", fallback.state === "fallback" && /Fallback/.test(fallback.text ?? ""), fallback);

// Three apps, one element.
await page.setViewportSize({ width: 1180, height: 760 });
for (const theme of ["light", "dark"] as const) {
  await page.emulateMedia({ colorScheme: theme });
  for (const platform of ["ios", "android"]) {
    await page.goto(url({ platform, lang: "en", theme, motion: "full" }));
    await page.waitForFunction(() => document.querySelectorAll("install-guide")[2]?.shadowRoot?.querySelector(".cam"));
    for (let n = 0; n < 3; n++) await seek(page, platform === "ios" ? 9.2 : 6.6, n);
    await page.screenshot({ path: `${OUT}/demo-${platform}-${theme}.png` });
  }
}

// Key moments, one image per step, for the side-by-side with the real thing.
await page.setViewportSize({ width: 430, height: 900 });
for (const [lang, theme] of [["en", "light"], ["de", "dark"]] as const) {
  await page.emulateMedia({ colorScheme: theme });
  for (const [platform, times] of [["ios", [1.05, 2.3, 3.9, 5.5, 7.1, 9.2]], ["android", [0.9, 2.6, 4.3, 6.6]]] as const) {
    await page.goto(url({ platform, lang, theme, motion: "full", only: "0" }));
    await page.waitForFunction(() => document.querySelector("install-guide")?.shadowRoot?.querySelector(".cam"));
    for (const [i, t] of times.entries()) {
      await seek(page, t);
      await guide(page).screenshot({ path: `${OUT}/${platform}-${lang}-${theme}-step${i + 1}.png` });
    }
  }
}
await browser.close();

// WebKit is what an iPhone runs: the same page must come up there with its masks and its zoom.
try {
  const safari = await webkit.launch();
  const p = await (await safari.newContext({ viewport: { width: 430, height: 900 }, deviceScaleFactor: 3 })).newPage();
  await p.goto(url({ platform: "ios", lang: "de", theme: "light", motion: "full", only: "0" }));
  await p.waitForFunction(() => document.querySelector("install-guide")?.shadowRoot?.querySelector(".cam"));
  await seek(p, 5.5);
  await guide(p).screenshot({ path: `${OUT}/webkit-ios-de.png` });
  const ok = await p.evaluate(() => {
    const root = document.querySelector("install-guide")!.shadowRoot!;
    const fit = root.querySelector<HTMLElement>(".fit")!.getBoundingClientRect();
    const stage = root.querySelector<HTMLElement>(".stage")!.getBoundingClientRect();
    return { fills: Math.abs(fit.width - stage.width) < 1, animations: root.getAnimations().length };
  });
  check("WebKit: the frame fills its box and the animations exist", ok.fills && ok.animations > 10, ok);
  await safari.close();
} catch (e) {
  console.log(`– WebKit isn't installed here (${(e as Error).message.split("\n")[0]}): skipped.`);
}

console.log(failed ? `\n${failed} failed` : `\nall passed; images in ${OUT}`);
process.exit(failed ? 1 : 0);
