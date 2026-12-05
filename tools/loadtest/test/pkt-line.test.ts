import { describe, expect, it } from "vitest";
import {
  advertisedRefs,
  lsRefsRequest,
  readAdvertisement,
  readPktLines,
} from "../git/lib/pkt-line.ts";

const text = new TextEncoder();

describe("lsRefsRequest", () => {
  it("frames the command, a delimiter, the arguments and a flush", () => {
    const body = new TextDecoder().decode(lsRefsRequest(["peel", "ref-prefix refs/heads/"]));
    expect(body).toBe(
      "0014command=ls-refs\n0001" + "0009peel\n" + "001bref-prefix refs/heads/\n" + "0000",
    );
  });
});

describe("readPktLines", () => {
  it("splits data lines and marks flush and delimiter packets", () => {
    const wire = text.encode("000cabc def\n0001000bhello\n\n0000");
    expect(readPktLines(wire)).toEqual([
      { kind: "data", text: "abc def\n" },
      { kind: "delim" },
      { kind: "data", text: "hello\n\n" },
      { kind: "flush" },
    ]);
  });

  it("refuses a length shorter than its own header", () => {
    expect(() => readPktLines(text.encode("0003"))).toThrow(/pkt-line length 3/);
  });

  it("refuses a packet that runs past the end", () => {
    expect(() => readPktLines(text.encode("0010short"))).toThrow(/runs past the end/);
  });

  it("refuses a header that is not hexadecimal", () => {
    expect(() => readPktLines(text.encode("zzzz"))).toThrow(/not a pkt-line length/);
  });
});

describe("advertisedRefs", () => {
  const oid = "a".repeat(40);

  it("takes each ref name from ls-refs lines, ignoring attributes", () => {
    expect(
      advertisedRefs([
        { kind: "data", text: `${oid} HEAD symref-target:refs/heads/main\n` },
        { kind: "data", text: `${oid} refs/heads/main\n` },
        { kind: "data", text: `${oid} refs/tags/v1 peeled:${"b".repeat(40)}\n` },
        { kind: "flush" },
      ]),
    ).toEqual(["HEAD", "refs/heads/main", "refs/tags/v1"]);
  });

  it("takes names from a receive-pack advertisement, capabilities after a NUL", () => {
    expect(
      advertisedRefs([
        { kind: "data", text: "# service=git-receive-pack\n" },
        { kind: "flush" },
        { kind: "data", text: `${oid} refs/heads/main\0report-status delete-refs\n` },
        { kind: "data", text: `${oid} refs/heads/b1\n` },
        { kind: "flush" },
      ]),
    ).toEqual(["refs/heads/main", "refs/heads/b1"]);
  });

  it("refuses a line that is not an object id and a name", () => {
    expect(() => advertisedRefs([{ kind: "data", text: "ERR no such repository\n" }])).toThrow(
      /unexpected advertisement line/,
    );
  });
});

describe("readAdvertisement", () => {
  const oid = "a".repeat(40);
  const frame = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;
  const service = `${frame("# service=git-receive-pack\n")}0000`;
  const caps = "report-status report-status-v2 delete-refs side-band-64k quiet atomic ofs-delta";

  it("charges the service header, capabilities and flushes apart from the refs", () => {
    const wire = new TextEncoder().encode(
      `${service}${frame(`${oid} refs/heads/main\0${caps}\n`)}0000`,
    );
    const ad = readAdvertisement(wire);
    expect(ad.names).toEqual(["refs/heads/main"]);
    expect(ad.refBytes).toBe(4 + `${oid} refs/heads/main\n`.length);
    expect(ad.refBytes + ad.framingBytes).toBe(wire.length);
  });

  it("refuses an answer cut off before its final flush", () => {
    const wire = new TextEncoder().encode(
      `${service}${frame(`${oid} refs/heads/main\0${caps}\n`)}`,
    );
    expect(() => readAdvertisement(wire)).toThrow(/does not end with a flush/);
  });

  it("refuses an answer that ends inside a packet", () => {
    const wire = new TextEncoder().encode(`${service}${frame(`${oid} refs/heads/main\n`)}00`);
    expect(() => readAdvertisement(wire)).toThrow();
  });
});
