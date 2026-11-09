/**
 * The eleven speakable codes, as the voice-mode language picker needs to name
 * them.
 *
 * DUPLICATED FROM `shared/src/config/languages.json` (and from
 * `frontend/src/languages.ts`), NOT IMPORTED — same standing rule as
 * `frontend/`: this package talks to `backend` only over the device WebSocket
 * protocol and reaches into no other package's module graph.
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
