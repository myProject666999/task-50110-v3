import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { PrometheusParser, type ParseEvent, type SampleEvent } from '../src/parser.ts';
import { generateMetrics, randomChunks, doubleBits, mulberry32, randomValueText } from '../tools/gen.ts';
import { assertEventsEqual } from '../tools/compare.ts';

function parseWhole(buf: Buffer | string): ParseEvent[] {
  const p = new PrometheusParser();
  const ev = p.push(typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf);
  return ev.concat(p.end());
}

function parseChunked(buf: Buffer, sizes: number[]): ParseEvent[] {
  const p = new PrometheusParser();
  const out: ParseEvent[] = [];
  let pos = 0;
  let i = 0;
  while (pos < buf.length) {
    const n = sizes[i++ % sizes.length];
    out.push(...p.push(buf.subarray(pos, Math.min(buf.length, pos + n))));
    pos += n;
  }
  out.push(...p.end());
  return out;
}

// ---------- 要求 1、2：任意切分与整段解析一致；行收齐即交出 ----------

test('chunk-invariance: 1-byte chunks equal whole parse', () => {
  const buf = generateMetrics({ bytes: 64 * 1024, seed: 42 });
  const whole = parseWhole(buf);
  const oneByte = parseChunked(buf, [1]);
  assertEventsEqual(oneByte, whole, '1-byte');
});

test('chunk-invariance: random chunk sizes, many seeds', () => {
  for (const seed of [1, 7, 99, 12345, 999983]) {
    const buf = generateMetrics({ bytes: 128 * 1024, seed });
    const whole = parseWhole(buf);
    const p = new PrometheusParser();
    const got: ParseEvent[] = [];
    for (const c of randomChunks(buf, seed ^ 0xdead, 4096)) got.push(...p.push(c));
    got.push(...p.end());
    assertEventsEqual(got, whole, `seed=${seed}`);
  }
});

test('chunk-invariance: exhaustive 2-way split at every byte position', () => {
  const buf = generateMetrics({ bytes: 4096, seed: 555 });
  const whole = parseWhole(buf);
  for (let cut = 0; cut <= buf.length; cut++) {
    const got = parseChunked(buf, cut === 0 ? [buf.length] : [cut, buf.length]);
    assertEventsEqual(got, whole, `cut=${cut}`);
  }
});

test('multibyte UTF-8 split across chunks', () => {
  const text = 'm{l="推理实例甲"} 1\n';
  const buf = Buffer.from(text, 'utf8');
  const whole = parseWhole(buf);
  // 在每个中文字符的每个字节边界切
  for (let cut = 1; cut < buf.length; cut++) {
    assertEventsEqual(parseChunked(buf, [cut, buf.length]), whole, `cut=${cut}`);
  }
});

test('requirement 2: sample delivered in the same push that completes the line', () => {
  const p = new PrometheusParser();
  assert.deepEqual(p.push(Buffer.from('gpu_mem')), []); // 未收齐，无事件
  assert.deepEqual(p.push(Buffer.from('_bytes 12')), []); // 仍未收齐
  const ev = p.push(Buffer.from('3\nnext 4'));
  assert.equal(ev.length, 1);
  assert.equal((ev[0] as SampleEvent).value, 123);
  const ev2 = p.push(Buffer.from('\n'));
  assert.equal((ev2[0] as SampleEvent).value, 4);
  assert.deepEqual(p.end(), []);
});

// ---------- 要求 3：单行错误隔离 + 行号/字节偏移 + 末行未完成 ----------

test('bad line isolated, line number and byte offset reported', () => {
  const good1 = 'a_total 1\n';
  const bad = 'a_total{bad_label} 2\n';
  const good2 = 'b_total 3\n';
  const ev = parseWhole(good1 + bad + good2);
  assert.equal(ev.length, 3);
  assert.equal(ev[0].kind, 'sample');
  assert.equal(ev[1].kind, 'error');
  assert.equal(ev[1].line, 2);
  assert.equal(ev[1].offset, Buffer.byteLength(good1));
  assert.equal(ev[2].kind, 'sample');
  assert.equal(ev[2].line, 3);
  assert.equal(ev[2].offset, Buffer.byteLength(good1 + bad));
});

