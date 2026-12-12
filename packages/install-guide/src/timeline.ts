/**
 * A scene's motion as data: per element, a property's value at given seconds. Compiled to plain CSS keyframes
 * that all share one duration, so everything loops in step with no script running, and any moment can be
 * shown still by pausing with a negative delay (the storyboard and the light tier are made that way).
 * Only `transform` and `opacity` are allowed: the compositor draws both on its own.
 */
export type Key = readonly [at: number, value: string, ease?: string];
export interface Track {
  sel: string;
  prop: "transform" | "opacity";
  keys: readonly Key[];
}

export const EASE = {
  /** A sheet arriving: quick off the mark, a long settle. */
  out: "cubic-bezier(0.32, 0.72, 0, 1)",
  /** The camera, and the finger: leaves and arrives gently. */
  inOut: "cubic-bezier(0.65, 0, 0.35, 1)",
  /** The one small pop. */
  pop: "cubic-bezier(0.34, 1.56, 0.64, 1)",
  hold: "step-end",
};

const pct = (t: number, length: number) => `${+((t / length) * 100).toFixed(3)}%`;

export function compile(tracks: readonly Track[], length: number, prefix: string): string {
  const names = new Map<string, string[]>();
  let css = "";
  tracks.forEach((track, i) => {
    const name = `${prefix}${i}`;
    names.set(track.sel, [...(names.get(track.sel) ?? []), name]);
    const keys = [...track.keys];
    const first = keys[0]!;
    const last = keys[keys.length - 1]!;
    if (first[0] > 0) keys.unshift([0, first[1], EASE.hold]);
    if (last[0] < length) keys.push([length, last[1]]);
    css += `@keyframes ${name}{${keys.map(([t, v, ease]) => `${pct(t, length)}{${track.prop}:${v};animation-timing-function:${ease ?? "linear"}}`).join("")}}`;
  });
  for (const [sel, list] of names) css += `${sel}{animation:${list.map((n) => `${n} ${length}s linear infinite both`).join(",")}}`;
  return css;
}

/** Fades something in at `from` and out at `to`. */
export const shown = (sel: string, from: number, to: number, fadeIn = 0.2, fadeOut = 0.2): Track => ({
  sel,
  prop: "opacity",
  keys: [
    [from, "0", "ease-out"],
    [from + fadeIn, "1"],
    [to, "1", "ease-in"],
    [to + fadeOut, "0"],
  ],
});
