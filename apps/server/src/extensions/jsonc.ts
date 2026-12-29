/** JSON with comments and trailing commas, as VS Code's own files use. */
export function parseJsonc(src: string): unknown {
  const text = src.replace(/^\uFEFF/, "");
  try {
    return JSON.parse(text);
  } catch {
    // strings are matched first, so "//" and "," inside them are left alone
    const bare = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ""));
    return JSON.parse(bare.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (m) => (m[0] === '"' ? m : "")));
  }
}
