/// <reference types="vite/client" />

// Vite's own ambient types, which is where `import.meta.env` comes from. Added
// when `safetyApi.ts` needed VITE_SAFETY_API_BASE — the app had no build-time
// configuration at all before that, so nothing had ever reached for them.
