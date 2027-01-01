// Vite gives a file's text for an import that ends in "?raw" (readme.test.ts reads the pages this way).
declare module "*?raw" {
  const text: string;
  export default text;
}

/** Vite puts the files that fit the pattern here while it prepares the tests. */
interface ImportMeta {
  glob<T>(pattern: string, options: { query: "?raw"; import: "default"; eager: true }): Record<string, T>;
}
