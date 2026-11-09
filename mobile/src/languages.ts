/**
 * The eleven speakable codes, as the voice-mode language picker needs to name
 * them.
 *
 * DUPLICATED FROM `shared/src/config/languages.json` (and from
 * `frontend/src/languages.ts`), NOT IMPORTED. This package talks to `backend`
 * only over the wire, and the one workspace package it imports is
 * `@sp-i/protocol`, which imports nothing. `shared` reads `process.env` and is
 * not safe in a browser.
 *
 * If the speakable set ever changes, this is one of the places — now two —
 * that has to be told. The list itself is short and changes roughly never,
 * which is why the duplication is cheaper than the coupling.
 */
export const SPEAKABLE_LANGUAGES: { code: string; name: string }[] = [
  { code: "hi-IN", name: "Hindi" },
  { code: "bn-IN", name: "Bengali" },
  { code: "ta-IN", name: "Tamil" },
  { code: "te-IN", name: "Telugu" },
  { code: "gu-IN", name: "Gujarati" },
  { code: "kn-IN", name: "Kannada" },
  { code: "ml-IN", name: "Malayalam" },
  { code: "mr-IN", name: "Marathi" },
  { code: "pa-IN", name: "Punjabi" },
  { code: "or-IN", name: "Odia" },
  { code: "en-IN", name: "English" },
];
