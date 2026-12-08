/**
 * Prometheus 文本暴露格式的流式增量解析器。
 *
 * 架构：
 * - 输入是字节（Buffer）。跨块的残余字节保存在 leftover 中，凑齐后整块
 *   一次性 UTF-8 解码成字符串，随后在大字符串上按索引直接解析（不逐行切串）。
 *   0x0A 不会出现在任何 UTF-8 多字节序列内部，因此在字节流上找"最后一个换行"
 *   总是切在字符边界上，跨块的多字节字符（如中文）不会被切错。
 * - 行首字节偏移通过对完整块做一次 JS 字节扫描（找 0x0A 位置）获得，
 *   与字符串上的换行位置一一对应，无需逐行调用 Buffer.byteLength。
 * - 每个完整行在收齐它的那次 push() 调用内就被解析并作为事件返回（要求 2）。
 * - 解析器不累积样本，样本随收随交；只保留一份"指标族名 -> 类型"的注册表
 *   （由 #TYPE 行维护），用于把 histogram/summary 的 _bucket/_sum/_count
 *   后缀行归到同一个指标族。内存占用与输入总量无关（要求 4、9）。
 * - 单行出错只产生一个 error 事件（带行号和行首字节偏移），后续行照常解析。
 * - end() 时若还有未以换行结尾的残余字节，报告 unfinished 错误，不当作样本。
 */
import { isUtf8 } from 'node:buffer';

export type MetricType = 'counter' | 'gauge' | 'histogram' | 'summary' | 'untyped';

export interface BaseEvent {
  /** 行号，从 1 开始 */
  line: number;
  /** 该行首字节在整份流中的偏移（字节，不是字符） */
  offset: number;
}

export interface HelpEvent extends BaseEvent {
  kind: 'help';
  name: string;
  /** 已反转义的说明文本（\\ -> \，\n -> 换行） */
  text: string;
}

export interface TypeEvent extends BaseEvent {
  kind: 'type';
  name: string;
  metricType: MetricType;
}

export interface SampleEvent extends BaseEvent {
  kind: 'sample';
  /** 样本行上的完整指标名（含 _bucket 等后缀） */
  name: string;
  /** 所属指标族名。直方图/摘要的后缀行归到去掉后缀的族名 */
  family: string;
  /** 指标族类型（来自 #TYPE 声明；未声明为 untyped） */
  metricType: MetricType;
  /** 标签。null 表示该行没有花括号标签组。键按出现顺序插入 */
  labels: Record<string, string> | null;
  value: number;
  /** 毫秒时间戳；行上没有则为 null */
  timestamp: number | null;
}

export interface ErrorEvent extends BaseEvent {
  kind: 'error';
  message: string;
  /** true 表示连接断开时末行没有换行结尾，被丢弃 */
  unfinished: boolean;
}

export type ParseEvent = HelpEvent | TypeEvent | SampleEvent | ErrorEvent;

const NL = 0x0a;
const CR = 0x0d;

// 字符分类（charCode），替代热路径上的正则
function isNameStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 /* _ */ || c === 58 /* : */;
}
function isNameChar(c: number): boolean {
  return isNameStart(c) || (c >= 48 && c <= 57);
}
function isLabelStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}
function isLabelChar(c: number): boolean {
  return isLabelStart(c) || (c >= 48 && c <= 57);
}
function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

// 十进制浮点（含科学计数法）。Number() 对该文法的串做正确舍入的 IEEE754 双精度解析。
const NUM_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const KNOWN_TYPES: ReadonlySet<string> = new Set(['counter', 'gauge', 'histogram', 'summary', 'untyped']);

// 直方图/摘要的后缀 -> 允许归属的族类型
const SUFFIXES: ReadonlyArray<[suffix: string, familyType: 'histogram' | 'summary']> = [
  ['_bucket', 'histogram'],
  ['_sum', 'histogram'],
  ['_count', 'histogram'],
];

/** 尾部残余 <= 该值时复制到新 Buffer，避免小尾巴钉住整个网络块 */
const TAIL_COPY_THRESHOLD = 4096;

export class PrometheusParser {
  private leftoverParts: Buffer[] = [];
  private leftoverLen = 0;
  private lineNo = 1;
  private byteOffset = 0; // 下一行首在整份流中的字节偏移
  // 族注册表用 null 原型对象而非 Map：属性键会被 V8 内部化为扁平字符串，
  // Map 键会保留 SlicedString 切片从而钉住整个解码块（5000 目标时内存关键）
  private families: Record<string, MetricType | undefined> = Object.create(null);
  private nlScratch = new Uint32Array(128); // 换行字节位置暂存，按需倍增，避免每次 push 分配
  private ended = false;

