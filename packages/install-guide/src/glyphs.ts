/** The interface glyphs, drawn here on a 24 grid: ours, not a platform's symbol font. */
const svg = (body: string, width = 1.8) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const GLYPH = {
  share: svg('<path d="M12 15V3.5M8 7l4-4 4 4"/><path d="M8.5 10H7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-1.5"/>'),
  back: svg('<path d="M14.5 5l-7 7 7 7"/>', 2.2),
  lines: svg('<path d="M4.5 7h15M4.5 12h15M4.5 17h9"/>', 2.1),
  reader: svg('<rect x="6" y="4" width="12" height="8" rx="2"/><path d="M6 16h12M6 20h8"/>', 1.9),
  reload: svg('<path d="M19 12a7 7 0 1 1-2.6-5.4"/><path d="M12.5 2.5l4 4-4 3.5"/>', 1.9),
  tabs: svg('<rect x="8" y="8" width="12" height="12" rx="3"/><path d="M16 5.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 5.5 16"/>', 1.9),
  dots: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="18.5" cy="12" r="1.8"/></svg>',
  dotsV: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>',
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>', 2.1),
  plusSquare: svg('<rect x="3.5" y="3.5" width="17" height="17" rx="4.5"/><path d="M12 8v8M8 12h8"/>'),
  chevronDown: svg('<path d="M5 9l7 7 7-7"/>', 2.1),
  chevronUp: svg('<path d="M5 15l7-7 7 7"/>', 2.1),
  chevronRight: svg('<path d="M9.5 5.5l6.5 6.5-6.5 6.5"/>', 2.4),
  home: svg('<path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/>', 2),
  plus: svg('<path d="M12 5v14M5 12h14"/>', 2),
  tune: svg('<path d="M4 8h9M17 8h3M4 16h3M11 16h9"/><circle cx="15" cy="8" r="2"/><circle cx="9" cy="16" r="2"/>', 1.8),
  /** A phone with an arrow coming in: Chrome's "add to home screen" idea, redrawn. */
  toHome: svg('<path d="M9 5V4a1.5 1.5 0 0 1 1.500-1.500h7A1.500 1.500 0 0 1 19 4v16a1.500 1.500 0 0 1-1.500 1.500h-7A1.500 1.500 0 0 1 9 20v-1"/><path d="M5 9h6v6M11 9l-6.500 6.500"/>'),
  search: svg('<circle cx="11" cy="11" r="6"/><path d="M16 16l4 4"/>', 2.2),
  /** Signal and battery, plain. */
  status: '<svg viewBox="0 0 46 14" fill="currentColor" aria-hidden="true"><path d="M1 12.500a8.500 8.500 0 0 1 14 0l-1.800 1.300a6.300 6.300 0 0 0-10.400 0z" transform="translate(0 -2)"/><path d="M8 3a11 11 0 0 1 8.500 4l-1.700 1.400A8.800 8.800 0 0 0 8 5.200a8.800 8.800 0 0 0-6.800 3.200L-.5 7A11 11 0 0 1 8 3z" transform="translate(0 -2.500)" opacity=".9"/><rect x="21" y="1" width="23" height="12" rx="4"/></svg>',
};

/** The squircle from Wikipedia's superellipse article, as a unit path: the mask for every icon we draw ourselves. */
const WIKIPEDIA = "M.5 1C.719 1 .841 1 .92.92 1 .841 1 .719 1 .5 1 .281 1 .159.92.08.841 0 .719 0 .5 0 .281 0 .159 0 .08.08 0 .159 0 .281 0 .5 0 .719 0 .841.08.92.159 1 .281 1 .5 1Z";
/** The rounded square a current iPhone cuts its Home Screen icons to (measured, then fitted). Only on the drawn Home Screen. */
const IOS = "M1 .5V.658C1 .757 1 .806.983.859.962.917.917.962.859.983.806 1 .757 1 .658 1H.342C.243 1 .194 1 .141.983.083.962.038.917.017.859 0 .806 0 .757 0 .658V.342C0 .243 0 .194.017.141.038.083.083.038.141.017.194 0 .243 0 .342 0H.658C.757 0 .806 0 .859.017.917.038.962.083.983.141 1 .194 1 .243 1 .342Z";

const mask = (d: string) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="${d}"/></svg>`)}")`;
export const MASK = { wikipedia: mask(WIKIPEDIA), ios: mask(IOS) };
