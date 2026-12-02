import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { supportedTimezones } from "./admin-ui-preferences-pages.ts";

describe("supportedTimezones", () => {
  afterEach(() => {
    spyOn(Intl, "supportedValuesOf").mockRestore();
  });

  it("returns the runtime zones unchanged when they include UTC", () => {
    spyOn(Intl, "supportedValuesOf").mockReturnValue(["UTC", "Asia/Tokyo"]);
    expect(supportedTimezones()).toEqual(["UTC", "Asia/Tokyo"]);
  });

  it("prepends UTC when the runtime omits it", () => {
    spyOn(Intl, "supportedValuesOf").mockReturnValue(["Asia/Tokyo"]);
    expect(supportedTimezones()).toEqual(["UTC", "Asia/Tokyo"]);
  });
});
