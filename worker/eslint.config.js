// npm run lint: finds what the compiler does not see, above all a forgotten `await`, after which the program
// would go on before the robot or the database has answered. How the code is laid out is not checked.
// Not found: a promise that is compared with null or put into an answer without a type, and one in the scripts of
// the page, which have no types.
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

const readonly = (names) => Object.fromEntries(names.split(" ").map((name) => [name, "readonly"]));

export default defineConfig(
  // Built and generated files, and one that is in neither tsconfig.json: the rules below need the types.
  { ignores: ["dist/", "**/.wrangler/", "worker-configuration.d.ts", "src/models.generated.ts", "vitest.config.ts"] },
  { linterOptions: { reportUnusedDisableDirectives: "error" } },
  js.configs.recommended,
  // An empty catch is written on purpose here: what failed does not matter at that place.
  { rules: { "no-empty": ["error", { allowEmptyCatch: true }] } },
  {
    files: ["**/*.ts"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { project: ["./tsconfig.json", "./local/tsconfig.json"], tsconfigRootDir: import.meta.dirname } },
    rules: {
      // node:test waits for its tests itself.
      "@typescript-eslint/no-floating-promises": ["error", { allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["test"] }] }],
      // A name that begins with _ is left out on purpose.
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // Also finds a promise inside a text: `${f()}` without `await`. A URL may stand in one; the rule has to be told,
      // because its type comes from worker-configuration.d.ts here.
      "@typescript-eslint/restrict-template-expressions": ["error", { allow: [{ from: "file", name: ["URL", "URLSearchParams"] }] }],
      // A promise always counts as "yes": this finds one in a condition, also when the value is a promise only sometimes.
      // Text, numbers and values that may be missing can stand in a condition here.
      "@typescript-eslint/strict-boolean-expressions": ["error", { allowNullableBoolean: true, allowNullableString: true, allowNullableNumber: true, allowAny: true }],
      // Off: a function without `await` is async here because its caller expects a promise.
      "@typescript-eslint/require-await": "off",
      // Off: values from outside (Xiaomi's answers, fields of a form) have no known type and are turned into text on purpose.
      "@typescript-eslint/no-base-to-string": "off",
      // Off: an assertion too many changes nothing in the program.
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
    },
  },
  {
    files: ["test/**/*.ts", "local/*.test.ts"],
    rules: {
      // Off: a test reads the fields of an answer without a type, and fails by itself when one is not there.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      // Off: the fakes also fail with things that are no Error, and take methods of a fake robot to wrap them.
      "@typescript-eslint/prefer-promise-reject-errors": "off",
      "@typescript-eslint/unbound-method": "off",
      // Partly off: an async function may stand where nobody waits for it, as in a callback of a socket.
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: false }],
    },
  },
  {
    // The scripts of the page have no types: a misspelt name shows only here.
    files: ["public/*.js"],
    languageOptions: { sourceType: "script", globals: readonly("AbortController Blob DecompressionStream ResizeObserver Response addEventListener atob clearTimeout console document fetch history localStorage location navigator scrollTo setTimeout") },
  },
  { files: ["public/map.js"], rules: { "no-unused-vars": ["error", { varsIgnorePattern: "^RobotMap$" }] } }, // used by panel.js
  { files: ["public/panel.js"], languageOptions: { globals: readonly("RobotMap") } },
  { files: ["test/*.mjs"], languageOptions: { globals: readonly("AbortController URL setImmediate structuredClone") } },
);
