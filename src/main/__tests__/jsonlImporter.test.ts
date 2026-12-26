// configStore pulls in electron at module load; aggregateSession never touches
// settings, so stub the module out for the node test environment.
jest.mock('../config/configStore', () => ({
  loadSettings: jest.fn(),
}));

import type Database from 'better-sqlite3';
import { JsonlImporter, JsonlRecord } from '../importers/jsonlImporter';
import { calculateCost } from '../importers/costCalculator';

// aggregateSession does not use the db — a null handle is safe here.
const importer = new JsonlImporter(null as unknown as Database.Database);

function assistantRecord(overrides: {
  model?: string;
  requestId?: string;
  timestamp?: string;
  inputTokens?: number;
  outputTokens?: number;
  speed?: string;
}): JsonlRecord {
  return {
    type: 'assistant',
    sessionId: 'session-1',
    timestamp: overrides.timestamp ?? '2026-07-20T12:35:35.000Z',
    requestId: overrides.requestId,
    cwd: 'C:\\Code\\example',
    message: {
      model: overrides.model,
      stop_reason: 'end_turn',
      usage: {
        input_tokens: overrides.inputTokens ?? 0,
        output_tokens: overrides.outputTokens ?? 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        ...(overrides.speed && { speed: overrides.speed }),
      },
    },
  };
}

describe('aggregateSession model derivation (CGUI-58)', () => {
  it('derives the model from the first assistant record when it is real', () => {
    const session = importer.aggregateSession(
      'session-1',
      [
        assistantRecord({ model: 'claude-opus-5', requestId: 'req-1', inputTokens: 100, outputTokens: 50 }),
        assistantRecord({ model: 'claude-sonnet-5', requestId: 'req-2', inputTokens: 100, outputTokens: 50 }),
      ],
      []
    );
    expect(session?.model).toBe('claude-opus-5');
  });

  it('skips a leading <synthetic> error-injection record and uses the first real model', () => {
    // Mirrors the confirmed real-world case: a locally-injected 401 record
    // (model "<synthetic>", all-zero usage) precedes the real turns.
    const session = importer.aggregateSession(
      'session-1',
      [
        assistantRecord({ model: '<synthetic>', requestId: 'req-0' }),
        assistantRecord({ model: 'claude-opus-5', requestId: 'req-1', inputTokens: 100, outputTokens: 50 }),
      ],
      []
    );
    expect(session?.model).toBe('claude-opus-5');
  });

  it('skips <synthetic> records interleaved mid-session', () => {
    const session = importer.aggregateSession(
      'session-1',
      [
        assistantRecord({ model: '<synthetic>', requestId: 'req-0' }),
        assistantRecord({ model: '<synthetic>', requestId: 'req-1' }),
        assistantRecord({ model: 'claude-sonnet-5', requestId: 'req-2', inputTokens: 100, outputTokens: 50 }),
      ],
      []
    );
    expect(session?.model).toBe('claude-sonnet-5');
  });

  it('yields model null when every assistant record is <synthetic> but tokens exist', () => {
    const session = importer.aggregateSession(
      'session-1',
      [assistantRecord({ model: '<synthetic>', requestId: 'req-0', inputTokens: 100 })],
      []
    );
    expect(session?.model).toBeNull();
  });

  it('returns null for a session with only zero-usage synthetic records', () => {
    const session = importer.aggregateSession(
      'session-1',
      [assistantRecord({ model: '<synthetic>', requestId: 'req-0' })],
      []
    );
    expect(session).toBeNull();
  });

  it('finds the real model in a subagent file when the main file only has synthetic records', () => {
    const session = importer.aggregateSession(
      'session-1',
      [assistantRecord({ model: '<synthetic>', requestId: 'req-0' })],
      [[assistantRecord({ model: 'claude-opus-5', requestId: 'req-sub-1', inputTokens: 200, outputTokens: 80 })]]
    );
    expect(session?.model).toBe('claude-opus-5');
  });
});

