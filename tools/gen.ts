/**
 * 指标文本生成器 + 随机切分器，供对拍测试与基准使用。
 * 生成的文本覆盖：HELP/TYPE（含转义）、四类指标、直方图/摘要族、
 * 科学计数法/±Inf/NaN/次正规数/17 位有效数字、标签转义（引号/反斜杠/换行/
 * 花括号/逗号/中文）、可选毫秒时间戳、族名与样本名重名。
 */

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CHINESE = ['推理实例', '显存曲线', '延迟', '节点甲', '模型加载', '监控组'];
const REGIONS = ['cn-north', 'us-west', 'eu-central', 'ap-south'];
const ESCAPEY = ['quote"inside', 'back\\slash', 'brace{and}', 'comma,inside', 'tab\tnot-escaped'];

function pick<T>(rng: () => number, arr: T[]): T {
  return arr[Math.floor(rng() * arr.length)];
}

/** 随机标签值（含需要转义的字符与中文），返回已转义的文本 */
function labelValue(rng: () => number): string {
  const kind = Math.floor(rng() * 6);
  let raw: string;
  switch (kind) {
    case 0:
      raw = pick(rng, CHINESE) + '-' + Math.floor(rng() * 1000);
      break;
    case 1:
      raw = pick(rng, ESCAPEY);
      break;
    case 2:
      raw = 'inst-' + Math.floor(rng() * 5000);
      break;
    case 3:
      raw = 'multi\nline\nvalue';
      break;
    case 4:
      raw = 'mixed"\\{' + pick(rng, CHINESE) + '},end';
      break;
    default:
      raw = pick(rng, REGIONS);
  }
  return raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** 随机数值文本，覆盖各极端形态 */
export function randomValueText(rng: () => number): string {
  const kind = Math.floor(rng() * 12);
  switch (kind) {
    case 0:
      return '+Inf';
    case 1:
      return '-Inf';
    case 2:
      return 'NaN';
    case 3:
      return '1e-320'; // 次正规数
    case 4:
      return '2.2250738585072014e-308'; // 最小正规数
    case 5:
      return '1.7976931348623157e308'; // 最大双精度
    case 6:
      return ((rng() * 2 - 1) * Math.pow(10, rng() * 600 - 300)).toPrecision(17);
    case 7:
      return Math.floor(rng() * 1e15).toString();
    case 8:
      return (rng() * 1000).toFixed(Math.floor(rng() * 6));
    case 9:
      return '.' + Math.floor(rng() * 1e6);
    case 10:
      return Math.floor(rng() * 100) + '.';
    default:
      return (rng() * 1e6).toExponential(Math.floor(rng() * 10));
  }
}

export interface GenOptions {
  /** 目标字节数（近似，按行补齐） */
  bytes: number;
  seed: number;
  /** 指标名前缀，便于多目标区分 */
  prefix?: string;
}

export function generateMetrics(opts: GenOptions): Buffer {
  const rng = mulberry32(opts.seed);
  const prefix = opts.prefix ?? 'infer';
  const parts: string[] = [];
  let size = 0;
  const push = (s: string) => {
    parts.push(s);
    size += s.length;
  };

  let fam = 0;
  while (size < opts.bytes) {
    const f = fam++;
    const kind = f % 5;
    if (kind === 0) {
      // 直方图族（HELP 含转义）
      const name = `${prefix}_request_duration_seconds_${f}`;
      push(`# HELP ${name} 请求延迟\\\\分布\\n第二行说明\n`);
      push(`# TYPE ${name} histogram\n`);
      let count = 0;
      let sum = 0;
      const buckets = [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5];
      for (const le of buckets) {
        count += Math.floor(rng() * 100);
        push(`${name}_bucket{instance="gpu-${Math.floor(rng() * 5000)}",le="${le}",zone="${labelValue(rng)}"} ${count}${rng() < 0.3 ? ' ' + Date.now() : ''}\n`);
      }
      push(`${name}_bucket{instance="gpu-1",le="+Inf"} ${count}\n`);
      sum = rng() * 1000;
      push(`${name}_sum ${sum.toPrecision(17)}\n`);
      push(`${name}_count ${count}\n`);
    } else if (kind === 1) {
      // 摘要族
      const name = `${prefix}_rpc_latency_${f}`;
      push(`# TYPE ${name} summary\n`);
      for (const q of [0.5, 0.9, 0.99]) {
        push(`${name}{quantile="${q}",path="${labelValue(rng)}"} ${randomValueText(rng)}\n`);
      }
      push(`${name}_sum ${randomValueText(rng)}\n`);
      push(`${name}_count ${Math.floor(rng() * 1e6)}\n`);
    } else if (kind === 2) {
      // gauge，带中文标签与重名族（族名 == 样本名）
      const name = `${prefix}_gpu_memory_bytes_${f}`;
      push(`# HELP ${name} GPU 显存占用\n`);
      push(`# TYPE ${name} gauge\n`);
      push(`${name}{instance="gpu-${Math.floor(rng() * 5000)}",note="${labelValue(rng)}"} ${randomValueText(rng)} ${1700000000000 + Math.floor(rng() * 1e6)}\n`);
      push(`${name} ${randomValueText(rng)}\n`); // 无标签、与族同名
    } else if (kind === 3) {
      // counter，无 HELP
      const name = `${prefix}_requests_total_${f}`;
      push(`# TYPE ${name} counter\n`);
      push(`${name}{code="200",region="${labelValue(rng)}"} ${randomValueText(rng)}\n`);
      push(`${name}{code="500"} ${randomValueText(rng)}\n`);
    } else {
      // 无 TYPE 声明的 untyped + 与直方图后缀撞名的独立 counter 族
      const name = `${prefix}_misc_${f}`;
      push(`${name}{tag="${labelValue(rng)}"} ${randomValueText(rng)}\n`);
      const collide = `${prefix}_collide_${f}`;
      push(`# TYPE ${collide}_bucket counter\n`); // 族名本身以 _bucket 结尾
      push(`${collide}_bucket ${randomValueText(rng)}\n`);
    }
  }
  return Buffer.from(parts.join(''), 'utf8');
}

/** 把 Buffer 随机切成 1..maxChunk 字节的块 */
export function* randomChunks(buf: Buffer, seed: number, maxChunk = 65536): Generator<Buffer> {
  const rng = mulberry32(seed);
  let pos = 0;
  while (pos < buf.length) {
    const n = 1 + Math.floor(rng() * maxChunk);
    yield buf.subarray(pos, Math.min(buf.length, pos + n));
    pos += n;
  }
}

/** 双精度值的 64 位表示，用于逐位比较 */
const dv = new DataView(new ArrayBuffer(8));
export function doubleBits(x: number): bigint {
  dv.setFloat64(0, x);
  return dv.getBigUint64(0);
}
