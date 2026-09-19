/**
 * The eleven speakable codes, as the dashboard needs to name them.
 *
 * DUPLICATED FROM `shared/src/config/languages.json`, NOT IMPORTED, and that is
 * the standing rule for this package: `frontend/` talks to the backend over the
 * device WebSocket protocol and to the safety service over HTTP, and reaches
 * into neither one's module graph. It moved out of App.tsx when a second view
 * needed it — one copy in this package, not two.
 *
 * If the speakable set ever changes, this list is one of the places that has to
 * be told. The list itself is short and changes roughly never, which is why the
 * duplication is cheaper than the coupling.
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