  /**
   * 送入一块数据，同步返回本次收齐的所有行对应的事件。
   * 块可以任意切分（包括切在多字节 UTF-8 字符中间），事件序列与整段解析一致。
   */
  push(chunk: Buffer | Uint8Array | string): ParseEvent[] {
    if (this.ended) throw new Error('push() after end()');
    const buf: Buffer =
      typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    // 有残余且新块里没有换行：整块并入残余，零拷贝等待
    if (this.leftoverLen > 0 && buf.indexOf(NL) < 0) {
      this.leftoverParts.push(buf);
      this.leftoverLen += buf.length;
      return [];
    }
    const data = this.leftoverLen > 0 ? Buffer.concat(this.leftoverParts.concat(buf), this.leftoverLen + buf.length) : buf;
    this.leftoverParts.length = 0;
    this.leftoverLen = 0;

    const lastNl = data.lastIndexOf(NL);
    if (lastNl < 0) {
      this.leftoverParts.push(data);
      this.leftoverLen = data.length;
      return [];
    }
    const tail = data.subarray(lastNl + 1);
    if (tail.length > 0) {
      this.leftoverParts.push(tail.length <= TAIL_COPY_THRESHOLD ? Buffer.from(tail) : tail);
      this.leftoverLen = tail.length;
    }

    const complete = data.subarray(0, lastNl + 1);
    const events: ParseEvent[] = [];
    if (isUtf8(complete)) {
      this.parseComplete(complete, events);
    } else {
      // 罕见路径：流里有非法 UTF-8，逐行定位报错，保证字节偏移精确
      this.parseBufferLines(complete, events);
    }
    return events;
  }

  /** 结束输入。若还有未以换行结尾的残余字节，报告 unfinished 错误（不当作样本）。 */
  end(): ParseEvent[] {
    this.ended = true;
    if (this.leftoverLen === 0) return [];
    this.leftoverParts.length = 0;
    this.leftoverLen = 0;
    return [{
      kind: 'error',
      line: this.lineNo,
      offset: this.byteOffset,
      message: 'unfinished line at end of stream (no trailing newline)',
      unfinished: true,
    }];
  }

  /** 解析一段保证以 \n 结尾、且是合法 UTF-8 的字节 */
  private parseComplete(complete: Buffer, events: ParseEvent[]): void {
    const s = complete.toString('utf8');
    // 换行的字节位置（JS 扫描一遍，避免逐行 Buffer.byteLength 调用）。
    // 暂存数组按行数倍增，与输入块大小无关。
    const len = complete.length;
    const u = new Uint8Array(complete.buffer, complete.byteOffset, len);
    let nl = this.nlScratch;
    let nlCount = 0;
    for (let k = 0; k < len; k++) {
      if (u[k] === 10) {
        if (nlCount === nl.length) {
          const grown = new Uint32Array(nl.length * 2);
          grown.set(nl);
          nl = this.nlScratch = grown;
        }
        nl[nlCount++] = k;
      }
    }
    if (nl.length > 65536 && nl.length > nlCount * 4) this.nlScratch = new Uint32Array(128); // 收缩闲置的大暂存

    const base = this.byteOffset;
    let pos = 0;
    let li = 0;
    let lineNo = this.lineNo;
    for (;;) {
      const i = s.indexOf('\n', pos);
      if (i < 0) break;
      const lineOffset = li === 0 ? base : base + nl[li - 1] + 1;
      li++;
      let end = i;
      if (end > pos && s.charCodeAt(end - 1) === CR) end--;
      if (end > pos) this.parseLine(s, pos, end, lineNo, lineOffset, events);
      lineNo++;
      pos = i + 1;
    }
    this.lineNo = lineNo;
    this.byteOffset = base + len;
  }

