/**
 * 事件序列深比较（值按 64 位逐位比较，区分 NaN / ±0）。
 */
import { strict as assert } from 'node:assert';
import type { ParseEvent, SampleEvent } from '../src/parser.ts';
import { doubleBits } from './gen.ts';

function labelsEqual(a: Record<string, string> | null, b: Record<string, string> | null): boolean {
  if (a === null || b === null) return a === b;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i] || a[ka[i]] !== b[kb[i]]) return false;
  }
  return true;
}

export function eventsEqual(a: ParseEvent, b: ParseEvent): boolean {
  if (a.kind !== b.kind) return false;
  if (a.line !== b.line || a.offset !== b.offset) return false;
  switch (a.kind) {
    case 'help':
      return a.name === (b as typeof a).name && a.text === (b as typeof a).text;
    case 'type':
      return a.name === (b as typeof a).name && a.metricType === (b as typeof a).metricType;
    case 'error':
      return a.message === (b as typeof a).message && a.unfinished === (b as typeof a).unfinished;
    case 'sample': {
      const s = b as SampleEvent;
      return (
        a.name === s.name &&
        a.family === s.family &&
        a.metricType === s.metricType &&
        doubleBits(a.value) === doubleBits(s.value) &&
        a.timestamp === s.timestamp &&
        labelsEqual(a.labels, s.labels)
      );
    }
  }
}

export function assertEventsEqual(actual: ParseEvent[], expected: ParseEvent[], ctx = ''): void {
  assert.equal(
    actual.length,
    expected.length,
    `${ctx} event count differs: ${actual.length} vs ${expected.length}\nfirst diff around:\n` +
      JSON.stringify(actual.slice(0, 5)) + '\nvs\n' + JSON.stringify(expected.slice(0, 5)),
  );
  for (let i = 0; i < actual.length; i++) {
    if (!eventsEqual(actual[i], expected[i])) {
      assert.fail(`${ctx} event #${i} differs:\nactual:   ${JSON.stringify(actual[i])}\nexpected: ${JSON.stringify(expected[i])}`);
    }
  }
}