test('various malformed lines each produce one error and parsing continues', () => {
  const lines = [
    '9bad 1\n',              // 非法指标名
    'm{l=} 1\n',             // 空标签名
    'm{l="v} 1\n',           // 引号未闭合
    'm{l="v" x="1"} 1\n',    // 缺逗号
    'm{l="v"} xx\n',         // 非法数值
    'm{l="v"} 1 abc\n',      // 非法时间戳
    'm{l="v"} 1 123 junk\n', // 时间戳后垃圾
    'm{l="a\\tb"} 1\n',      // 非法转义 \t
    '#TYPE m counter\n',     // # 后无空格 -> 注释，忽略
    '# TYPE\n',              // TYPE 缺参数
    '# TYPE m bogus\n',      // 未知类型
    '# HELP 9x doc\n',       // HELP 非法名
    'ok_metric 42\n',
  ];
  const ev = parseWhole(lines.join(''));
  const errors = ev.filter((e) => e.kind === 'error');
  const samples = ev.filter((e) => e.kind === 'sample');
  assert.equal(errors.length, 11);
  assert.equal(samples.length, 1);
  assert.equal((samples[0] as SampleEvent).name, 'ok_metric');
  // 每个 error 的行号与其输入行一致
  const errLines = [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12];
  assert.deepEqual(errors.map((e) => e.line), errLines);
});

test('unfinished trailing line reported, not emitted as sample', () => {
  const ev = parseWhole('good 1\npartial 2'); // 无结尾换行
  assert.equal(ev.length, 2);
  assert.equal(ev[0].kind, 'sample');
  assert.equal(ev[1].kind, 'error');
  assert.equal((ev[1] as any).unfinished, true);
  assert.equal(ev[1].line, 2);
  assert.equal(ev[1].offset, 7);
});

test('unfinished trailing line after 1-byte chunks reports correct offset', () => {
  const ev = parseChunked(Buffer.from('ab 1\nxy 2'), [1]);
  assert.equal(ev.length, 2);
  assert.equal(ev[1].kind, 'error');
  assert.equal((ev[1] as any).unfinished, true);
  assert.equal(ev[1].line, 2);
  assert.equal(ev[1].offset, 5);
});

test('invalid UTF-8 line reported and skipped', () => {
  const buf = Buffer.concat([Buffer.from('a 1\n'), Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from('b 2\n')]);
  const ev = parseWhole(buf);
  assert.deepEqual(ev.map((e) => e.kind), ['sample', 'error', 'sample']);
});

// ---------- 要求 8：数值与标准库双精度解析逐位一致 ----------

test('value parsing bit-exact vs Number()', () => {
  const rng = mulberry32(2026);
  const corpus: string[] = [];
  for (let i = 0; i < 20000; i++) corpus.push(randomValueText(rng));
  corpus.push('1e-320', '5e-324', '2.2250738585072014e-308', '1.7976931348623157e308',
    '0', '-0', '0.1', '9007199254740993', '1e308', '1e-308', '123456789012345678901234567890');
  const p = new PrometheusParser();
  const text = corpus.map((v, i) => `m_${i} ${v}\n`).join('');
  const events = parseWhole(text);
  assert.equal(events.length, corpus.length);
  for (let i = 0; i < corpus.length; i++) {
    const v = corpus[i];
    let expected: number;
    if (v === 'NaN') expected = NaN;
    else if (v === '+Inf' || v === 'Inf') expected = Infinity;
    else if (v === '-Inf') expected = -Infinity;
    else expected = Number(v);
    const got = (events[i] as SampleEvent).value;
    assert.equal(doubleBits(got), doubleBits(expected), `value ${v} (event #${i})`);
  }
});

