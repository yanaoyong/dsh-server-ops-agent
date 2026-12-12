import { describe, it, expect, vi } from 'vitest';
import { OncallEngine } from '../../src/server/oncall/engine.js';
import { createDefaultRules } from '../../src/shared/rules.js';

const RAW_LOG = 'RAW_LOG_SENTINEL_9912';

function makeHarness(opts: { maxStepsPerRun?: number; l0Enabled?: boolean; failUnits?: string[] } = {}) {
  const { maxStepsPerRun = 6, l0Enabled = true, failUnits = [] } = opts;
  const base = createDefaultRules();
  const rules = { ...base, enabled: true, l0: { ...base?.l0, enabled: l0Enabled, maxStepsPerRun } };
  const recorded: unknown[] = [];
  const read = vi.fn(async (action: string, data?: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (action === 'overview') return { host: 'test', ok: false };
    if (action === 'runtime.inspect') {
      const units = Array.isArray(data?.units) ? (data.units as string[]) : [];
      return { units: units.map((u) => ({ unit: u, activeState: 'failed', result: 'timeout', execMainStatus: 255 })) };
    }
    if (action === 'logs.tail') {
      const unit = String(data?.unit ?? '');
      if (failUnits.includes(unit)) throw new Error(`tail failed: ${unit}`);
      return { unit, lines: [`${RAW_LOG} line1`, 'status=255'], text: RAW_LOG };
    }
    return {};
  });
  const rpc = {
    read,
    getDailyBudgetUsage: vi.fn(() => ({ runs: 0, tokens: 0 })),
    recordRun: vi.fn((run: unknown) => { recorded.push(run); }),
  };
  const llm = { isConfigured: vi.fn(() => false) };
  const engine = new OncallEngine({ host: "test", rules: rules as typeof base, rpc: rpc as any, llm: llm as any });
  return { engine, read, recorded };
}

const makeEvent = (detail: Record<string, unknown>) => ({
  kind: 'incident' as const,
  signal: 'systemd-failed',
  title: 'failed',
  detail,
});

describe('OncallEngine systemd-failed L0 evidence', () => {
  it('budget=1 only reads overview', async () => {
    const { engine, read } = makeHarness({ maxStepsPerRun: 1 });
    const res = await engine.handleEvent(makeEvent({ units: ['a.service', 'b.service'] }));
    expect(read.mock.calls.map(([a]) => a)).toEqual(['overview']);
    expect(res.stepsUsed).toBe(1);
  });

  it('budget=3 reads overview, runtime.inspect, and 1 logs.tail', async () => {
    const { engine, read } = makeHarness({ maxStepsPerRun: 3 });
    const res = await engine.handleEvent(makeEvent({ units: ['a.service', 'b.service', 'c.service'] }));
    expect(read.mock.calls.map(([a]) => a)).toEqual(['overview', 'runtime.inspect', 'logs.tail']);
    expect(read.mock.calls[1][1]).toEqual(expect.objectContaining({ units: ['a.service', 'b.service', 'c.service'] }));
    expect(read.mock.calls[2][1]).toEqual(expect.objectContaining({ unit: 'a.service', lines: expect.any(Number) }));
    expect(res.stepsUsed).toBe(3);
  });

  it('budget=6 filters invalid units, deduplicates, caps logs.tail, and hides raw logs', async () => {
    const { engine, read, recorded } = makeHarness({ maxStepsPerRun: 6 });
    const bad = ['../etc/passwd', 'bad;id', 'bad$(id)', 'bad|cat', 'bad&&ls', 'bad`id`'];
    const clean = ['a.service', 'b.service', 'c.service', 'd.service', 'e.service'];
    const res = await engine.handleEvent(makeEvent({ units: ['a.service', ...bad, ...clean] }));
    expect(read.mock.calls.map(([a]) => a)).toEqual(['overview', 'runtime.inspect', 'logs.tail', 'logs.tail', 'logs.tail', 'logs.tail']);
    expect(read.mock.calls[1][1]).toEqual(expect.objectContaining({ units: clean }));
    expect(read.mock.calls.slice(2).map(([, d]) => d?.unit)).toEqual(clean.slice(0, 4));
    expect(res.stepsUsed).toBe(6);
    expect(recorded.length).toBeGreaterThan(0);
    expect(JSON.stringify({ res, recorded })).not.toContain(RAW_LOG);
  });

  it('continues collecting next unit logs when one logs.tail throws', async () => {
    const { engine, read } = makeHarness({ maxStepsPerRun: 6, failUnits: ['a.service'] });
    await engine.handleEvent(makeEvent({ units: ['a.service', 'b.service', 'c.service'] }));
    const tailUnits = read.mock.calls.filter(([a]) => a === 'logs.tail').map(([, d]) => d?.unit);
    expect(tailUnits).toEqual(['a.service', 'b.service', 'c.service']);
  });

  it('skips all reads when l0 is disabled', async () => {
    const { engine, read } = makeHarness({ l0Enabled: false, maxStepsPerRun: 6 });
    const res = await engine.handleEvent(makeEvent({ units: ['a.service'] }));
    expect(read).not.toHaveBeenCalled();
    expect(res.stepsUsed).toBe(0);
  });

  it('supports legacy detail.unit string', async () => {
    const { engine, read } = makeHarness({ maxStepsPerRun: 6 });
    const res = await engine.handleEvent(makeEvent({ unit: 'legacy.service' }));
    expect(read.mock.calls.map(([a]) => a)).toEqual(['overview', 'runtime.inspect', 'logs.tail']);
    expect(read.mock.calls[1][1]).toEqual(expect.objectContaining({ units: ['legacy.service'] }));
    expect(read.mock.calls[2][1]).toEqual(expect.objectContaining({ unit: 'legacy.service', lines: expect.any(Number) }));
    expect(res.stepsUsed).toBe(3);
  });
});
