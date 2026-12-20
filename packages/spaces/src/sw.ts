/**
 * `spaces-kit/sw`: push notifications in the app's service worker. The space sends structured messages
 * (`PushMessage`); the app's `render` turns one into a notification, in its own words and the device's
 * language. This module does the rest: shows it, always (iOS revokes a web app's permission when a push
 * shows nothing), opens the app at the right place when it's tapped, and keeps the app badge.
 *
 *   // the app's own worker (vite-plugin-pwa `strategies: "injectManifest"`, or any worker you bundle)
 *   import { handlePush } from "spaces-kit/sw";
 *   handlePush({ render: (message, { shown }) => ({ title: message.space.title ?? "Notes", body: "…", url: `/s/${message.space.id}` }) });
 */
import { PUSH_OPEN_MESSAGE, type PushMessage } from "./protocol.js";

/** What `render` returns: a notification's title, where tapping it goes, and any `NotificationOptions`. */
export interface Rendered extends NotificationOptions {
  title: string;
  /** Opened (or, in an open window, passed to `onPushOpen`) when it's tapped. Default: the worker's scope. */
  url?: string;
}

export interface RenderContext {
  /** This space's notifications with the same tag still on screen (maybe none), to merge into ("Anna added 3 expenses"). */
  shown: readonly Notification[];
  /** A window of the app is focused right now. On iOS a push must still show something. */
  focused: boolean;
}

export interface PushHandlerOptions {
  /**
   * Turns a message into a notification. May be async (to read the app's language from IndexedDB, say).
   * Must cope with `data` it doesn't know: a worker can be older or newer than the server. Nothing
   * returned, or a throw: the generic notification is shown instead. A replacement with the same tag is
   * silent unless it sets `renotify: true`.
   */
  render(message: PushMessage, ctx: RenderContext): Rendered | undefined | Promise<Rendered | undefined>;
  /** The generic notification, when `render` gives none. Default: the space's title, or "New activity". */
  fallback?(message: PushMessage | undefined): Rendered;
  /** Keep the app badge at the number of notifications on screen, where the browser has one. Default true. */
  badge?: boolean;
}