// ---------- 要求 7：极端情形 ----------

test('1MB label value', () => {
  const big = 'x'.repeat(1024 * 1024);
  const text = `m{l="${big}"} 1\n`;
  const buf = Buffer.from(text);
  const whole = parseWhole(buf);
  assert.equal(((whole[0] as SampleEvent).labels as any).l.length, 1024 * 1024);
  // 随机切分结果一致
  const p = new PrometheusParser();
  const got: ParseEvent[] = [];
  for (const c of randomChunks(buf, 3, 1000)) got.push(...p.push(c));
  got.push(...p.end());
  assertEventsEqual(got, whole);
});

test('5000 labels on one sample', () => {
  const labels = Array.from({ length: 5000 }, (_, i) => `k${i}="v${i}"`).join(',');
  const ev = parseWhole(`m{${labels}} 7\n`);
  const s = ev[0] as SampleEvent;
  assert.equal(Object.keys(s.labels!).length, 5000);
  assert.equal(s.labels!['k4999'], 'v4999');
  assert.equal(s.value, 7);
});

test('label named __proto__ does not pollute prototype', () => {
  const ev = parseWhole('m{__proto__="x"} 1\n');
  const s = ev[0] as SampleEvent;
  assert.equal(Object.prototype.hasOwnProperty.call(s.labels, '__proto__'), true);
  assert.equal(({} as any).polluted, undefined);
});

test('family name equal to sample name (histogram family + bare sample)', () => {
  const text = [
    '# TYPE lat histogram',
    'lat_bucket{le="1"} 5',
    'lat_bucket{le="+Inf"} 9',
    'lat_sum 3.5',
    'lat_count 9',
    'lat 42', // 与族同名
    '',
  ].join('\n');
  const ev = parseWhole(text);
  const samples = ev.filter((e) => e.kind === 'sample') as SampleEvent[];
  assert.deepEqual(samples.map((s) => s.family), ['lat', 'lat', 'lat', 'lat', 'lat']);
  assert.deepEqual(samples.map((s) => s.metricType), ['histogram', 'histogram', 'histogram', 'histogram', 'histogram']);
  // 桶顺序保持输入顺序
  assert.deepEqual(samples.slice(0, 2).map((s) => s.labels!.le), ['1', '+Inf']);
});

test('family whose name ends in _bucket is not suffix-stripped', () => {
  const text = '# TYPE foo_bucket counter\nfoo_bucket 7\n';
  const ev = parseWhole(text);
  const s = ev[1] as SampleEvent;
  assert.equal(s.family, 'foo_bucket');
  assert.equal(s.metricType, 'counter');
});

test('duplicate label: last wins (predictable)', () => {
  const ev = parseWhole('m{a="1",a="2"} 0\n');
  assert.equal((ev[0] as SampleEvent).labels!.a, '2');
});

// ---------- HELP/TYPE 内容 ----------

test('HELP unescaping: \\\\ and \\n; unknown escapes kept literal', () => {
  const ev = parseWhole('# HELP m line1\\nline2 \\\\ back \\t kept\n');
  assert.equal((ev[0] as any).text, 'line1\nline2 \\ back \\t kept');
});

test('TYPE line content and family typing', () => {
  const ev = parseWhole('# TYPE c counter\nc 1\n# TYPE g gauge\ng 2\nu 3\n');
  assert.deepEqual(
    ev.filter((e) => e.kind === 'sample').map((s) => (s as SampleEvent).metricType),
    ['counter', 'gauge', 'untyped'],
  );
});

test('CRLF line endings tolerated', () => {
  const ev = parseWhole('a 1\r\nb 2\r\n');
  assert.deepEqual(ev.map((e) => (e as SampleEvent).value), [1, 2]);
});

test('empty lines and comment lines ignored', () => {
  const ev = parseWhole('\n# just a comment\n# EOF\na 1\n\n');
  assert.deepEqual(ev.map((e) => e.kind), ['sample']);
});
