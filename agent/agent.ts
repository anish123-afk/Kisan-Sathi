
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent } from "eve";

const openrouter = createOpenAICompatible({
  name: "openrouter",
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env.OPENROUTER_API_KEY,
  includeUsage: true,
});

export default defineAgent({
  defaultTools: false,
  model: openrouter("nvidia/nemotron-3-ultra-550b-a55b:free"),
  modelContextWindowTokens: 32768,
});
