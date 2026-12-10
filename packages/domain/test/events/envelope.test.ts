import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  compareVersion,
  type DomainEvent,
  ENVELOPE_FORMAT,
  type Envelope,
  EnvelopeSchema,
  envelopeBytes,
  envelopeFormat,
  eventEnvelope,
  eventKey,
  MAX_ENVELOPE_EVENTS,
  parseEnvelope,
  parseEventKey,
  safeParseEnvelope,
} from "../../src/events/envelope.js";

const REPO = "rep_01K742SG0021RA8PP539MVRVBJ";
const OTHER = "rep_01K742SG00YFQ5D2E90NP22GMM";

const position = fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER });

function event(overrides: Partial<DomainEvent> = {}): DomainEvent {
  return {
    id: { sourceId: REPO, epochGen: 1, sourceSeq: 1 },
    type: "repo.updated",
    at: 1_760_000_000_000,
    actor: "usr_01K742SG00NAWD8WB4RTMJF8H7",
    actChain: [],
    ownerGen: 1,
    entity: {
      type: "repo",
      id: REPO,
      version: 1,
      deleted: false,
      row: { name: "r" },
    },
    data: null,
    stored: false,
    ...overrides,
  };
}

const envelope = (events: DomainEvent[]): Envelope => eventEnvelope(REPO, events);

describe("event keys", () => {
  it("round-trip every id", () => {
    fc.assert(
      fc.property(fc.constantFrom(REPO, OTHER), position, position, (sourceId, epochGen, seq) => {
        const id = { sourceId, epochGen, sourceSeq: seq };
        expect(parseEventKey(eventKey(id))).toEqual(id);
      }),
    );
  });

  it("reject anything that is not a key", () => {
    for (const key of [
      "",
      REPO,
      `${REPO}:1`,
      `${REPO}:0:1`,
      `${REPO}:1:0`,
      `${REPO}:1:-1`,
      `${REPO}:1:1.5`,
      `${REPO}:01:1`,
      `${REPO}:1:1:1`,
      `${REPO}:1:9007199254740992`,
      "usr_x:1:1",
    ])
      expect(parseEventKey(key), key).toBeUndefined();
  });
});

describe("compareVersion", () => {
  const version = fc.record({ epochGen: position, version: position });

  it("orders by epoch first, then by version", () => {
    expect(compareVersion({ epochGen: 2, version: 1 }, { epochGen: 1, version: 9 })).toBe(1);
    expect(compareVersion({ epochGen: 1, version: 9 }, { epochGen: 2, version: 1 })).toBe(-1);
    expect(compareVersion({ epochGen: 1, version: 3 }, { epochGen: 1, version: 2 })).toBe(1);
    expect(compareVersion({ epochGen: 1, version: 3 }, { epochGen: 1, version: 3 })).toBe(0);
  });

  it("is a total order", () => {
    fc.assert(
      fc.property(version, version, version, (a, b, c) => {
        expect(compareVersion(a, b)).toBe(-compareVersion(b, a) || 0);
        if (compareVersion(a, b) <= 0 && compareVersion(b, c) <= 0)
          expect(compareVersion(a, c)).toBeLessThanOrEqual(0);
        expect(compareVersion(a, a)).toBe(0);
      }),
    );
  });
});

describe("parseEnvelope", () => {
  it("accepts a well-formed envelope", () => {
    const value = envelope([event(), event({ id: { sourceId: REPO, epochGen: 1, sourceSeq: 2 } })]);
    expect(parseEnvelope(JSON.parse(JSON.stringify(value)))).toEqual({ ok: true, envelope: value });
  });

  it("accepts an event without an entity (activity) and a stored one", () => {
    const value = envelope([
      event({ type: "push", entity: null, data: { refs: [] } }),
      event({
        id: { sourceId: REPO, epochGen: 1, sourceSeq: 2 },
        entity: { type: "repo", id: REPO, version: 2, deleted: false, row: null },
        stored: true,
      }),
    ]);
    expect(parseEnvelope(value).ok).toBe(true);
  });

  it.each<[string, unknown]>([
    ["not an object", "hello"],
    ["no events", { sourceId: REPO, events: [] }],
    [
      "an event from another source",
      envelope([event({ id: { sourceId: OTHER, epochGen: 1, sourceSeq: 1 } })]),
    ],
    ["a duplicate event", envelope([event(), event()])],
    ["a bad source id", { sourceId: "repo-1", events: [event()] }],
    ["a zero epoch", envelope([event({ id: { sourceId: REPO, epochGen: 0, sourceSeq: 1 } })])],
    [
      "a fractional sequence",
      envelope([event({ id: { sourceId: REPO, epochGen: 1, sourceSeq: 1.5 } })]),
    ],
    ["a bad type", envelope([event({ type: "Repo Updated" })])],
    [
      "a live entity without its row",
      envelope([
        event({ entity: { type: "repo", id: REPO, version: 1, deleted: false, row: null } }),
      ]),
    ],
    [
      "a deleted entity with a row",
      envelope([event({ entity: { type: "repo", id: REPO, version: 1, deleted: true, row: {} } })]),
    ],
    ["a stored event that still carries its row", envelope([event({ stored: true })])],
    [
      "a stored event that still carries data",
      envelope([event({ entity: null, data: {}, stored: true })]),
    ],
    ["an unknown field", envelope([{ ...event(), extra: 1 } as DomainEvent])],
    ["an oversized actor", envelope([event({ actor: "u".repeat(257) })])],
  ])("rejects %s", (_, value) => {
    expect(parseEnvelope(value)).toMatchObject({ ok: false });
  });

  it("refuses more events than an envelope carries without reading them", () => {
    const parsed = EnvelopeSchema.safeParse({
      v: ENVELOPE_FORMAT,
      sourceId: REPO,
      events: Array.from({ length: MAX_ENVELOPE_EVENTS + 1 }, () => ({})),
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.code)).toEqual(["too_big"]);
  });

  it("stops at the first invalid event, whatever the rest hold", () => {
    // Each event's audience within its limit, the whole within the event cap: hundreds of
    // thousands of issues validated at once.
    const crowded = {
      sourceId: REPO,
      events: [
        event(),
        ...Array.from({ length: 380 }, () => ({
          feed: { audience: Array.from({ length: 100 }, () => ({})) },
        })),
      ],
    };
    const parsed = safeParseEnvelope(crowded);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.length).toBeLessThan(1_000);
    expect(
      parsed.error?.issues.every((issue) => issue.path[0] === "events" && issue.path[1] === 1),
    ).toBe(true);
    expect(safeParseEnvelope(envelope([event()])).success).toBe(true);
    expect(parseEnvelope(crowded)).toMatchObject({ ok: false });
  });
});

