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

export default tseslint.config(
  {
    // frontend/ and mobile/ are browser apps (JSX, DOM globals, their own
    // tsconfig target) and need their own eslint setup (react-hooks,
    // jsx-a11y, ...) — out of scope for either starter. SisFall_model/ is a
    // Python project; the only JavaScript in it is the data and charts of a
    // generated HTML report. .venv/ is the Python environment W-0's tooling
    // runs in (docs/w0-help-detection.md), and its packages ship JavaScript
    // of their own — gitignored, so prettier skips it, but eslint does not
    // read that. Everything else here is the Node-side rules.
    ignores: [
      "node_modules/",
      "dist/",
      "assets/",
      "*.config.js",
      "frontend/",
      "mobile/",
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
   * paragraph: protocol ← shared ← ai ← backend.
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
              group: ["@sp-i/ai/*", "@sp-i/backend/*", "@sp-i/frontend/*", "@sp-i/mobile/*"],
              message: "shared imports only @sp-i/protocol. ai and backend depend on it.",
            },
            {
              regex: "^(\\.\\./)+(ai|backend|frontend|mobile)/",
              message: "This path escapes shared into another package.",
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
              regex: "^(\\.\\./)+(backend|frontend|mobile)/",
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
              regex: "^(\\.\\./)+(backend|frontend|mobile)/",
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