describe('aggregateSession hourly bucketing (CGUI-87)', () => {
  it('buckets final chunks by UTC hour and bucket totals sum to session totals', () => {
    const session = importer.aggregateSession(
      'session-1',
      [
        assistantRecord({ model: 'claude-opus-5', requestId: 'r1', timestamp: '2026-08-06T10:05:00.000Z', inputTokens: 100, outputTokens: 10 }),
        assistantRecord({ model: 'claude-opus-5', requestId: 'r2', timestamp: '2026-08-06T10:59:59.999Z', inputTokens: 200, outputTokens: 20 }),
        assistantRecord({ model: 'claude-opus-5', requestId: 'r3', timestamp: '2026-08-08T14:00:00.000Z', inputTokens: 400, outputTokens: 40 }),
      ],
      []
    );
    expect(session?.hours).toEqual([
      expect.objectContaining({ hourStart: '2026-08-06T10:00:00.000Z', inputTokens: 300, outputTokens: 30 }),
      expect.objectContaining({ hourStart: '2026-08-08T14:00:00.000Z', inputTokens: 400, outputTokens: 40 }),
    ]);
    const summedIn = session!.hours.reduce((s, h) => s + h.inputTokens, 0);
    const summedOut = session!.hours.reduce((s, h) => s + h.outputTokens, 0);
    expect(summedIn).toBe(session!.inputTokens);
    expect(summedOut).toBe(session!.outputTokens);
  });

  it('attributes a chunk without its own timestamp to the session start hour', () => {
    const noTs: JsonlRecord = {
      type: 'assistant',
      sessionId: 'session-1',
      requestId: 'r-nots',
      message: {
        model: 'claude-opus-5',
        stop_reason: 'end_turn',
        usage: { input_tokens: 50, output_tokens: 5 },
      },
    };
    const session = importer.aggregateSession(
      'session-1',
      [
        assistantRecord({ model: 'claude-opus-5', requestId: 'r1', timestamp: '2026-08-06T10:05:00.000Z', inputTokens: 100, outputTokens: 10 }),
        noTs,
      ],
      []
    );
    expect(session?.hours).toHaveLength(1);
    expect(session?.hours[0]).toEqual(
      expect.objectContaining({ hourStart: '2026-08-06T10:00:00.000Z', inputTokens: 150, outputTokens: 15 })
    );
  });

  it('includes subagent usage in the hour it occurred', () => {
    const session = importer.aggregateSession(
      'session-1',
      [assistantRecord({ model: 'claude-opus-5', requestId: 'r1', timestamp: '2026-08-06T10:05:00.000Z', inputTokens: 100, outputTokens: 10 })],
      [[assistantRecord({ model: 'claude-opus-5', requestId: 'r-sub', timestamp: '2026-08-06T11:10:00.000Z', inputTokens: 30, outputTokens: 3 })]]
    );
    expect(session?.hours.map(h => h.hourStart)).toEqual([
      '2026-08-06T10:00:00.000Z',
      '2026-08-06T11:00:00.000Z',
    ]);
  });
});

