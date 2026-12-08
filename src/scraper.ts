/**
 * 最小抓取器：用 node:http 把响应流直接接进增量解析器，
 * 样本边收边从回调交出。仅作集成示例，核心在 parser.ts。
 */
import { get } from 'node:http';
import { PrometheusParser, type ParseEvent } from './parser.ts';

export function scrapeUrl(
  url: string,
  onEvents: (events: ParseEvent[]) => void,
): Promise<{ bytes: number }> {
  return new Promise((resolve, reject) => {
    const parser = new PrometheusParser();
    let bytes = 0;
    get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} from ${url}`));
        return;
      }
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        const events = parser.push(chunk);
        if (events.length > 0) onEvents(events);
      });
      res.on('end', () => {
        const events = parser.end();
        if (events.length > 0) onEvents(events);
        resolve({ bytes });
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}
