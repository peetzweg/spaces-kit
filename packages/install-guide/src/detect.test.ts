import assert from "node:assert/strict";
import { test } from "node:test";
import { detect } from "./detect.ts";
import { ANDROID_RENAMED_IN, LABELS, LANGS, androidMenuLabel, pickLang } from "./labels.ts";

const ua = (userAgent: string) => detect({ userAgent });

test("Safari on an iPhone gets the iOS guide, with Safari's version", () => {
  assert.deepEqual(ua("Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1"), { platform: "ios", version: 27 });
  assert.deepEqual(ua("Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1"), { platform: "ios", version: 26 });
});

test("no guide where the drawn steps would be wrong: old Safari, other iOS browsers, in-app browsers, iPad, desktop", () => {
  assert.equal(ua("Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1"), undefined);
  assert.equal(ua("Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/152.0.0.0 Mobile/15E148 Safari/604.1"), undefined);
  assert.equal(ua("Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"), undefined);
  assert.equal(ua("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15"), undefined);
  assert.equal(ua("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36"), undefined);
});

test("Chrome on Android gets the Android guide; Firefox, Samsung Internet and WebViews don't", () => {
  assert.deepEqual(ua("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36"), { platform: "android", version: 133 });
  assert.equal(ua("Mozilla/5.0 (Android 16; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0"), undefined);
  assert.equal(ua("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36"), undefined);
  assert.equal(ua("Mozilla/5.0 (Linux; Android 16; Pixel 10a Build/X; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/152.0.0.0 Mobile Safari/537.36"), undefined);
});

test("every language has every label, and none is left in English by accident", () => {
  for (const lang of LANGS) {
    for (const group of ["ios", "android", "a11y"] as const) {
      for (const [key, value] of Object.entries(LABELS[lang][group])) {
        assert.ok(value.trim(), `${lang}.${group}.${key}`);
        if (lang !== "en") assert.notEqual(value, (LABELS.en[group] as Record<string, string>)[key], `${lang}.${group}.${key} is the English`);
      }
    }
  }
});

test("the language falls back to English, and a region doesn't matter", () => {
  assert.equal(pickLang("de-AT"), "de");
  assert.equal(pickLang("es"), "es");
  assert.equal(pickLang("fr"), "en");
  assert.equal(pickLang(undefined), "en");
});

test("Chrome's menu item is the old name before 150 and the new one from 150", () => {
  assert.equal(androidMenuLabel(LABELS.en, ANDROID_RENAMED_IN - 1), "Add to Home screen");
  assert.equal(androidMenuLabel(LABELS.en, ANDROID_RENAMED_IN), "Install and create shortcut");
  assert.equal(androidMenuLabel(LABELS.de, 133), "Zum Startbildschirm hinzufügen");
});
