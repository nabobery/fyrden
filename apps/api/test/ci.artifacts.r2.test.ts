import { describe, expect, it } from "vitest";
import { artifactR2Code } from "../src/ci/artifacts/r2.js";

describe("an artifact's R2 error code", () => {
  it("is the five digits in parentheses that end the message", () => {
    expect(artifactR2Code(new Error("completeMultipartUpload: upload not found (10024)"))).toBe(
      10024,
    );
    expect(artifactR2Code(new Error("uploadPart: invalid part (10048)"))).toBe(10048);
  });

  it("is none for a code anywhere but the end, a bare 'does not exist', or no message", () => {
    expect(artifactR2Code(new Error("failed (10024) while retrying"))).toBeUndefined();
    expect(
      artifactR2Code(new Error("The specified multipart upload does not exist.")),
    ).toBeUndefined();
    expect(artifactR2Code(new Error(""))).toBeUndefined();
    expect(artifactR2Code(new Error("failed (10024) "))).toBeUndefined();
    expect(artifactR2Code(undefined)).toBeUndefined();
  });
});
