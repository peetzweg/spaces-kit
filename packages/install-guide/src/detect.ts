/** Which guide a browser gets. `version` is the browser's major version: Safari's on iOS, Chrome's on Android. */
export type Platform = "ios" | "android";
export interface Detected {
  platform: Platform;
  version: number;
}

/** The oldest Safari whose toolbar and share sheet the iOS guide draws (iOS 26, the first with the floating toolbar). */
export const IOS_MIN = 26;

interface NavigatorLike {
  userAgent: string;
  maxTouchPoints?: number;
  standalone?: boolean;
}

/**
 * The guide for this browser, or `undefined` when there is none to show: a desktop browser (it has its own
 * install button), an iPad (its toolbar is laid out differently), a browser on iOS that isn't Safari, Safari
 * before iOS 26, and Android browsers other than Chrome, whose menus differ.
 */
export function detect(nav: NavigatorLike = navigator): Detected | undefined {
  const ua = nav.userAgent;
  if (/iPhone|iPod/.test(ua)) {
    // Chrome, Firefox, Edge and the rest say so; an in-app browser has no "Version/" and no way to add to the Home Screen.
    if (/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|GSA\//.test(ua)) return undefined;
    const version = Number(/Version\/(\d+)/.exec(ua)?.[1]);
    return version >= IOS_MIN ? { platform: "ios", version } : undefined;
  }
  if (/Android/.test(ua)) {
    if (/; wv\)|Firefox|SamsungBrowser|EdgA|OPR\/|DuckDuckGo/.test(ua)) return undefined;
    const version = Number(/Chrome\/(\d+)/.exec(ua)?.[1]);
    return version ? { platform: "android", version } : undefined;
  }
  return undefined;
}