/** The part of a worker's global scope this module uses. */
interface WorkerScope {
  registration: { scope: string; showNotification(title: string, options?: NotificationOptions): Promise<void>; getNotifications(filter?: { tag?: string }): Promise<Notification[]> };
  clients: {
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  addEventListener(type: "push", fn: (e: { data?: { json(): unknown } | null; waitUntil(p: Promise<unknown>): void }) => void): void;
  addEventListener(type: "notificationclick", fn: (e: { notification: Notification; waitUntil(p: Promise<unknown>): void }) => void): void;
}
interface WindowClientLike {
  url?: string;
  focused?: boolean;
  visibilityState?: string;
  focus(): Promise<unknown>;
  postMessage(message: unknown): void;
}

/** The message in a push's JSON, or undefined when it isn't one of the kit's. */
export function readPush(json: unknown): PushMessage | undefined {
  const m = (json as { spacesKit?: PushMessage } | undefined)?.spacesKit;
  return m && typeof m === "object" && m.v === 1 && typeof m.space?.id === "string" && Array.isArray(m.notices) ? m : undefined;
}

/** The tag a message's notification gets unless `render` says otherwise: one per space and message tag. */
export const defaultTag = (m: PushMessage) => `spaces-kit:${m.space.id}${m.tag ? `:${m.tag}` : ""}`;

const generic = (m: PushMessage | undefined): Rendered => ({ title: m?.space.title || "New activity" });

/** How long `render` gets before the generic notification is shown instead. */
const RENDER_TIMEOUT_MS = 5000;

function fallbackFor(message: PushMessage | undefined, options: Pick<PushHandlerOptions, "fallback">): Rendered {
  try {
    const f = options.fallback?.(message);
    if (f && typeof f.title === "string" && f.title) return f;
  } catch (e) {
    console.error("spaces-kit: fallback failed", e);
  }
  return generic(message);
}

/**
 * What to show for a message: `render`'s answer, or the generic one if it gives none or throws. The
 * notification's `data` always carries which space it's from and where it goes (for taps and
 * `clearPushNotifications`). Pure apart from `render`, so an app can test its words with it.
 */
export async function notificationFor(message: PushMessage | undefined, ctx: RenderContext, options: Pick<PushHandlerOptions, "render" | "fallback">, scope = "/"): Promise<{ title: string; options: NotificationOptions }> {
  let shown: Rendered | undefined;
  if (message) {
    try {
      // A render that never settles (an IndexedDB open that hangs) mustn't keep the push from showing.
      shown = await Promise.race([options.render(message, ctx), new Promise<undefined>((r) => setTimeout(r, RENDER_TIMEOUT_MS))]);
    } catch (e) {
      console.error("spaces-kit: render failed", e);
    }
  }
  if (!shown || typeof shown.title !== "string" || !shown.title) shown = fallbackFor(message, options);
  const { title, url, data, ...rest } = shown;
  return {
    title,
    options: {
      ...rest,
      ...(message ? { tag: rest.tag ?? defaultTag(message) } : {}),
      // `spacesKit` marks the notification as the kit's, for taps and `clearPushNotifications`.
      data: { ...(data && typeof data === "object" ? data : {}), url: url ?? scope, spacesKit: message ? { space: { id: message.space.id }, ...(message.tag ? { tag: message.tag } : {}) } : {} },
    },
  };
}

/** Listens for pushes and taps in this service worker. Call once, at the top level of the worker. */
export function handlePush(options: PushHandlerOptions) {
  const sw = globalThis as unknown as WorkerScope;
  const badge = options.badge !== false;

  sw.addEventListener("push", (event) => {
    event.waitUntil(
      (async () => {
        let json: unknown;
        try {
          json = event.data?.json();
        } catch {
          // Not JSON: still shown, generically.
        }
        const message = readPush(json);
        // Whatever fails below, something is shown: iOS takes the permission away from a push that shows nothing.
        // (`attempt`: a method that throws rather than rejects, or is missing, counts as an empty answer.)
        const [shown, windows] = await Promise.all([
          message ? attempt(() => sw.registration.getNotifications({ tag: defaultTag(message) })) : [],
          attempt(() => sw.clients.matchAll({ type: "window", includeUncontrolled: true })),
        ]);
        const focused = windows.some((w) => w.focused || w.visibilityState === "visible");
        const n = await notificationFor(message, { shown, focused }, options, sw.registration.scope);
        try {
          await sw.registration.showNotification(n.title, n.options);
        } catch (e) {
          // Options the browser won't take (too many actions, data it can't keep): the plain one, with only
          // the kit's own data (where it goes, which space), never the app's that may have been the trouble.
          console.error("spaces-kit: notification refused, showing the plain one", e);
          const plain = fallbackFor(message, options);
          const { url, spacesKit } = n.options.data as { url: string; spacesKit: unknown };
          await sw.registration.showNotification(plain.title, { tag: n.options.tag, data: { url, spacesKit } });
        }
        if (badge) await setBadge(sw).catch(() => {});
      })(),
    );
  });

  sw.addEventListener("notificationclick", (event) => {
    const data = (event.notification.data ?? {}) as { url?: string; spacesKit?: { space?: { id?: string } } };
    // The app's own notifications are the app's to handle.
    if (!data.spacesKit) return;
    event.notification.close();
    event.waitUntil(
      (async () => {
        const url = data.url ?? sw.registration.scope;
        const spaceId = data.spacesKit?.space?.id;
        try {
          const windows = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
          // A window of the app (under the worker's scope), not some other page of the site.
          const app = windows.filter((w) => !w.url || w.url.startsWith(sw.registration.scope));
          const target = app.find((w) => w.focused) ?? app.find((w) => w.visibilityState === "visible") ?? app[0];
          if (!target) throw new Error("no window");
          await target.focus();
          // The app routes there itself (`onPushOpen`): navigating the window would reload the app.
          target.postMessage({ type: PUSH_OPEN_MESSAGE, url, ...(spaceId ? { spaceId } : {}) });
        } catch {
          await sw.clients.openWindow(url).catch(() => {});
        }
        if (badge) await setBadge(sw).catch(() => {});
      })(),
    );
  });
}

/** What `fn` gives, or an empty list when it throws or rejects. */
async function attempt<T>(fn: () => Promise<T[]>): Promise<T[]> {
  try {
    return await fn();
  } catch {
    return [];
  }
}

/** The app badge: how many of the kit's notifications are on screen (the same count as `clearPushNotifications`). */
async function setBadge(sw: WorkerScope) {
  const nav = (globalThis as { navigator?: { setAppBadge?(n?: number): Promise<void>; clearAppBadge?(): Promise<void> } }).navigator;
  if (!nav?.setAppBadge) return;
  const count = (await sw.registration.getNotifications()).filter((n) => (n.data as { spacesKit?: unknown } | null)?.spacesKit).length;
  await (count ? nav.setAppBadge(count) : nav.clearAppBadge?.())?.catch(() => {});
}
