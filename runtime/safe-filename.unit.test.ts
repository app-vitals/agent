import { describe, expect, it } from "bun:test";
import {
  SAFE_FILENAME_FALLBACK,
  SAFE_FILENAME_MAX_LENGTH,
  safeFilename,
} from "./safe-filename.ts";

describe("safeFilename", () => {
  it("keeps ordinary names unchanged", () => {
    expect(safeFilename("report-v2_final.pdf")).toBe("report-v2_final.pdf");
  });
  it("neutralizes slashes and backslashes", () => {
    expect(safeFilename("a/b\\c.txt")).toBe("a_b_c.txt");
    expect(safeFilename("a/b\\c.txt")).not.toMatch(/[/\\]/);
  });
  it("neutralizes dot segments", () => {
    expect(safeFilename("..")).toBe(SAFE_FILENAME_FALLBACK);
    expect(safeFilename(".")).toBe(SAFE_FILENAME_FALLBACK);
    expect(safeFilename("../../etc/passwd")).toBe("_.._etc_passwd");
  });
  it("strips leading dots so names are never hidden", () => {
    expect(safeFilename(".bashrc")).toBe("bashrc");
  });
  it("neutralizes an absolute path", () => {
    const out = safeFilename("/etc/passwd");
    expect(out).toBe("_etc_passwd");
  });
  it("replaces unicode characters", () => {
    expect(safeFilename("résumé.txt")).toBe("r_sum_.txt");
  });
  it("falls back for empty input", () => {
    expect(safeFilename("")).toBe(SAFE_FILENAME_FALLBACK);
  });
  it("caps very long names", () => {
    expect(safeFilename("a".repeat(1000)).length).toBe(
      SAFE_FILENAME_MAX_LENGTH,
    );
  });
});
