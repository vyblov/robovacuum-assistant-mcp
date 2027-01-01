// Vite gives a file's text for an import that ends in "?raw" (auth.test.ts reads the README this way).
declare module "*?raw" {
  const text: string;
  export default text;
}
