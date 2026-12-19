// OCRouter — Admin API handlers: OpenCode connections.
import {
  getProviderConnections,
  getProviderConnectionById,
  createProviderConnection,
  updateProviderConnection,
  deleteProviderConnection,
} from "../../lib/db/repos/connectionsRepo.js";
import { getProxyPoolById } from "../../lib/db/repos/proxyPoolsRepo.js";
import { PROVIDER_ID } from "../v1/index.js";
import {
  sendJson,
  sendError,
  serializeConnection,
} from "./helpers.js";

export function createOpencodeHandlers() {
  async function handleListConnections(_req, res) {
    const conns = await getProviderConnections({ provider: PROVIDER_ID });
    sendJson(res, 200, { connections: conns.map(serializeConnection) });
  }

  async function handleCreateConnection(_req, res, ctx) {
    const b = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const name = typeof b.name === "string" ? b.name.trim() : "";
    const apiKey = typeof b.apiKey === "string" ? b.apiKey.trim() : null;
    const accessToken = typeof b.accessToken === "string" ? b.accessToken.trim() : null;
    const refreshToken = typeof b.refreshToken === "string" ? b.refreshToken.trim() : null;
    const email = typeof b.email === "string" ? b.email.trim() : null;
    const isActive = b.isActive === undefined ? true : Boolean(b.isActive);

    let priority;
    if (b.priority !== undefined && b.priority !== null && b.priority !== "") {
      const p = Number(b.priority);
      if (!Number.isFinite(p) || p < 1) return sendError(res, 400, "priority must be a positive number");
      priority = Math.floor(p);
    }

    const psd = b.providerSpecificData && typeof b.providerSpecificData === "object" && !Array.isArray(b.providerSpecificData)
      ? { ...b.providerSpecificData }
      : {};

    if (b.proxyPoolId !== undefined) {
      if (b.proxyPoolId === null || b.proxyPoolId === "" || b.proxyPoolId === "__none__") {
        delete psd.proxyPoolId;
      } else if (typeof b.proxyPoolId === "string") {
        const pool = await getProxyPoolById(b.proxyPoolId.trim());
        if (!pool) return sendError(res, 400, "Referenced proxy pool not found");
        psd.proxyPoolId = pool.id;
      } else {
        return sendError(res, 400, "proxyPoolId must be a string or null");
      }
    }

    if (b.enabledModels !== undefined) {
      if (!Array.isArray(b.enabledModels)) return sendError(res, 400, "enabledModels must be an array");
      psd.enabledModels = b.enabledModels.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim());
    }

    const authType = typeof b.authType === "string" && b.authType.trim()
      ? b.authType.trim()
      : (apiKey ? "apikey" : "oauth");

    try {
      const created = await createProviderConnection({
        provider: PROVIDER_ID,
        authType,
        name: name || (authType === "apikey" ? "OpenCode Key" : "OpenCode Public"),
        email,
        apiKey,
        accessToken: accessToken || (apiKey ? null : "public"),
        refreshToken,
        priority,
        isActive,
        allowOverwrite: false,
        providerSpecificData: psd,
      });
      sendJson(res, 201, serializeConnection(created));
    } catch (e) {
      if (e?.code === "PROVIDER_NAME_CONFLICT") return sendError(res, 409, e.message);
      throw e;
    }
  }

  async function handleUpdateConnection(_req, res, ctx) {
    const { id } = ctx.params;
    const existing = await getProviderConnectionById(id);
    if (!existing || existing.provider !== PROVIDER_ID) {
      return sendError(res, 404, "OpenCode connection not found");
    }

    const b = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const patch = {};

    if (b.name !== undefined) {
      if (typeof b.name !== "string" || !b.name.trim()) return sendError(res, 400, "Connection name cannot be empty");
      patch.name = b.name.trim();
    }
    if (b.email !== undefined) patch.email = b.email === null ? null : String(b.email).trim() || null;
    if (b.apiKey !== undefined) patch.apiKey = b.apiKey === null ? null : String(b.apiKey).trim() || null;
    if (b.accessToken !== undefined) patch.accessToken = b.accessToken === null ? null : String(b.accessToken).trim() || null;
    if (b.refreshToken !== undefined) patch.refreshToken = b.refreshToken === null ? null : String(b.refreshToken).trim() || null;
    if (b.isActive !== undefined) {
      if (typeof b.isActive !== "boolean") return sendError(res, 400, "isActive must be a boolean");
      patch.isActive = b.isActive;
    }
    if (b.priority !== undefined) {
      const p = Number(b.priority);
      if (!Number.isFinite(p) || p < 1) return sendError(res, 400, "priority must be a positive number");
      patch.priority = Math.floor(p);
    }

    const hasPsdChange = b.proxyPoolId !== undefined || b.enabledModels !== undefined || b.providerSpecificData !== undefined;
    if (hasPsdChange) {
      const psd = {
        ...(existing.providerSpecificData || {}),
        ...(b.providerSpecificData && typeof b.providerSpecificData === "object" && !Array.isArray(b.providerSpecificData)
          ? b.providerSpecificData
          : {}),
      };
      if (b.proxyPoolId !== undefined) {
        if (b.proxyPoolId === null || b.proxyPoolId === "" || b.proxyPoolId === "__none__") {
          delete psd.proxyPoolId;
        } else if (typeof b.proxyPoolId === "string") {
          const pool = await getProxyPoolById(b.proxyPoolId.trim());
          if (!pool) return sendError(res, 400, "Referenced proxy pool not found");
          psd.proxyPoolId = pool.id;
        } else {
          return sendError(res, 400, "proxyPoolId must be a string or null");
        }
      }
      if (b.enabledModels !== undefined) {
        if (!Array.isArray(b.enabledModels)) return sendError(res, 400, "enabledModels must be an array");
        psd.enabledModels = b.enabledModels.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim());
      }
      patch.providerSpecificData = psd;
    }

    const updated = await updateProviderConnection(id, patch);
    if (!updated) return sendError(res, 404, "OpenCode connection not found");
    sendJson(res, 200, serializeConnection(updated));
  }

  async function handleDeleteConnection(_req, res, ctx) {
    const { id } = ctx.params;
    const existing = await getProviderConnectionById(id);
    if (!existing || existing.provider !== PROVIDER_ID) {
      return sendError(res, 404, "OpenCode connection not found");
    }
    await deleteProviderConnection(id);
    sendJson(res, 200, { ok: true, id });
  }

  return {
    handleListConnections,
    handleCreateConnection,
    handleUpdateConnection,
    handleDeleteConnection,
  };
}