  /** 罕见路径：含非法 UTF-8 的字节段，逐行校验、逐行解码 */
  private parseBufferLines(buf: Buffer, events: ParseEvent[]): void {
    let pos = 0;
    for (;;) {
      const i = buf.indexOf(NL, pos);
      if (i < 0) break;
      let line = buf.subarray(pos, i);
      const lineNo = this.lineNo;
      const offset = this.byteOffset;
      this.byteOffset += line.length + 1;
      this.lineNo = lineNo + 1;
      if (line.length > 0 && line[line.length - 1] === CR) line = line.subarray(0, line.length - 1);
      if (line.length > 0) {
        if (isUtf8(line)) {
          const s = line.toString('utf8');
          this.parseLine(s, 0, s.length, lineNo, offset, events);
        } else {
          events.push({ kind: 'error', line: lineNo, offset, message: 'invalid UTF-8', unfinished: false });
        }
      }
      pos = i + 1;
    }
  }

  private parseLine(s: string, start: number, end: number, line: number, offset: number, events: ParseEvent[]): void {
    if (s.charCodeAt(start) === 0x23 /* # */) {
      this.parseHashLine(s, start, end, line, offset, events);
    } else {
      const bad = this.scanSample(s, start, end, line, offset, events);
      if (bad !== null) {
        events.push({ kind: 'error', line, offset, message: bad, unfinished: false });
      }
    }
  }

