/**
 * The Handlebars engine of webhook and alert message templates. It renders only inside the template worker
 * (notification-template.worker.ts); the main thread asks it through notification-template-renderer.ts.
 */

import Handlebars from 'handlebars';
import { SEVERITY_COLOR, SEVERITY_EMOJI, type Severity } from './notification-catalog.js';

/** A rendered template longer than this is refused. */
export const MAX_RENDERED_TEMPLATE_BYTES = 1024 * 1024;

export type SeverityTemplateValue = string & { emoji: string; color: number };
/** Renders as "3m 37s"; JSON keeps the number of seconds, and .seconds reads it in a template. */
export type DurationTemplateValue = string & { seconds: number };

/** "45s", "3m 37s", "1h 9m": how long an alert lasted, as resolve texts and {{fired.duration}} show it. */
export function formatDurationSeconds(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function buildSeverityTemplateValue(severity: Severity): SeverityTemplateValue {
  const value = Object.assign(new String(severity), {
    emoji: SEVERITY_EMOJI[severity],
    color: SEVERITY_COLOR[severity],
    toJSON() {
      return { value: String(this), emoji: this.emoji, color: this.color };
    },
  });
  return value as unknown as SeverityTemplateValue;
}

export function durationTemplateSeconds(seconds: unknown): number | null {
  const raw = seconds && typeof seconds === 'object' && 'seconds' in seconds ? seconds.seconds : seconds;
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

export function buildDurationTemplateValue(seconds: unknown): DurationTemplateValue | null {
  const raw = durationTemplateSeconds(seconds);
  if (raw === null) return null;
  const value = Object.assign(new String(formatDurationSeconds(raw)), {
    seconds: raw,
    toJSON() {
      return raw;
    },
  });
  return value as unknown as DurationTemplateValue;
}

type TemplateContextShape = {
  alert?: { severity?: unknown } & Record<string, unknown>;
  fired?: { duration?: unknown } & Record<string, unknown>;
} & Record<string, unknown>;

/**
 * The context as plain data a worker message carries: the severity as its name and the duration as seconds (the
 * template values are String objects with extra fields, which structured clone drops).
 */
export function toTemplateWireContext(context: object): object {
  const source = context as TemplateContextShape;
  const plain: TemplateContextShape = { ...source };
  if (source.alert && typeof source.alert === 'object') {
    const severity = source.alert.severity;
    plain.alert = { ...source.alert, severity: severity == null ? severity : String(severity) };
  }
  if (source.fired && typeof source.fired === 'object') {
    plain.fired = { ...source.fired, duration: durationTemplateSeconds(source.fired.duration) };
  }
  return JSON.parse(JSON.stringify(plain)) as object;
}

/** The template values toTemplateWireContext flattened, back in place. */
export function fromTemplateWireContext(wire: object): object {
  const context = { ...(wire as TemplateContextShape) };
  const severity = context.alert?.severity;
  if (context.alert && typeof severity === 'string' && Object.hasOwn(SEVERITY_EMOJI, severity)) {
    context.alert = { ...context.alert, severity: buildSeverityTemplateValue(severity as Severity) };
  }
  if (context.fired && typeof context.fired === 'object') {
    context.fired = { ...context.fired, duration: buildDurationTemplateValue(context.fired.duration) };
  }
  return context;
}

// ── Handlebars Helpers ────────────────────────────────────────────────

const hbs = Handlebars.create();

hbs.registerHelper('eq', (a, b) => a === b);
hbs.registerHelper('ne', (a, b) => a !== b);
hbs.registerHelper('gt', (a, b) => a > b);
hbs.registerHelper('lt', (a, b) => a < b);
hbs.registerHelper('gte', (a, b) => a >= b);
hbs.registerHelper('lte', (a, b) => a <= b);
hbs.registerHelper('and', (a, b) => a && b);
hbs.registerHelper('or', (a, b) => a || b);
hbs.registerHelper('not', (a) => !a);
hbs.registerHelper('json', (obj) => JSON.stringify(obj));
hbs.registerHelper('uppercase', (str) =>
  typeof str === 'string' || str instanceof String ? String(str).toUpperCase() : str
);
hbs.registerHelper('lowercase', (str) =>
  typeof str === 'string' || str instanceof String ? String(str).toLowerCase() : str
);
hbs.registerHelper('truncate', (str, len) => {
  if (typeof str !== 'string' && !(str instanceof String)) return str;
  const value = String(str);
  const n = typeof len === 'number' ? len : 50;
  return value.length > n ? `${value.slice(0, n)}...` : value;
});
hbs.registerHelper('default', (value, defaultValue) => value ?? defaultValue);
hbs.registerHelper('coalesce', (...args) => {
  const values = args.slice(0, -1);
  return values.find((value) => value !== null && value !== undefined && String(value) !== '') ?? null;
});
hbs.registerHelper('join', (arr, sep) => (Array.isArray(arr) ? arr.join(typeof sep === 'string' ? sep : ', ') : arr));
hbs.registerHelper('round', (value, decimals) => {
  const n = typeof value === 'number' ? value : Number.parseFloat(value);
  if (Number.isNaN(n)) return value;
  const d = typeof decimals === 'number' ? decimals : 0;
  return Number(n.toFixed(d));
});
hbs.registerHelper('math', (a, op, b) => {
  const x = Number(a),
    y = Number(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return a;
  switch (op) {
    case '+':
      return x + y;
    case '-':
      return x - y;
    case '*':
      return x * y;
    case '/':
      return y !== 0 ? x / y : 0;
    case '%':
      return y !== 0 ? x % y : 0;
    default:
      return x;
  }
});
hbs.registerHelper('percent', (value, total) => {
  const v = Number(value),
    t = Number(total);
  if (Number.isNaN(v) || Number.isNaN(t) || t === 0) return 0;
  return Number(((v / t) * 100).toFixed(1));
});
hbs.registerHelper('formatDuration', (seconds) => {
  // {{fired.duration}} is already formatted; its seconds stay readable as fired.duration.seconds.
  const raw = seconds && typeof seconds === 'object' && 'seconds' in seconds ? seconds.seconds : seconds;
  const s = Number(raw);
  if (Number.isNaN(s) || s < 0) return String(seconds);
  return formatDurationSeconds(s);
});
hbs.registerHelper('timeago', (timestamp) => {
  const d = typeof timestamp === 'string' ? new Date(timestamp) : timestamp instanceof Date ? timestamp : null;
  if (!d || Number.isNaN(d.getTime())) return String(timestamp);
  const seconds = Math.floor((Date.now() - d.getTime()) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} minutes ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hours ago`;
  return `${Math.floor(seconds / 86400)} days ago`;
});
hbs.registerHelper('dateformat', (timestamp, format) => {
  const d = typeof timestamp === 'string' ? new Date(timestamp) : timestamp instanceof Date ? timestamp : null;
  if (!d || Number.isNaN(d.getTime())) return String(timestamp);
  const fmt = typeof format === 'string' ? format : 'YYYY-MM-DD HH:mm';
  const pad = (n: number) => String(n).padStart(2, '0');
  return fmt
    .replace('YYYY', String(d.getFullYear()))
    .replace('MM', pad(d.getMonth() + 1))
    .replace('DD', pad(d.getDate()))
    .replace('HH', pad(d.getHours()))
    .replace('mm', pad(d.getMinutes()))
    .replace('ss', pad(d.getSeconds()));
});
hbs.registerHelper('pluralize', (count, singular, plural) => {
  const n = Number(count);
  const p = typeof plural === 'string' ? plural : `${singular}s`;
  return n === 1 ? singular : p;
});

// JSON-escape helper — use in JSON templates: {{jsonescape resource.name}}
hbs.registerHelper('jsonescape', (str) => {
  if (typeof str !== 'string' && !(str instanceof String)) return str;
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
});

// ── Rendering ─────────────────────────────────────────────────────────

/**
 * How a render ended. `unsupported`: the template uses partials or decorators (`{{> name}}`, `{{#> name}}`,
 * `{{#*inline}}`), which notification templates do not offer. `error`: it does not parse or throws while rendering.
 * `limit`: it ran past the time, memory or output budget.
 */
export type TemplateRenderOutcome =
  | { ok: true; rendered: string }
  | { ok: false; reason: 'unsupported' | 'error' | 'limit'; message: string };

type AstNode = { type?: string } & Record<string, unknown>;

const UNSUPPORTED_NODES = new Set(['PartialStatement', 'PartialBlockStatement', 'DecoratorBlock', 'Decorator']);

/** The first partial or decorator anywhere in the template's syntax tree. */
function findUnsupportedNode(node: unknown): string | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findUnsupportedNode(child);
      if (found) return found;
    }
    return null;
  }
  const typed = node as AstNode;
  if (typed.type && UNSUPPORTED_NODES.has(typed.type)) return typed.type;
  for (const key of ['body', 'program', 'inverse'] as const) {
    const found = findUnsupportedNode(typed[key]);
    if (found) return found;
  }
  return null;
}

/** Parse, check and render a template. Runs in the template worker, which enforces the time and memory budget. */
export function renderTemplateNow(template: string, wireContext: object): TemplateRenderOutcome {
  let program: ReturnType<typeof hbs.parse>;
  try {
    program = hbs.parse(template);
  } catch (err) {
    return { ok: false, reason: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  if (findUnsupportedNode(program)) {
    return {
      ok: false,
      reason: 'unsupported',
      message: 'Notification templates cannot use partials ({{> name}}) or inline partials ({{#*inline}})',
    };
  }
  let rendered: string;
  try {
    rendered = hbs.compile(program, { noEscape: true })(fromTemplateWireContext(wireContext));
  } catch (err) {
    return { ok: false, reason: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  if (Buffer.byteLength(rendered, 'utf8') > MAX_RENDERED_TEMPLATE_BYTES) {
    return { ok: false, reason: 'limit', message: 'The rendered template is larger than 1 MiB' };
  }
  return { ok: true, rendered };
}
