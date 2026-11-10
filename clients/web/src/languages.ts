/**
 * The eleven speakable codes, as a language picker needs to name them.
 *
 * COPIED FROM `shared/src/config/languages.json`, NOT IMPORTED: `shared` reads
 * `process.env` and is not safe in a browser, and this package imports only
 * `@sp-i/protocol`. One copy for both apps now, where there were two, and
 * test/languages.test.ts fails the build the day it stops matching the server.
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
