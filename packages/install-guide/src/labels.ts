/**
 * The few words shown inside the drawn UI: the system's own, in its own translation.
 *
 * iOS: read off the screen of the iOS 26.5 simulator set to each language.
 * Android: Chrome's own string files (components/webapps/browser/android, and its de/es translations).
 */
export type Lang = "en" | "de" | "es";
export const LANGS: readonly Lang[] = ["en", "de", "es"];

export interface Labels {
  ios: { share: string; options: string; viewMore: string; viewLess: string; addToHome: string; add: string; openAsWebApp: string; search: string };
  android: { addToHome: string; installCreateShortcut: string; installApp: string; install: string; cancel: string };
  /** For screen readers, and nowhere on screen: the verb, "then" between steps, and how Chrome's menu button is said. */
  a11y: { tap: string; then: string; menu: string; more: string };
}

export const LABELS: Record<Lang, Labels> = {
  en: {
    ios: { share: "Share", options: "Options", viewMore: "View More", viewLess: "View Less", addToHome: "Add to Home Screen", add: "Add", openAsWebApp: "Open as Web App", search: "Search" },
    android: { addToHome: "Add to Home screen", installCreateShortcut: "Install and create shortcut", installApp: "Install app", install: "Install", cancel: "Cancel" },
    a11y: { tap: "Tap", then: "then", menu: "the menu button", more: "More (•••)" },
  },
  de: {
    ios: { share: "Teilen", options: "Optionen", viewMore: "Mehr anzeigen", viewLess: "Weniger anzeigen", addToHome: "Zum Home-Bildschirm", add: "Hinzufügen", openAsWebApp: "Als Web-App öffnen", search: "Suchen" },
    android: { addToHome: "Zum Startbildschirm hinzufügen", installCreateShortcut: "Installieren und Verknüpfung erstellen", installApp: "App installieren", install: "Installieren", cancel: "Abbrechen" },
    a11y: { tap: "Tippe auf", then: "dann", menu: "die Menütaste", more: "Weitere (•••)" },
  },
  es: {
    ios: { share: "Compartir", options: "Opciones", viewMore: "Ver más", viewLess: "Ver menos", addToHome: "Añadir a pantalla de inicio", add: "Añadir", openAsWebApp: "Abrir como app web", search: "Búsqueda" },
    android: { addToHome: "Añadir a pantalla de inicio", installCreateShortcut: "Instalar y crear acceso directo", installApp: "Instalar aplicación", install: "Instalar", cancel: "Cancelar" },
    a11y: { tap: "Toca", then: "luego", menu: "el botón de menú", more: "Más (•••)" },
  },
};

/** "de-AT" → "de"; anything the guide doesn't speak → English. */
export function pickLang(tag: string | null | undefined): Lang {
  const base = (tag ?? "").toLowerCase().split("-")[0] as Lang;
  return LANGS.includes(base) ? base : "en";
}

/** Chrome renamed its menu item in version 150 (148 still says "Add to Home screen"). */
export const ANDROID_RENAMED_IN = 150;
export const androidMenuLabel = (l: Labels, chrome: number) => (chrome >= ANDROID_RENAMED_IN ? l.android.installCreateShortcut : l.android.addToHome);
