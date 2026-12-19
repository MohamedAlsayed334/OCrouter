// OCRouter — /v1 routes barrel export.
export {
  PROVIDER_ID,
  PROVIDER_ALIAS,
  parseModel,
  baseModelId,
  upstreamFormatFor,
  extractApiKey,
  authenticateApiKey,
  keyAllowsModel,
  resolveOpencodeConnection,
  resolveConnectionProxy,
  recordUsage,
} from "./helpers.js";
export { fetchLiveOpencodeModels, handleV1Models } from "./models.js";
export { handleV1Chat } from "./chat.js";