describe('aggregateSession per-request pricing (CGUI-143)', () => {
  const haiku = (requestId: string, timestamp: string, inputTokens: number) =>
    assistantRecord({ model: 'claude-haiku-5-5', requestId, timestamp, inputTokens, outputTokens: 1_000 });

  it('prices each Haiku 5.5 request at its own tier and sums them', () => {
    const session = importer.aggregateSession(
      'session-1',
      [
        haiku('r1', '2026-10-24T10:05:00.000Z', 80_000), // base tier
        haiku('r2', '2026-10-24T10:30:00.000Z', 150_000), // long-context tier
      ],
      []
    );
    const small = 80_000 * 0.1e-6 + 1_000 * 0.5e-6;
    const large = 150_000 * 0.5e-6 + 1_000 * 2.5e-6;
    expect(session!.costUsd).toBeCloseTo(small + large, 10);
    // Pricing the 230K total at either tier would be wrong
    expect(session!.costUsd).not.toBeCloseTo(
      calculateCost('claude-haiku-5-5', {
        inputTokens: 230_000, outputTokens: 2_000, cacheCreationTokens: 0, cacheReadTokens: 0,
      }).costUsd,
      6
    );
  });

  it('keeps hour-bucket costs summing to the session cost across tiers', () => {
    const session = importer.aggregateSession(
      'session-1',
      [
        haiku('r1', '2026-10-24T10:05:00.000Z', 80_000),
        haiku('r2', '2026-10-24T11:30:00.000Z', 150_000),
        haiku('r3', '2026-10-24T11:45:00.000Z', 20_000),
      ],
      []
    );
    expect(session!.hours).toHaveLength(2);
    expect(session!.hours[0].costUsd).toBeCloseTo(80_000 * 0.1e-6 + 1_000 * 0.5e-6, 10);
    const summed = session!.hours.reduce((s, h) => s + (h.costUsd ?? 0), 0);
    expect(summed).toBeCloseTo(session!.costUsd!, 10);
  });

  it('gives a flat-rate session the same cost as pricing its totals', () => {
    const session = importer.aggregateSession(
      'session-1',
      [
        assistantRecord({ model: 'claude-sonnet-5-5', requestId: 'r1', inputTokens: 300_000, outputTokens: 5_000 }),
        assistantRecord({ model: 'claude-sonnet-5-5', requestId: 'r2', inputTokens: 40_000, outputTokens: 2_000 }),
      ],
      []
    );
    expect(session!.costUsd).toBeCloseTo(
      calculateCost('claude-sonnet-5-5', {
        inputTokens: 340_000, outputTokens: 7_000, cacheCreationTokens: 0, cacheReadTokens: 0,
      }).costUsd,
      10
    );
  });

  it('leaves session and hour costs null for an unpriced model', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const session = importer.aggregateSession(
      'session-1',
      [
        assistantRecord({ model: 'claude-unknown-x', requestId: 'r1', inputTokens: 100, outputTokens: 10 }),
        assistantRecord({ model: 'claude-unknown-x', requestId: 'r2', inputTokens: 100, outputTokens: 10 }),
      ],
      []
    );
    expect(session!.costUsd).toBeNull();
    expect(session!.hours.every(h => h.costUsd === null)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1); // once per session, not per request
    warn.mockRestore();
  });
});

describe('aggregateSession fast mode (CGUI-151)', () => {
  const request = (model: string, requestId: string, hour: number, speed?: string) =>
    assistantRecord({
      model, requestId, speed, timestamp: `2026-12-01T${hour}:05:00.000Z`,
      inputTokens: 100_000, outputTokens: 10_000,
    });
  const standard = 100_000 * 4e-6 + 10_000 * 20e-6; // Opus 5.5

  afterEach(() => jest.restoreAllMocks());

  it('prices each request at the speed it ran at, in the session and its hours', () => {
    const session = importer.aggregateSession('session-1', [
      request('claude-opus-5-5', 'r1', 10),
      request('claude-opus-5-5', 'r2', 11, 'standard'),
      request('claude-opus-5-5', 'r3', 12, 'fast'),
    ], []);
    expect(session!.costUsd).toBeCloseTo(standard * 4, 10);
    const hourly = session!.hours.map(h => h.costUsd!);
    [standard, standard, standard * 2].forEach((cost, i) => expect(hourly[i]).toBeCloseTo(cost, 10));
  });

  it('prices fast requests on a model without fast rates as standard, warning once', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const session = importer.aggregateSession('session-1', [
      request('claude-sonnet-5-5', 'r1', 10, 'fast'),
      request('claude-sonnet-5-5', 'r2', 11, 'fast'),
    ], []);
    expect(session!.costUsd).toBeCloseTo(2 * (100_000 * 2e-6 + 10_000 * 10e-6), 10);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('claude-sonnet-5-5'));
  });
});

