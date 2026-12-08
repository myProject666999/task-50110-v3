/**
 * 要求 9：连续抓取累计 20GB，RSS 增长 <= 30MB。
 * 循环生成 4MB 的指标块喂给同一个解析器，事件即抛，累计 20GB。
 */
import { PrometheusParser } from '../src/parser.ts';
import { generateMetrics } from '../tools/gen.ts';

const TOTAL_GB = 20;
const BLOCK = 4 * 1024 * 1024;
const POOL = 16; // 预生成块池，避免生成开销干扰；内容互不相同

console.log('generating block pool...');
const pool: Buffer[] = [];
for (let i = 0; i < POOL; i++) pool.push(generateMetrics({ bytes: BLOCK, seed: i * 977 + 3 }));

const parser = new PrometheusParser();
let fed = 0;
let samples = 0;
let checksum = 0;
let round = 0;

globalThis.gc?.();
const rss0 = process.memoryUsage().rss;
let peakRss = rss0;
const t0 = process.hrtime.bigint();

while (fed < TOTAL_GB * 1024 * 1024 * 1024) {
  const block = pool[round % POOL];
  round++;
  for (let pos = 0; pos < block.length; pos += 64 * 1024) {
    for (const e of parser.push(block.subarray(pos, Math.min(block.length, pos + 64 * 1024)))) {
      if (e.kind === 'sample') {
        samples++;
        checksum += e.value || 0;
      }
    }
  }
  fed += block.length;
  const rss = process.memoryUsage().rss;
  if (rss > peakRss) peakRss = rss;
  if (round % 50 === 0) {
    const gb = fed / 1e9;
    const secs = Number(process.hrtime.bigint() - t0) / 1e9;
    console.log(`${gb.toFixed(1)}GB  rss=${(rss / 1e6).toFixed(1)}MB  avg=${(gb / secs * 1000).toFixed(0)}MB/s`);
  }
}
parser.end();

globalThis.gc?.();
const rss1 = process.memoryUsage().rss;
const secs = Number(process.hrtime.bigint() - t0) / 1e9;
console.log(`done: ${(fed / 1e9).toFixed(1)}GB, ${samples} samples, checksum ${checksum.toExponential(3)}`);
console.log(`avg throughput: ${(fed / 1e9 / secs * 1000).toFixed(0)}MB/s`);
console.log(`RSS start=${(rss0 / 1e6).toFixed(1)}MB end=${(rss1 / 1e6).toFixed(1)}MB growth=${((rss1 - rss0) / 1e6).toFixed(1)}MB peak=${(peakRss / 1e6).toFixed(1)}MB`);
console.log(`req9 (RSS growth <= 30MB): ${rss1 - rss0 <= 30e6 ? 'PASS' : 'FAIL'}`);
