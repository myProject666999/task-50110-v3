/**
 * 要求 6：5000 个目标交错到达，结果互不串扰，总内存增量 <= 300MB。
 * 每个目标一份独立指标文本，随机切块后按随机顺序交错喂给 5000 个解析器。
 * 正确性用事件流滚动哈希对拍（不驻留事件对象，避免测试框架自身占用
 * 被算进解析器内存）；哈希相同当且仅当事件序列逐项一致。
 */
import { PrometheusParser, type ParseEvent } from '../src/parser.ts';
import { generateMetrics, randomChunks } from '../tools/gen.ts';

const N = 5000;
const PER_TARGET_KB = 16;

// ---- 事件流滚动哈希（两条 32 位通道） ----
const dv = new DataView(new ArrayBuffer(8));
class Hasher {
  h1 = 0x811c9dc5;
  h2 = 0x85ebca6b;
  mixNum(x: number): void {
    this.h1 = Math.imul(this.h1 ^ x | 0, 0x01000193);
    this.h2 = Math.imul(this.h2 ^ x | 0, 0x9e3779b1);
    this.h1 = Math.imul((this.h1 << 13) | (this.h1 >>> 19), 0x01000193) ^ this.h2;
  }
  mixStr(s: string): void {
    for (let i = 0; i < s.length; i++) this.mixNum(s.charCodeAt(i));
    this.mixNum(0xff);
  }
  mixEvent(e: ParseEvent): void {
    this.mixNum(e.line);
    this.mixNum(e.offset);
    this.mixStr(e.kind);
    switch (e.kind) {
      case 'help':
        this.mixStr(e.name);
        this.mixStr(e.text);
        break;
      case 'type':
        this.mixStr(e.name);
        this.mixStr(e.metricType);
        break;
      case 'error':
        this.mixStr(e.message);
        this.mixNum(e.unfinished ? 1 : 0);
        break;
      case 'sample': {
        this.mixStr(e.name);
        this.mixStr(e.family);
        this.mixStr(e.metricType);
        dv.setFloat64(0, e.value);
        this.mixNum(dv.getUint32(0));
        this.mixNum(dv.getUint32(4));
        this.mixNum(e.timestamp === null ? -1 : 0);
        if (e.timestamp !== null) this.mixNum(e.timestamp);
        if (e.labels === null) {
          this.mixNum(-2);
        } else {
          for (const k of Object.keys(e.labels)) {
            this.mixStr(k);
            this.mixStr(e.labels[k]);
          }
        }
        break;
      }
    }
  }
  digest(): string {
    return (this.h1 >>> 0).toString(16) + ':' + (this.h2 >>> 0).toString(16);
  }
}

console.log(`generating ${N} targets x ${PER_TARGET_KB}KB...`);
const docs: Buffer[] = [];
for (let i = 0; i < N; i++) {
  docs.push(generateMetrics({ bytes: PER_TARGET_KB * 1024, seed: i * 31 + 7, prefix: `t${i}` }));
}

// 参考哈希：每个目标整段解析
const expected: string[] = docs.map((doc) => {
  const p = new PrometheusParser();
  const h = new Hasher();
  for (const e of p.push(doc)) h.mixEvent(e);
  for (const e of p.end()) h.mixEvent(e);
  return h.digest();
});

globalThis.gc?.();
const rss1 = process.memoryUsage().rss; // 输入数据 + 参考哈希已就位，解析器尚未创建

// 交错喂入：每个目标一个惰性块迭代器，事件即出即哈希，不驻留
const parsers = docs.map(() => new PrometheusParser());
const hashes = docs.map(() => new Hasher());
const iters = docs.map((doc, i) => randomChunks(doc, i ^ 0xabcd, 8192));
const alive = new Set(docs.keys());
let remaining = N;
let cursor = 0;
while (remaining > 0) {
  if (!alive.has(cursor)) {
    cursor = (cursor + 1) % N;
    continue;
  }
  const next = iters[cursor].next();
  if (next.done) {
    for (const e of parsers[cursor].end()) hashes[cursor].mixEvent(e);
    alive.delete(cursor);
    remaining--;
  } else {
    for (const e of parsers[cursor].push(next.value)) hashes[cursor].mixEvent(e);
  }
  cursor = (cursor + 1) % N;
}

globalThis.gc?.();
const rss2 = process.memoryUsage().rss;

let mismatches = 0;
for (let i = 0; i < N; i++) {
  if (hashes[i].digest() !== expected[i]) {
    if (mismatches < 5) console.log(`target ${i} MISMATCH`);
    mismatches++;
  }
}
console.log(mismatches === 0 ? `all ${N} targets match whole-parse reference` : `${mismatches} targets MISMATCH`);
console.log(`RSS delta from 5000 live parsers: ${((rss2 - rss1) / 1e6).toFixed(1)}MB (limit 300MB)`);
console.log(`req6: ${mismatches === 0 && rss2 - rss1 <= 300e6 ? 'PASS' : 'FAIL'}`);
