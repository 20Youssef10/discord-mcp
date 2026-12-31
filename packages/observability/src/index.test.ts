import { describe, expect, it } from 'vitest';
import { createMetrics, MetricsRegistry, redactValue } from './index.ts';

describe('MetricsRegistry.render', () => {
  it('renders a byte-identical Prometheus snapshot', () => {
    const metrics = new MetricsRegistry();
    metrics.inc('http_requests_total', { outcome: 'ok' }, 2);
    metrics.inc('http_requests_total', { outcome: 'error', status: 500 }, 1);
    metrics.inc('discord_calls_total');
    metrics.inc('http_requests_total', { outcome: 'ok' }, 3);

    expect(metrics.render()).toBe(
      [
        '# TYPE discord_calls_total counter',
        'discord_calls_total 1',
        '# TYPE http_requests_total counter',
        'http_requests_total{outcome="ok"} 5',
        'http_requests_total{outcome="error",status="500"} 1',
        '',
      ].join('\n'),
    );
  });

  it('escapes label values without changing the exposition format', () => {
    const metrics = createMetrics();
    metrics.inc('audit_events_total', { tool: 'a"b\\c\nd' });

    expect(metrics.render()).toBe(
      ['# TYPE audit_events_total counter', 'audit_events_total{tool="a\\"b\\\\c\\nd"} 1', ''].join(
        '\n',
      ),
    );
    expect(metrics.get('audit_events_total', { tool: 'a"b\\c\nd' })).toBe(1);
  });

  it('renders an empty registry as a single newline', () => {
    expect(new MetricsRegistry().render()).toBe('\n');
  });
});

describe('redactValue', () => {
  it('handles circular structures without expanding forever', () => {
    const value: Record<string, unknown> = { name: 'ok' };
    value.self = value;
    expect(redactValue(value)).toEqual({ name: 'ok', self: '[circular]' });
  });
});
