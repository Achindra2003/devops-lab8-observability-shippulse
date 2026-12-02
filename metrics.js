/**
 * Minimal Prometheus client (zero dependencies): counters, gauges and histograms with labels,
 * rendered in the Prometheus text exposition format 0.0.4.
 * Written by hand on purpose: the lab shows exactly what a scrape returns and why.
 * MCA Trimester 5 - DevOps Lab 8 — Achindra Sharma (2547105)
 */

const escapeLabel = (v) => String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const fmtLabels = (names, values, extra = '') => {
  const parts = names.map((n, i) => `${n}="${escapeLabel(values[i])}"`);
  if (extra) parts.push(extra);
  return parts.length ? `{${parts.join(',')}}` : '';
};
const fmtNum = (n) => (n === Infinity ? '+Inf' : n === -Infinity ? '-Inf' : Number.isNaN(n) ? 'NaN' : String(n));

class Metric {
  constructor(type, name, help, labelNames = []) {
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(name)) throw new Error(`invalid metric name ${name}`);
    Object.assign(this, { type, name, help, labelNames, series: new Map() });
  }
  key(labels = {}) {
    for (const k of Object.keys(labels)) {
      if (!this.labelNames.includes(k)) throw new Error(`${this.name}: unknown label ${k}`);
    }
    const values = this.labelNames.map((n) => labels[n] ?? '');
    return { id: JSON.stringify(values), values };
  }
  header() { return `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} ${this.type}\n`; }
}

export class Counter extends Metric {
  /** `collect` (optional) copies a total that is counted elsewhere (e.g. the OS's CPU time) right before each scrape. */
  constructor(name, help, labelNames, collect) { super('counter', name, help, labelNames); this.collect = collect; }
  setTotal(labels, value) {
    const { id, values } = this.key(labels);
    this.series.set(id, { values, value });
  }
  inc(labels = {}, by = 1) {
    if (by < 0) throw new Error(`${this.name}: counters only go up`);
    const { id, values } = this.key(labels);
    const s = this.series.get(id) || { values, value: 0 };
    s.value += by;
    this.series.set(id, s);
  }
  get(labels = {}) { return this.series.get(this.key(labels).id)?.value ?? 0; }
  render() {
    this.collect?.(this);
    let out = this.header();
    for (const s of this.series.values()) out += `${this.name}${fmtLabels(this.labelNames, s.values)} ${fmtNum(s.value)}\n`;
    return out;
  }
}

export class Gauge extends Metric {
  /** `collect` (optional) refreshes the value right before each scrape. */
  constructor(name, help, labelNames, collect) { super('gauge', name, help, labelNames); this.collect = collect; }
  set(labels, value) {
    if (typeof labels === 'number') [labels, value] = [{}, labels];
    const { id, values } = this.key(labels);
    this.series.set(id, { values, value });
  }
  inc(labels = {}, by = 1) { this.set(labels, this.get(labels) + by); }
  dec(labels = {}, by = 1) { this.set(labels, this.get(labels) - by); }
  get(labels = {}) { return this.series.get(this.key(labels).id)?.value ?? 0; }
  render() {
    this.collect?.(this);
    let out = this.header();
    for (const s of this.series.values()) out += `${this.name}${fmtLabels(this.labelNames, s.values)} ${fmtNum(s.value)}\n`;
    return out;
  }
}

export class Histogram extends Metric {
  constructor(name, help, labelNames, buckets) {
    super('histogram', name, help, labelNames);
    if (labelNames.includes('le')) throw new Error('"le" is reserved for histogram buckets');
    this.buckets = [...buckets].sort((a, b) => a - b);
  }
  observe(labels, value) {
    const { id, values } = this.key(labels);
    const s = this.series.get(id) || { values, counts: this.buckets.map(() => 0), sum: 0, count: 0 };
    // Buckets are cumulative: an observation counts in every bucket whose upper bound it fits under.
    this.buckets.forEach((b, i) => { if (value <= b) s.counts[i]++; });
    s.sum += value;
    s.count++;
    this.series.set(id, s);
  }
  render() {
    let out = this.header();
    for (const s of this.series.values()) {
      this.buckets.forEach((b, i) => {
        out += `${this.name}_bucket${fmtLabels(this.labelNames, s.values, `le="${fmtNum(b)}"`)} ${s.counts[i]}\n`;
      });
      out += `${this.name}_bucket${fmtLabels(this.labelNames, s.values, 'le="+Inf"')} ${s.count}\n`;
      out += `${this.name}_sum${fmtLabels(this.labelNames, s.values)} ${fmtNum(s.sum)}\n`;
      out += `${this.name}_count${fmtLabels(this.labelNames, s.values)} ${s.count}\n`;
    }
    return out;
  }
}

export class Registry {
  constructor() { this.metrics = new Map(); }
  register(metric) {
    if (this.metrics.has(metric.name)) throw new Error(`duplicate metric ${metric.name}`);
    this.metrics.set(metric.name, metric);
    return metric;
  }
  counter(name, help, labelNames = [], collect) { return this.register(new Counter(name, help, labelNames, collect)); }
  gauge(name, help, labelNames = [], collect) { return this.register(new Gauge(name, help, labelNames, collect)); }
  histogram(name, help, labelNames, buckets) { return this.register(new Histogram(name, help, labelNames, buckets)); }
  render() { return [...this.metrics.values()].map((m) => m.render()).join(''); }
}

export const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
