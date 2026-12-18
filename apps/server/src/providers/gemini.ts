/**
 * Google Gemini providers.
 *   createGeminiApiProvider(ctx) – kind "gemini-api": Gemini API key (AI Studio) or a Gemini-compatible relay (baseUrl).
 *   createGeminiCliProvider(ctx) – kind "gemini-cli": the official Gemini CLI logged in with a Google account.
 */
export { createGeminiApiProvider, GEMINI_FALLBACK_MODELS, toGeminiContents, toGeminiParameters } from "./gemini/api.ts";
export { createGeminiCliProvider } from "./gemini/cli.ts";
