// @ts-check
/**
 * Lint for defects, not for style — prettier owns formatting, and every rule
 * here has to earn its place by catching something that could reach a user.
 *
 * The type-checked rules are the point. `no-floating-promises` in particular:
 * this codebase is full of deliberate fire-and-forget calls on the memory path,
 * and the ones that are deliberate say so with `void`. Without this rule there
 * is no way to tell a considered `void` from a forgotten `await`.
 */

import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";

export default tseslint.config(
  {
    // SisFall_model/ is a Python project; the only JavaScript in it is the
    // data and charts of a generated HTML report. .venv/ is the Python
    // environment W-0's tooling runs in (docs/w0-help-detection.md), and its
    // packages ship JavaScript of their own — gitignored, so prettier skips
    // it, but eslint does not read that. dist/ is a browser app's bundle.
    //
    // frontend/ and mobile/ used to be ignored too, which meant 9,000 lines
    // that reach the server had no lint at all (docs/09 F11). They get the
    // same type-checked rules as everything else now, plus the hooks rules
    // below.
    ignores: [
      "node_modules/",
      "**/dist/",
      "mobile/public/mediapipe/",
      "mobile/scripts/*.mjs",
      "assets/",
      "*.config.js",
      "SisFall_model/",
      ".venv/",
    ],
  },

  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,

  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // The repo already writes `import type` everywhere; tsconfig's
      // verbatimModuleSyntax makes it load-bearing rather than decorative.
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],

      // An unhandled rejection on the turn path kills the session. A deliberate
      // fire-and-forget writes `void promise` and is allowed.
      "@typescript-eslint/no-floating-promises": ["error", { ignoreVoid: true }],

      // `_`-prefixed args are the documented "intentionally unused" convention
      // (interface implementations that ignore a parameter).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],

      // Provider payloads are genuinely unknown shapes. `unknown` + a narrowing
      // parse is the house pattern; `any` silently disables the parse.
      "@typescript-eslint/no-explicit-any": "error",

      // Too noisy to be useful against JSON from providers, which is `any` by
      // nature until narrowed. The narrowing casts are the documented pattern.
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-call": "off",

      // `async` with no `await` is usually an interface being satisfied, which
      // is legitimate and frequent here (InMemory* stores implementing async
      // interfaces synchronously).
      "@typescript-eslint/require-await": "off",

      // Template literals over provider values are how every log line is built.
      "@typescript-eslint/restrict-template-expressions": "off",

      /**
       * Never fabricate a Config.
       *
       * `{ sarvam: { ... } } as unknown as Config` in a test fixture turns off
       * exactly the checking that makes a config rename safe. Two fixtures did
       * it, and when Config was reshaped into sections `tsc --noEmit` reported
       * the tree clean while thirteen tests threw `Cannot read properties of
       * undefined`. The suite caught what the typechecker had been told to
       * ignore — which is the wrong way round, because tsc is the gate that runs
       * against every call site rather than only the ones a test exercises.
       *
       * Use `testConfig()` from test/helpers.ts. It starts from `loadConfig()`,
       * so the shape is real by construction and a rename breaks the build.
       */
      "no-restricted-syntax": [
        "error",
        {
          selector: 'TSAsExpression[typeAnnotation.typeName.name="Config"]',
          message:
            "Do not cast to Config — it disables the checking a config rename depends on. " +
            "Use testConfig() from test/helpers.ts, which builds a real Config from loadConfig().",
        },
      ],

      // Every hit is the same deliberate pattern: a value parsed out of an
      // unknown provider payload, coerced defensively before it is logged or
      // spoken — `String(msg["transcript"] ?? "")`. The rule is right that a
      // non-string there stringifies to "[object Object]"; that string is the
      // intended, visible-in-the-log outcome rather than a crash on the turn
      // path. Same reasoning as the no-unsafe-* family above.
      "@typescript-eslint/no-base-to-string": "off",
    },
  },

  /**
   * Which package may import which, as a failing check rather than a
   * paragraph: protocol ← shared ← ai ← backend, and shared ← safety ← backend.
   *
   * safety and ai are siblings that never import each other (docs/adr/0017).
   * safety holds the health record and the anomaly bands; ai holds the
   * language model. While the safety service was a separate process, the
   * network kept the two apart. These rules keep them apart now, and
   * backend/composition is the one place they meet.
   *
   * CLAUDE.md stated this for months as "a discipline, not a guarantee". It
   * held, but nothing would have said so the first time it did not. A relative
   * path escaping a package is the easy way to break it, because it skips
   * `package.json#exports` entirely, so those are caught as well as the bare
   * `@sp-i/...` specifiers.
   *
   * One block per package rather than one rule with overrides: a later block
   * REPLACES an earlier block's options for the same rule, so ai/src/domain
   * has to restate ai's own restriction.
   */
  {
    files: ["protocol/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@sp-i/*"],
              message: "protocol imports nothing: browsers, the server and the Pi all read it.",
            },
            {
              regex: "^(\\.\\./){2,}",
              message: "This path escapes the protocol package. protocol imports nothing.",
            },
          ],
        },
      ],
    },
  },
  {
    // Sources only: the tests read fixtures from disk with node:fs.
    files: ["protocol/src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@sp-i/*", "node:*"],
              message:
                "protocol imports nothing, Node included: two browser apps import this package.",
            },
            {
              regex: "^(\\.\\./){2,}",
              message: "This path escapes the protocol package. protocol imports nothing.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["shared/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@sp-i/ai/*",
                "@sp-i/safety/*",
                "@sp-i/backend/*",
                "@sp-i/frontend/*",
                "@sp-i/mobile/*",
              ],
              message: "shared imports only @sp-i/protocol. ai, safety and backend depend on it.",
            },
            {
              regex: "^(\\.\\./)+(ai|safety|backend|frontend|mobile)/",
              message: "This path escapes shared into another package.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["safety/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@sp-i/ai/*"],
              message:
                "safety never imports ai. It holds the health record and the only judge of a " +
                "reading, and ai holds the language model (docs/adr/0017). backend/composition " +
                "is where the two meet.",
            },
            {
              group: ["@sp-i/backend/*", "@sp-i/frontend/*", "@sp-i/mobile/*"],
              message: "safety never imports backend: backend imports safety.",
            },
            {
              regex: "^(\\.\\./)+(ai|backend|frontend|mobile)/",
              message: "This path escapes safety into another package.",
            },
          ],
        },
      ],
    },
  },
  {
    // The same purity rule ai/src/domain keeps. safety/src/domain is where a
    // reading is judged, and a judgement that did I/O could not be tested
    // without a database.
    files: ["safety/src/domain/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@sp-i/ai/*"],
              message:
                "safety never imports ai. It holds the health record and the only judge of a " +
                "reading, and ai holds the language model (docs/adr/0017). backend/composition " +
                "is where the two meet.",
            },
            {
              group: ["@sp-i/backend/*", "@sp-i/frontend/*", "@sp-i/mobile/*"],
              message: "safety never imports backend: backend imports safety.",
            },
            {
              regex: "^(\\.\\./)+(ai|backend|frontend|mobile)/",
              message: "This path escapes safety into another package.",
            },
            {
              regex: "^(\\.\\./)+(providers|store|services)/",
              message: "domain/ is pure: no I/O. Move the code that needs a store out of domain/.",
            },
            {
              group: ["node:*"],
              message: "domain/ is pure: no I/O. Take what you need as an argument.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["ai/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@sp-i/backend/*", "@sp-i/frontend/*", "@sp-i/mobile/*"],
              message: "ai never imports backend: backend imports ai, and that would be a cycle.",
            },
            {
              group: ["@sp-i/safety/*"],
              message:
                "ai never imports safety. The language model's package may not reach the " +
                "health record or the anomaly bands (docs/adr/0017). Declare an interface here " +
                "and let backend/composition hand in safety's implementation.",
            },
            {
              regex: "^(\\.\\./)+(backend|safety|frontend|mobile)/",
              message: "This path escapes ai into another package.",
            },
          ],
        },
      ],
    },
  },
  {
    // CLAUDE.md: "domain/ importing from providers/ is a smell". domain is pure,
    // and providers and store are everything that leaves the process.
    files: ["ai/src/domain/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@sp-i/backend/*", "@sp-i/frontend/*", "@sp-i/mobile/*"],
              message: "ai never imports backend: backend imports ai, and that would be a cycle.",
            },
            {
              group: ["@sp-i/safety/*"],
              message:
                "ai never imports safety. The language model's package may not reach the " +
                "health record or the anomaly bands (docs/adr/0017).",
            },
            {
              regex: "^(\\.\\./)+(backend|safety|frontend|mobile)/",
              message: "This path escapes ai into another package.",
            },
            {
              regex: "^(\\.\\./)+(providers|store)/",
              message:
                "domain/ is pure: no I/O. Move the code that needs a provider out of domain/, " +
                "as radio-catalogue.ts was.",
            },
          ],
        },
      ],
    },
  },

  /**
   * The browser packages: frontend/, mobile/ and the client they share.
   *
   * Rule 5 of docs/09: a browser package imports the protocol and the shared
   * web client and nothing else from this repo. shared reads process.env and
   * ai opens sockets to Sarvam with a key; neither belongs in a page.
   */
  {
    files: ["frontend/**/*.{ts,tsx}", "mobile/**/*.{ts,tsx}", "clients/web/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@sp-i/shared/*",
                "@sp-i/ai/*",
                "@sp-i/safety/*",
                "@sp-i/backend/*",
                "@sp-i/frontend/*",
                "@sp-i/mobile/*",
              ],
              message:
                "A browser package imports only @sp-i/protocol and @sp-i/web-client: " +
                "the rest is Node code that reads process.env or opens provider sockets.",
            },
            {
              regex: "^(\\.\\./)+(shared|ai|safety|backend|frontend|mobile|protocol|clients)/",
              message: "This path escapes a browser package. Import the package by name.",
            },
          ],
        },
      ],
    },
  },
  {
    // The shared client is framework-free and runs in a browser: no Node.
    files: ["clients/web/src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@sp-i/shared/*",
                "@sp-i/ai/*",
                "@sp-i/backend/*",
                "node:*",
                "react",
                "react-dom",
              ],
              message:
                "@sp-i/web-client imports only @sp-i/protocol: it runs in two apps' browsers, " +
                "and each app keeps its own React hooks over it.",
            },
          ],
        },
      ],
    },
  },
  {
    // A hook called conditionally, or an effect missing a dependency, is a
    // bug a person sees: a stale socket, a reading that never stops.
    files: ["frontend/**/*.tsx", "frontend/**/*.ts", "mobile/**/*.tsx", "mobile/**/*.ts"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },

  {
    // Tests reach into internals and build deliberately malformed payloads.
    files: ["**/test/**/*.ts", "**/scripts/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-floating-promises": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },

  prettier,
);
