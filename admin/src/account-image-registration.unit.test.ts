/**
 * admin/src/account-image-registration.unit.test.ts
 * Registration logic over in-memory services and a registry-client double.
 */

import { describe, expect, it } from "bun:test";
import {
  AccountImageRegistration,
  parseRegistryCredential,
} from "./account-image-registration.ts";
import { UnprocessableEntityError } from "./errors.ts";
import { UnsupportedRegistryError } from "./registry-client.ts";
import {
  FakeImages,
  FakeRegistries,
  makeResolveDouble,
} from "./test-support/fake-account-images.ts";

describe("parseRegistryCredential", () => {
  it("splits user:secret at the first colon", () => {
    expect(parseRegistryCredential("u:p:q")).toEqual({
      username: "u",
      password: "p:q",
    });
  });
  it("uses a fixed user for a bare secret", () => {
    expect(parseRegistryCredential("secret")).toEqual({
      username: "token",
      password: "secret",
    });
  });
});

describe("AccountImageRegistration", () => {
  async function setup(readBaseVersion?: () => Promise<string | null>) {
    const images = new FakeImages();
    const registries = new FakeRegistries(images);
    const double = makeResolveDouble();
    const reg = await registries.create("a1", { name: "m", host: "ghcr.io" });
    const registration = new AccountImageRegistration({
      registries,
      images,
      resolveDigest: double.resolveDigest,
      fetch: async () => new Response(null),
      ...(readBaseVersion ? { readBaseVersion } : {}),
    });
    return { registration, images, double, reg };
  }

  it("leaves the base version unset when it cannot be read", async () => {
    const { registration, reg } = await setup(async () => {
      throw new Error("no label");
    });
    const image = await registration.register("a1", {
      registryId: reg.id,
      repository: "team/app",
      tag: "1",
    });
    expect(image.platformBaseVersion).toBeNull();
  });

  it("does not pass a credential for a registry without one", async () => {
    const { registration, reg, double } = await setup();
    await registration.register("a1", {
      registryId: reg.id,
      repository: "team/app",
      tag: "1",
    });
    expect(double.calls[0]).not.toHaveProperty("credential");
  });

  it("maps an unsupported registry to 422 and stores nothing", async () => {
    const { registration, reg, double, images } = await setup();
    double.fail = () => new UnsupportedRegistryError("ghcr.io");
    await expect(
      registration.register("a1", {
        registryId: reg.id,
        repository: "team/app",
        tag: "1",
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
    expect(images.rows.size).toBe(0);
  });
});