describe("envelopeBytes", () => {
  it("counts the UTF-8 bytes of the JSON a queue message carries", () => {
    const value = envelope([event({ entity: null, data: { title: "ü" } })]);
    expect(envelopeBytes(value)).toBe(new TextEncoder().encode(JSON.stringify(value)).length);
    expect(envelopeBytes(value)).toBe(JSON.stringify(value).length + 1);
  });
});

describe("envelope formats", () => {
  const events = [event(), event({ id: { sourceId: REPO, epochGen: 1, sourceSeq: 2 } })];
  const asSent = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
  const notTheFormat = fc.anything().filter((v) => v !== ENVELOPE_FORMAT);

  it("are written as format 1, named in `v`", () => {
    expect(ENVELOPE_FORMAT).toBe(1);
    const written = eventEnvelope(REPO, events);
    expect(Object.keys(written)).toEqual(["v", "sourceId", "events"]);
    expect(parseEnvelope(asSent(written))).toEqual({ ok: true, envelope: written });
  });

  it("read one that names no format, as written before formats were numbered, as format 1", () => {
    const unversioned = { sourceId: REPO, events };
    expect(envelopeFormat(asSent(unversioned))).toBe(1);
    expect(parseEnvelope(asSent(unversioned))).toEqual({
      ok: true,
      envelope: eventEnvelope(REPO, events),
    });
  });

  it("read an envelope the same whether it names format 1 or none", () => {
    fc.assert(
      fc.property(fc.subarray(events, { minLength: 1 }), (some) => {
        const named = safeParseEnvelope(asSent(eventEnvelope(REPO, some)));
        const unnamed = safeParseEnvelope(asSent({ sourceId: REPO, events: some }));
        expect(named.success).toBe(true);
        expect(unnamed).toEqual(named);
      }),
    );
  });

  it("refuse any other format before reading its events, with one issue at `v`", () => {
    fc.assert(
      fc.property(
        notTheFormat,
        fc.constantFrom<unknown[]>(
          events,
          [{}],
          Array.from({ length: 5 }, () => ({ x: 1 })),
        ),
        (v, some) => {
          const value = { v, sourceId: REPO, events: some };
          expect(envelopeFormat(value)).toBeUndefined();
          const parsed = safeParseEnvelope(value);
          expect(parsed.success).toBe(false);
          expect(parsed.error?.issues).toHaveLength(1);
          expect(parsed.error?.issues[0]).toMatchObject({
            path: ["v"],
            message: "unsupported envelope format",
          });
          expect(parseEnvelope(value)).toMatchObject({ ok: false });
        },
      ),
    );
  });

  it("refuse an array, whatever properties it carries", () => {
    const array = Object.assign([], { sourceId: REPO, events });
    expect(safeParseEnvelope(array).success).toBe(false);
  });

  it("name `v` as the envelope's own field, not one it inherits", () => {
    const inherited = Object.assign(Object.create({ v: 2 }) as object, {
      sourceId: REPO,
      events,
    });
    expect(envelopeFormat(inherited)).toBe(1);
  });

  it("are required of every envelope produced", () => {
    // @ts-expect-error an envelope names its format
    const unnamed: Envelope = { sourceId: REPO, events };
    // @ts-expect-error only the format this release writes
    const other: Envelope = { v: 2, sourceId: REPO, events };
    expect([unnamed, other]).toHaveLength(2);
  });
});
