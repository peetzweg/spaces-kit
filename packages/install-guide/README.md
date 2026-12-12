# @spaces-kit/install-guide

How to put a web app on the Home Screen, shown instead of told: a short loop of the real steps in the visitor's own browser, redrawn in HTML and CSS with the app's name, icon and address in it. One web component, no dependencies, about 17 kB gzipped, for any web app.

> **Experimental.** The guide is young: its attributes, its look and the steps it draws may change between versions, and it is 0.x, so a minor version may break. Pin the version you use.

```html
<install-guide name="Open Cost Split" icon="/apple-touch-icon-180x180.png">
  In your browser's menu, choose "Add to Home Screen".
</install-guide>
```

```sh
pnpm add @spaces-kit/install-guide
```

```ts
import "@spaces-kit/install-guide"; // registers <install-guide>
```

That is all an app adds. The element works out the platform, the language (from `<html lang>`), light or dark, and how much may move. Where it has no guide to show, it shows its own children: the fallback line above.

![Ours next to the real thing, iOS](docs/compare-ios.jpg)

## What it shows

| Browser | Steps drawn | Loop |
| --- | --- | --- |
| Safari on an iPhone, iOS 26 and 27 | "•••" → Share → View More → Add to Home Screen → Add → Safari shrinks into the Dock and the icon is there | 10.6 s |
| Chrome on Android | ⋮ → "Add to Home screen" (Chrome 150 and later: "Install and create shortcut") → the "Install app" dialog → Install → the icon lands | 8.2 s |
| anything else | the element's children (desktop browsers, iPads, Safari before iOS 26, Chrome or Firefox on iOS, Firefox and Samsung Internet on Android, in-app browsers) | |

On Android, show the guide only when Chrome has **not** offered `beforeinstallprompt`. When it has, a real Install button is better than any picture of one.

## Attributes

| Attribute | Default | |
| --- | --- | --- |
| `name` | the page's title | The name under the icon. Keep it to what iOS shows without cutting it off (about 12 characters; longer names are cut with "…"). |
| `long-name` | `name` | The manifest's `name`. Chrome's install dialog shows this one, not `short_name`. |
| `icon` | | A full-bleed square image, no rounded corners. The element cuts it to each platform's shape. |
| `host` | `location.host` | The address as the browser shows it. |
| `platform` | `auto` | `ios`, `android` or `auto`. |
| `version` | found from the browser | Chrome's major version on Android (its menu item was renamed in 150). Only worth setting in a demo. |
| `lang` | `<html lang>`, then the browser's | `en`, `de`, `es`; anything else gets English. |
| `theme` | `auto` | `light`, `dark` or `auto` (the system's). |
| `motion` | `none` if the visitor asked for less motion, else `full` | `full`: the loop. `light`: the same moments fading into each other, nothing but opacity. `none`: the moments as numbered still frames, side by side. |

`data-state` on the element says what it ended up showing: `guide` or `fallback`.

Colours and type an app can set, all optional:

| Custom property | |
| --- | --- |
| `--install-guide-page-bg`, `--install-guide-page-fg` | The app's own page inside the drawn browser. |
| `--install-guide-display` | The font of the app's name on that page, and of the storyboard's numbers. |
| `--install-guide-bg`, `--install-guide-radius` | The frame around it all. |

In React (19 passes attributes to custom elements as they are):

```tsx
import "@spaces-kit/install-guide";
import type {} from "@spaces-kit/install-guide/react"; // types for the tag

<install-guide name={APP_NAME} icon="/apple-touch-icon-180x180.png" lang={language()} motion={tier}>
  {t("install.other")}
</install-guide>;
```

`detect()` from `@spaces-kit/install-guide/detect` answers "is there a guide for this browser?" without loading the element.

## How it is made

- **Drawn from measurements.** Every position in `src/ios.ts` and `src/android.ts` is a number read off the real UI: element frames from XCUITest on an iPhone 17 (iOS 26.5) in English, German and Spanish, and `uiautomator` bounds from Chrome 133 on Android 16. The labels are the system's own, read off the screen in each language. Colours are sampled from the screenshots, light and dark.
- **The words move things.** On iOS a label that wraps makes its menu or card taller, so the row to tap sits elsewhere in each language ("Teilen" is 40 points higher than "Share"). `METRICS` in `src/ios.ts` holds that per language; a new language needs its own measurement.
- **Don't trust the simulator's newest Safari for the toolbar.** The iOS 27.0 simulator shows a toolbar real phones don't have (three lines inside the address pill, a Tabs button instead of "•••"): it is behind feature flags that are on in the simulator. Check against a real phone, or switch the flags off (`Library/Preferences/FeatureFlags/Domain/Safari.plist` in the device's data, with `amr`, `me` and `nmw` disabled).
- **Ours.** No platform logos, wallpapers or symbol fonts. Glyphs are drawn in `src/glyphs.ts`; rows that aren't the one to find are grey bars, which also keeps the eye on the one that is.
- **Icons.** Wherever we draw an icon ourselves it has the Wikipedia squircle. On the drawn Home Screen it has that platform's own shape: Apple's rounded square, a circle on Android.
- **Motion is data.** A scene is a list of tracks: an element, `transform` or `opacity`, and its value at given seconds (`src/timeline.ts`). They compile to plain CSS keyframes of one shared length, so the loop runs with no script, only on the compositor, and any moment can be shown still by pausing with a negative delay. The storyboard and the light tier are the same scene, stopped.
- **Out of sight, it stops.** An IntersectionObserver pauses the loop when the element isn't on screen.

## Working on it

```sh
pnpm -F @spaces-kit/install-guide dev     # the demo with every input as a control, on :5186
pnpm -F @spaces-kit/install-guide test    # detection and labels
pnpm -F @spaces-kit/install-guide shots   # plays every variant in Chrome and WebKit, checks, writes images to /tmp/install-guide
VIDEO=1 pnpm -F @spaces-kit/install-guide shots   # and recordings
pnpm -F @spaces-kit/install-guide build   # dist/, for publishing
```

`shots` fails if anything but `transform` and `opacity` is animated, if a label doesn't fit its box in any language, if less motion still moves, or if the frame isn't 16:10.

When a browser changes its UI: record the new flow, read the frames, change the numbers in the scene, and add the version to `detect.ts` if the old one must still be drawn.

## Not in here

- **iPad, and Safari before iOS 26.** Different toolbars; nothing to measure them on here. They get the fallback line.
- **Other browsers** (Chrome on iOS, Firefox, Samsung Internet). Each has its own menu. Fallback line.
- **Android without a Google account.** There Chrome can't have the app packaged (a WebAPK) and makes a shortcut instead: after Install, Android asks once more with its own "Add to home screen" sheet, and the icon carries Chrome's badge. Seen in the emulator; not drawn. What is drawn is the signed-in path (Install, then the app is there), whose last step comes from Chrome's documentation, not from a device.
- **The keyboard on iOS's last sheet.** It is up in the real thing; the frame never looks that far down.

## License

[MIT](LICENSE)
