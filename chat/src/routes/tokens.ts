/**
 * chat/src/routes/tokens.ts
 * Token management routes — admin tokens only.
 *
 * Returns an OpenAPIHono sub-app mounted at /tokens by app.ts. Auth is applied
 * by the parent app. All routes here require an admin token (agentId === null).
 *
 * Routes:
 *   GET    /tokens       list (hash + metadata, never raw values)
 *   POST   /tokens       create — returns the raw token once
 *   PATCH  /tokens/:id   update label and/or agentId
 *   DELETE /tokens/:id   revoke
 */

import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import type { ChatAuthEnv } from "../auth.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "../errors.ts";
import { ChatTokenSchema, ErrorSchema } from "../openapi-schemas.ts";
import { assertAgentId, type ChatTokenServiceLike } from "../token-service.ts";

// ─── Extra schemas for token routes ───────────────────────────────────────────

const ChatTokenWithRawSchema = ChatTokenSchema.extend({
  rawToken: z.string().openapi({ example: "raw-token-value-shown-once" }),
}).openapi("ChatTokenWithRaw");

const TokenBodySchema = z
  .object({
    label: z.string().optional().openapi({ example: "ci-runner" }),
    agentId: z.string().optional().openapi({ example: "agent-id-123" }),
  })
  .openapi("TokenBody");

const TokenIdParamSchema = z.object({
  id: z.string().openapi({ example: "clxtoken123456" }),
});

// ─── Body parsing ─────────────────────────────────────────────────────────────

/**
 * Parse a create/update body from its raw text, whatever the content-type.
 * Returns only the fields that were sent; an empty body sends none.
 */
function parseTokenBody(text: string): z.infer<typeof TokenBodySchema> {
  if (text === "") return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BadRequestError("body must be valid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new BadRequestError("body must be a JSON object");
  }
  const { label, agentId } = body as Record<string, unknown>;
  assertAgentId(agentId);
  return {
    ...(typeof label === "string" ? { label } : {}),
    ...(typeof agentId === "string" ? { agentId } : {}),
  };
}

// Route middleware runs before request validation, which only reads bodies
// declared as JSON.
const checkTokenBody: MiddlewareHandler<ChatAuthEnv> = async (c, next) => {
  parseTokenBody(await c.req.text());
  await next();
};

/** As checkTokenBody, and accepts an empty body declared as JSON. */
const checkOptionalTokenBody: MiddlewareHandler<ChatAuthEnv> = async (
  c,
  next,
) => {
  const text = await c.req.text();
  parseTokenBody(text);
  if (text === "") {
    // Request validation would reject an empty body declared as JSON.
    const headers = new Headers(c.req.raw.headers);
    headers.delete("content-type");
    c.req.raw = new Request(c.req.url, { method: c.req.method, headers });
  }
  await next();
};

// ─── Route definitions ────────────────────────────────────────────────────────

const listTokensRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["tokens"],
  summary: "List all tokens",
  description:
    "Admin-only. Returns token metadata (hash + label + agentId) ordered by createdAt. Never returns raw token values — only the SHA-256 hash is persisted, and the raw value is returned once, at creation.",
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: "Array of token metadata",
      content: { "application/json": { schema: z.array(ChatTokenSchema) } },
    },
    403: {
      description: "Forbidden — admin token required",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const createTokenRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["tokens"],
  summary: "Create a new token — raw value returned exactly once",
  description:
    "Admin-only. Body is optional JSON: `{ label?: string, agentId?: string }`; malformed JSON, a non-object body or an `agentId` that is not a non-empty string returns 400. Omitting `agentId` creates an admin token (unrestricted); setting it creates an agent token scoped to that agent's own threads. Returns 201 with the token record plus `rawToken` — the raw 64-char hex value is returned exactly once and is never stored (only its SHA-256 hash persists).",
  security: [{ bearerAuth: [] }],
  middleware: checkOptionalTokenBody,
  request: {
    body: {
      required: false,
      content: { "application/json": { schema: TokenBodySchema } },
    },
  },
  responses: {
    201: {
      description: "Created token including the one-time raw value",
      content: { "application/json": { schema: ChatTokenWithRawSchema } },
    },
    400: {
      description: "Bad request — invalid body",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden — admin token required",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const updateTokenRoute = createRoute({
  method: "patch",
  path: "/:id",
  tags: ["tokens"],
  summary: "Update token label and/or agentId",
  description:
    "Admin-only. Body: `{ label?: string, agentId?: string }`. Only the fields sent are changed; an omitted field keeps its value. `agentId` can be set or replaced but not removed: an admin token is only made by creating one. Malformed JSON, a non-object body or an `agentId` that is not a non-empty string returns 400. Returns 404 if the token doesn't exist, or 400 if the token has already been revoked (revoked tokens are immutable). Returns the updated token record.",
  security: [{ bearerAuth: [] }],
  middleware: checkTokenBody,
  request: {
    params: TokenIdParamSchema,
    body: {
      required: false,
      content: { "application/json": { schema: TokenBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Updated token metadata",
      content: { "application/json": { schema: ChatTokenSchema } },
    },
    400: {
      description: "Bad request — invalid body, or token is revoked",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden — admin token required",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Token not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const revokeTokenRoute = createRoute({
  method: "delete",
  path: "/:id",
  tags: ["tokens"],
  summary: "Revoke a token",
  description:
    "Admin-only. Soft-deletes the token by setting `revokedAt` — the token row is not removed. Returns 404 if not found, otherwise the revoked token record with 200.",
  security: [{ bearerAuth: [] }],
  request: {
    params: TokenIdParamSchema,
  },
  responses: {
    200: {
      description: "Revoked token metadata",
      content: { "application/json": { schema: ChatTokenSchema } },
    },
    403: {
      description: "Forbidden — admin token required",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Token not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createTokensRoutes(
  tokenService: ChatTokenServiceLike,
): OpenAPIHono<ChatAuthEnv> {
  const app = new OpenAPIHono<ChatAuthEnv>();

  // All token management requires an admin token.
  app.use("*", async (c, next) => {
    if (c.get("agentId") !== null) {
      throw new ForbiddenError("token management requires an admin token");
    }
    return next();
  });

  // ─── List ──────────────────────────────────────────────────────────────────
  app.openapi(listTokensRoute, async (c) => {
    const tokens = await tokenService.list();
    return c.json(tokens, 200);
  });

  // ─── Create ────────────────────────────────────────────────────────────────
  app.openapi(createTokenRoute, async (c) => {
    const { label, agentId } = parseTokenBody(await c.req.text());
    const { token, rawToken } = await tokenService.create(label, agentId);
    // The raw token is returned exactly once, here.
    return c.json({ ...token, rawToken }, 201);
  });

  // ─── Update ────────────────────────────────────────────────────────────────
  app.openapi(updateTokenRoute, async (c) => {
    const data = parseTokenBody(await c.req.text());

    const tokenId = c.req.param("id");
    try {
      const updated = await tokenService.update(tokenId, data);
      if (!updated) throw new NotFoundError("token not found");
      return c.json(updated, 200);
    } catch (err: unknown) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code: string }).code === "REVOKED"
      ) {
        throw new BadRequestError("token is revoked");
      }
      throw err;
    }
  });

  // ─── Revoke ────────────────────────────────────────────────────────────────
  app.openapi(revokeTokenRoute, async (c) => {
    const revoked = await tokenService.revoke(c.req.param("id"));
    if (!revoked) throw new NotFoundError("token not found");
    return c.json(revoked, 200);
  });

  return app;
}
