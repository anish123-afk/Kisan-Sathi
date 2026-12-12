
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent } from "eve";

const ollama = createOpenAICompatible({
  name: "ollama",
  baseURL: "http://localhost:11434/v1",
  includeUsage: true,
});

export default defineAgent({
  // kisan-qwen3 is the same Qwen3 weights with num_ctx=8192 baked in (see Modelfile).
  defaultTools: false,
  model: ollama("kisan-qwen3"),
  modelContextWindowTokens: 8192,
});
