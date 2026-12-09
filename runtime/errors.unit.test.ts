import { describe, expect, it } from "bun:test";
import * as errors from "./errors.ts";

const { ApiError } = errors;

const CASES: Array<[string, number, string]> = [
  ["NotFoundError", 404, "Not found"],
  ["ConflictError", 409, "Conflict"],
  ["BadRequestError", 400, "Bad request"],
  ["ForbiddenError", 403, "Forbidden"],
  ["UnprocessableEntityError", 422, "Unprocessable entity"],
  ["BadGatewayError", 502, "Bad gateway"],
];

describe("ApiError", () => {
  it("carries statusCode and message and is an Error", () => {
    const err = new ApiError(418, "teapot");
    expect(err).toBeInstanceOf(Error);
    expect(err.statusCode).toBe(418);
    expect(err.message).toBe("teapot");
    expect(err.name).toBe("ApiError");
  });
});

describe.each(CASES)("%s", (name, status, defaultMessage) => {
  const Ctor = (
    errors as unknown as Record<
      string,
      new (
        m?: string,
      ) => InstanceType<typeof ApiError>
    >
  )[name]!;

  it("maps to its HTTP status with a default message", () => {
    const err = new Ctor();
    expect(err.statusCode).toBe(status);
    expect(err.message).toBe(defaultMessage);
    expect(err.name).toBe(name);
  });

  it("accepts a custom message", () => {
    expect(new Ctor("custom").message).toBe("custom");
  });

  it("is an ApiError and Error (instanceof survives subclassing)", () => {
    const err = new Ctor();
    expect(err).toBeInstanceOf(Ctor);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toBeInstanceOf(Error);
  });

  it("serializes to the { error } body the handler emits", () => {
    const err = new Ctor("boom");
    expect({ error: err.message }).toEqual({ error: "boom" });
    expect(String(err)).toBe(`${name}: boom`);
  });
});
