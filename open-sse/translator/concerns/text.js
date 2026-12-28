import { OPENAI_BLOCK } from "../schema/index.js";

// Extract text content from an OpenAI-style message content field.
export function extractTextContent(content, separator = "") {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter(c => c.type === OPENAI_BLOCK.TEXT).map(c => c.text).join(separator);
  }
  return "";
}
