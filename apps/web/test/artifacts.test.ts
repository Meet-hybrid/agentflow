import { describe, expect, it } from "vitest";
import {
  type ArtifactLimits,
  artifactFilenameFromDisposition,
  formatBytes,
  validateArtifactFile,
} from "../src/api.ts";

const limits: ArtifactLimits = {
  maxBytes: 1024,
  maxPerTask: 20,
  contentTypes: ["text/plain", "application/pdf"],
};

describe("artifact file validation", () => {
  it("accepts an allowed file within the size limit", () => {
    expect(
      validateArtifactFile({ name: "a.txt", size: 10, type: "text/plain" }, limits),
    ).toBeNull();
  });

  it("explains empty, oversize and disallowed-type files", () => {
    expect(validateArtifactFile({ name: "a.txt", size: 0, type: "text/plain" }, limits)).toContain(
      "empty",
    );
    expect(
      validateArtifactFile({ name: "a.txt", size: 2048, type: "text/plain" }, limits),
    ).toContain("limited to 1.0 KiB");
    expect(validateArtifactFile({ name: "a.html", size: 10, type: "text/html" }, limits)).toContain(
      "allowed types: text/plain, application/pdf",
    );
    expect(validateArtifactFile({ name: "a.bin", size: 10, type: "" }, limits)).toContain(
      "unknown",
    );
  });
});

describe("artifact download helpers", () => {
  it("formats sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KiB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MiB");
  });

  it("reads the filename from Content-Disposition, preferring the UTF-8 form", () => {
    expect(
      artifactFilenameFromDisposition(
        "attachment; filename=\"report _.txt\"; filename*=UTF-8''report%20%E2%9C%93.txt",
        "fallback.txt",
      ),
    ).toBe("report ✓.txt");
    expect(artifactFilenameFromDisposition('attachment; filename="a.txt"', "fallback.txt")).toBe(
      "a.txt",
    );
    expect(artifactFilenameFromDisposition(null, "fallback.txt")).toBe("fallback.txt");
  });
});
