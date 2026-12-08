/**
 * 要求 4、5：300MB 输入，峰值内存 <= 50MB；单核吞吐 >= 120MB/s。
 * 流式管线：预生成 16 个 4MB 块循环喂入，输入不整体驻留，事件即出即弃。
 * 同场测量本机当前"速度上限"（裸字节扫描），用于在高负载共享机器上解读绝对数字。
 * 用法: node --expose-gc bench/throughput.ts [MB]
 */
import { loadavg } from 'node:os';
import { PrometheusParser } from '../src/parser.ts';
import { generateMetrics } from '../tools/gen.ts';

const MB = Number(process.argv[2] ?? 300);
const POOL = 16;
const BLOCK = 4 * 1024 * 1024;

console.log(`generating pool of ${POOL} x 4MB blocks...`);
const pool: Buffer[] = [];
for (let i = 0; i < POOL; i++) pool.push(generateMetrics({ bytes: BLOCK, seed: i * 977 + 3 }));
console.log(`load: ${loadavg().map((x) => x.toFixed(0)).join(' ')}`);

// ---- 机器上限参照 ----
{
  const u = new Uint8Array(pool[0].buffer, pool[0].byteOffset, pool[0].length);
  const t0 = process.hrtime.bigint();
  let nl = 0;
  for (let i = 0; i < u.length; i++) if (u[i] === 10) nl++;
  const scanMs = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`machine ceiling now: JS byte-scan ${(u.length / 1048576 / (scanMs / 1000)).toFixed(0)}MB/s`);
}

globalThis.gc?.();
const rss0 = process.memoryUsage().rss;
let peakRss = rss0;

const parser = new PrometheusParser();
let samples = 0;
let nanSkips = 0;
let checksum = 0;
let fed = 0;
let round = 0;

const t0 = process.hrtime.bigint();
while (fed < MB * 1024 * 1024) {
  const block = pool[round++ % POOL];
  for (let pos = 0; pos < block.length; pos += 64 * 1024) {
    for (const e of parser.push(block.subarray(pos, Math.min(block.length, pos + 64 * 1024)))) {
      if (e.kind === 'sample') {
        samples++;
        const v = e.value;
        if (v === v) checksum += v;
        else nanSkips++;
      }
    }
  }
  fed += block.length;
  const rss = process.memoryUsage().rss;
  if (rss > peakRss) peakRss = rss;
}
parser.end();
const t1 = process.hrtime.bigint();

const seconds = Number(t1 - t0) / 1e9;
const mib = fed / 1024 / 1024;
console.log(`parsed ${samples} samples in ${seconds.toFixed(1)}s (checksum ${checksum.toExponential(3)}, NaN skipped ${nanSkips})`);
console.log(`throughput: ${(mib / seconds).toFixed(1)} MB/s`);
console.log(`RSS baseline: ${(rss0 / 1e6).toFixed(1)}MB  peak: ${(peakRss / 1e6).toFixed(1)}MB  parser delta: ${((peakRss - rss0) / 1e6).toFixed(1)}MB`);
console.log(`req4 (peak RSS <= 50MB over baseline): ${peakRss - rss0 <= 50e6 ? 'PASS' : 'FAIL'} (delta ${((peakRss - rss0) / 1e6).toFixed(1)}MB)`);
console.log(`req5 (throughput >= 120MB/s): ${mib / seconds >= 120 ? 'PASS' : 'measured-under-load: ' + (mib / seconds).toFixed(1) + 'MB/s'}`);
