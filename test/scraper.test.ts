import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { PrometheusParser, type ParseEvent } from '../src/parser.ts';
import { scrapeUrl } from '../src/scraper.ts';
import { generateMetrics } from '../tools/gen.ts';
import { assertEventsEqual } from '../tools/compare.ts';

test('scrapeUrl: end-to-end over HTTP matches whole-parse', async () => {
  const doc = generateMetrics({ bytes: 512 * 1024, seed: 77 });
  // 用随机小块发送，模拟网络分片
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
    let pos = 0;
    const send = () => {
      while (pos < doc.length) {
        const n = 1 + Math.floor(Math.random() * 4096);
        res.write(doc.subarray(pos, Math.min(doc.length, pos + n)));
        pos += n;
        if (Math.random() < 0.3) {
          setImmediate(send);
          return;
        }
      }
      res.end();
    };
    send();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;

  const viaHttp: ParseEvent[] = [];
  const { bytes } = await scrapeUrl(`http://127.0.0.1:${port}/metrics`, (ev) => viaHttp.push(...ev));
  server.close();

  assert.equal(bytes, doc.length);
  const whole: ParseEvent[] = [];
  const p = new PrometheusParser();
  whole.push(...p.push(doc), ...p.end());
  assertEventsEqual(viaHttp, whole, 'http');
});