  private parseHashLine(s: string, start: number, n: number, line: number, offset: number, events: ParseEvent[]): void {
    let i = start + 1;
    while (i < n && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i++;
    let j = i;
    while (j < n && s.charCodeAt(j) !== 32 && s.charCodeAt(j) !== 9) j++;
    const kwLen = j - i;
    // 只识别 HELP / TYPE，其它 # 行视为注释
    const isHelp = kwLen === 4 && s.charCodeAt(i) === 72 && s.charCodeAt(i + 1) === 69 && s.charCodeAt(i + 2) === 76 && s.charCodeAt(i + 3) === 80;
    const isType = !isHelp && kwLen === 4 && s.charCodeAt(i) === 84 && s.charCodeAt(i + 1) === 89 && s.charCodeAt(i + 2) === 80 && s.charCodeAt(i + 3) === 69;
    if (!isHelp && !isType) return;

    const kw = isHelp ? 'HELP' : 'TYPE';
    let bad: string | null = null;
    let name = '';
    if (j >= n) {
      bad = `#${kw} line missing metric name`;
    } else {
      i = j + 1; // 恰好一个空白分隔
      j = i;
      while (j < n && s.charCodeAt(j) !== 32 && s.charCodeAt(j) !== 9) j++;
      if (j === i || !isNameStart(s.charCodeAt(i))) {
        bad = `#${kw} line has invalid metric name`;
      } else {
        let k = i + 1;
        for (; k < j; k++) {
          if (!isNameChar(s.charCodeAt(k))) break;
        }
        if (k < j) bad = `#${kw} line has invalid metric name`;
        else name = s.slice(i, j);
      }
    }
    if (bad === null && isType && j >= n) bad = '#TYPE line missing type';
    if (bad !== null) {
      events.push({ kind: 'error', line, offset, message: bad, unfinished: false });
      return;
    }

    if (isHelp) {
      // 说明文字可缺省（视为空串）；存在时取第一个空白之后的全部内容
      const text = j < n ? unescapeHelp(s.slice(j + 1, n)) : '';
      events.push({ kind: 'help', name, text, line, offset });
    } else {
      const t = s.slice(j + 1, n);
      if (!KNOWN_TYPES.has(t)) {
        events.push({ kind: 'error', line, offset, message: `#TYPE line has unknown type ${JSON.stringify(t)}`, unfinished: false });
        return;
      }
      const metricType = t as MetricType;
      this.families[name] = metricType;
      events.push({ kind: 'type', name, metricType, line, offset });
    }
  }

  /** 扫描样本行 s[start, end)。成功时推进 sample 事件并返回 null；失败返回错误消息。 */
  private scanSample(s: string, start: number, n: number, line: number, offset: number, events: ParseEvent[]): string | null {
    let i = start;
    if (!isNameStart(s.charCodeAt(i))) return 'invalid metric name';
    i++;
    while (i < n && isNameChar(s.charCodeAt(i))) i++;
    const name = s.slice(start, i);

    let labels: Record<string, string> | null = null;
    if (i < n && s.charCodeAt(i) === 123 /* { */) {
      // 用 null 原型对象，避免 __proto__ 之类的标签名改写原型
      labels = Object.create(null) as Record<string, string>;
      i++;
      if (s.charCodeAt(i) === 125 /* } */) {
        i++; // 允许空标签组 {}
      } else {
        for (;;) {
          if (!isLabelStart(s.charCodeAt(i))) return 'invalid label name';
          let j = i + 1;
          while (j < n && isLabelChar(s.charCodeAt(j))) j++;
          const lname = s.slice(i, j);
          if (s.charCodeAt(j) !== 61 /* = */) return 'expected = after label name';
          i = j + 1;
          if (s.charCodeAt(i) !== 34 /* " */) return 'expected " to start label value';
          i++;
          let value = '';
          let segStart = i;
          for (;;) {
            if (i >= n) return 'unterminated label value';
            const c = s.charCodeAt(i);
            if (c === 34) {
              value += s.slice(segStart, i);
              i++;
              break;
            }
            if (c === 92 /* \ */) {
              value += s.slice(segStart, i);
              const e = s.charCodeAt(i + 1);
              if (e === 110) value += '\n';
              else if (e === 34) value += '"';
              else if (e === 92) value += '\\';
              else return 'invalid escape sequence in label value';
              i += 2;
              segStart = i;
            } else {
              i++;
            }
          }
          labels[lname] = value; // 重名标签：后者覆盖前者（可预测）
          const sep = s.charCodeAt(i);
          if (sep === 44 /* , */) {
            i++;
            continue;
          }
          if (sep === 125 /* } */) {
            i++;
            break;
          }
          return 'expected , or } after label value';
        }
      }
    }

    let c = s.charCodeAt(i);
    if (i >= n || (c !== 32 && c !== 9)) return 'expected whitespace before sample value';
    while (i < n && ((c = s.charCodeAt(i)) === 32 || c === 9)) i++;
    let j = i;
    while (j < n && ((c = s.charCodeAt(j)) !== 32 && c !== 9)) j++;
    const valueStr = s.slice(i, j);
    const value = parseValue(valueStr);
    if (value === undefined) return `invalid sample value ${JSON.stringify(valueStr)}`;
    i = j;

    let timestamp: number | null = null;
    if (i < n) {
      while (i < n && ((c = s.charCodeAt(i)) === 32 || c === 9)) i++;
      j = i;
      if (j < n && (s.charCodeAt(j) === 43 || s.charCodeAt(j) === 45)) j++; // 可选符号
      const digitsStart = j;
      while (j < n && isDigit(s.charCodeAt(j))) j++;
      if (j === digitsStart) return 'invalid timestamp';
      timestamp = Number(s.slice(i, j));
      i = j;
      while (i < n && ((c = s.charCodeAt(i)) === 32 || c === 9)) i++;
      if (i < n) return 'trailing data after timestamp';
    }

    // 指标族归并：精确名优先；否则直方图/摘要的后缀行归到去掉后缀的族
    let family = name;
    let metricType: MetricType = 'untyped';
    const exact = this.families[name];
    if (exact !== undefined) {
      metricType = exact;
    } else {
      for (const [suffix, familyType] of SUFFIXES) {
        if (name.length > suffix.length && name.endsWith(suffix)) {
          const base = name.slice(0, -suffix.length);
          if (this.families[base] === familyType) {
            family = base;
            metricType = familyType;
          }
          break;
        }
      }
    }

    events.push({ kind: 'sample', name, family, metricType, labels, value, timestamp, line, offset });
    return null;
  }
}

/** HELP 说明文字的反转义：\n -> 换行，\\ -> \；其它反斜杠序列按字面保留 */
function unescapeHelp(t: string): string {
  const first = t.indexOf('\\');
  if (first < 0) return t;
  let out = t.slice(0, first);
  for (let i = first; i < t.length; i++) {
    if (t[i] === '\\' && i + 1 < t.length) {
      const e = t[i + 1];
      if (e === 'n') {
        out += '\n';
        i++;
        continue;
      }
      if (e === '\\') {
        out += '\\';
        i++;
        continue;
      }
    }
    out += t[i];
  }
  return out;
}

/**
 * 解析样本值。Number() 对合法十进制文法做正确舍入的双精度解析，
 * 与标准库 strtod 逐位一致（含 1e-320 这样的次正规数和 17 位有效数字）。
 */
function parseValue(t: string): number | undefined {
  switch (t) {
    case 'NaN':
      return NaN;
    case 'Inf':
    case '+Inf':
      return Infinity;
    case '-Inf':
      return -Infinity;
  }
  if (!NUM_RE.test(t)) return undefined;
  return Number(t);
}