describe('aggregateSession per-request models (CGUI-144)', () => {
  const rec = (model: string | undefined, requestId: string, timestamp: string, inputTokens: number, outputTokens: number) =>
    assistantRecord({ model, requestId, timestamp, inputTokens, outputTokens });
  const flat = (model: string, inputTokens: number, outputTokens: number) =>
    calculateCost(model, { inputTokens, outputTokens, cacheCreationTokens: 0, cacheReadTokens: 0 }).costUsd;

  it('prices subagent requests at their own model, not the session model', () => {
    const session = importer.aggregateSession(
      'session-1',
      [rec('claude-fable-5-1', 'r1', '2026-10-30T10:05:00.000Z', 10_000, 1_000)],
      [
        [rec('claude-haiku-5-5', 'r-h', '2026-10-30T10:20:00.000Z', 20_000, 2_000)],
        [rec('claude-opus-5-5', 'r-o', '2026-10-30T11:10:00.000Z', 30_000, 3_000)],
      ]
    );
    expect(session!.model).toBe('claude-fable-5-1');
    expect(session!.unpricedModel).toBeNull();
    const expected =
      flat('claude-fable-5-1', 10_000, 1_000) +
      flat('claude-haiku-5-5', 20_000, 2_000) +
      flat('claude-opus-5-5', 30_000, 3_000);
    expect(session!.costUsd).toBeCloseTo(expected, 10);
    // and not the old all-at-Fable figure
    expect(session!.costUsd).toBeLessThan(flat('claude-fable-5-1', 60_000, 6_000));
    // hour buckets carry their own requests' models and still sum to the session
    expect(session!.hours[0].costUsd).toBeCloseTo(
      flat('claude-fable-5-1', 10_000, 1_000) + flat('claude-haiku-5-5', 20_000, 2_000), 10
    );
    const summed = session!.hours.reduce((s, h) => s + (h.costUsd ?? 0), 0);
    expect(summed).toBeCloseTo(session!.costUsd!, 10);
  });

  it('prices a request with no model or a <synthetic> model at the session model', () => {
    const session = importer.aggregateSession(
      'session-1',
      [
        rec('claude-sonnet-5-5', 'r1', '2026-10-30T10:05:00.000Z', 10_000, 1_000),
        rec(undefined, 'r2', '2026-10-30T10:06:00.000Z', 10_000, 1_000),
        rec('<synthetic>', 'r3', '2026-10-30T10:07:00.000Z', 10_000, 1_000),
      ],
      []
    );
    expect(session!.costUsd).toBeCloseTo(flat('claude-sonnet-5-5', 30_000, 3_000), 10);
  });

  it('leaves the session unpriced and names the model when a subagent model has no pricing', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const session = importer.aggregateSession(
      'session-1',
      [rec('claude-fable-5-1', 'r1', '2026-10-30T10:05:00.000Z', 10_000, 1_000)],
      [
        [rec('claude-future-9', 'r-f1', '2026-10-30T10:20:00.000Z', 20_000, 2_000)],
        [rec('claude-future-9', 'r-f2', '2026-10-30T11:20:00.000Z', 20_000, 2_000)],
      ]
    );
    expect(session!.model).toBe('claude-fable-5-1');
    expect(session!.costUsd).toBeNull();
    expect(session!.unpricedModel).toBe('claude-future-9');
    expect(session!.hours.every(h => h.costUsd === null)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('records the session model as unpriced when it is the one missing', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const session = importer.aggregateSession(
      'session-1',
      [rec('claude-future-9', 'r1', '2026-10-30T10:05:00.000Z', 100, 10)],
      []
    );
    expect(session!.costUsd).toBeNull();
    expect(session!.unpricedModel).toBe('claude-future-9');
    warn.mockRestore();
  });
});
