export interface ReadJsonOptionsReq {
  json: () => Promise<unknown>;
}

export interface ReadJsonOptions {
  req: ReadJsonOptionsReq;
}

/** Parses a request body as a JSON object, returning `{}` on any error or non-object shape. */
export async function readJson(
  c: ReadJsonOptions,
): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json();
    if (body && typeof body === "object" && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}
