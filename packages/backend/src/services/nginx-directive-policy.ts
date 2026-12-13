import { parseUpstreamTarget, upstreamHostRefusal } from '@/lib/upstream-target-policy.js';
import { type ConfigToken, statementKey } from './nginx-config-parser.js';
import {
  ACCESS_DIRECTIVES,
  ALLOWED_DIRECTIVES,
  CACHE_ZONE_DIRECTIVES,
  DATA_BLOCKS,
  type DirectiveContext,
  PASS_DIRECTIVES,
} from './nginx-directive-allowlist.js';

/**
 * Where a config goes: the advanced config of a route (inside its server block), the advanced config of an
 * Additional Route (inside its location), a raw config or a template (inside the http block), or nginx.conf.
 */
export type DirectivePolicyMode = 'advanced' | 'location' | 'raw' | 'template' | 'global';

/** What a config written for one route may name of its own. */
export interface NginxRouteContext {
  id?: string;
  /** server_name may name these hostnames only. */
  domainNames?: readonly string[];
  /** Exact certificate paths of the route (rendered configs). */
  certificatePaths?: readonly string[];
  /** Certificate ids whose files under the node's certificate directory belong to the route (raw configs). */
  certificateIds?: readonly string[];
  /** Ids of the route's Secure Links: their sockets and upstream blocks. */
  secureLinkIds?: readonly string[];
  /**
   * Upstream endpoints ("host:port") the route itself uses: its Secure Link listeners and the targets stored with the
   * route, which were checked when the route was saved.
   */
  ownUpstreams?: readonly string[];
}

export interface DirectivePolicyOptions {
  mode: DirectivePolicyMode;
  /** An advanced snippet inserted into a non-root location Opfield renders. */
  insideLocation?: boolean;
  /** Statements (see statementKey) Opfield or the route already authorized. */
  allowedStatements?: ReadonlySet<string>;
  route?: NginxRouteContext;
}

/** Stands for a Handlebars value in template text: what it renders to is checked on the rendered config. */
export const TEMPLATE_VALUE = '\u0001';

const NGINX_LOG_DIRECTORY = '/var/log/nginx/';

/** Sockets of the node's nginx daemon that Opfield's own configs proxy to. */
const OPFIELD_SERVICE_SOCKETS =
  /^\/run\/(?:nginx-daemon\/(?:access|maintenance-access)\.sock|(?:opfield|gateway)-ingress-health\/health\.sock)$/;

const PID_FILES = new Set(['/run/nginx.pid', '/run/nginx/nginx.pid', '/var/run/nginx.pid', '/var/run/nginx/nginx.pid']);

/** nginx.conf may include what Opfield's own nginx.conf and the nginx packages include. */
const GLOBAL_INCLUDES =
  /^(?:mime\.types|\/etc\/nginx\/mime\.types|\/etc\/nginx\/conf\.d\/\*\.conf|\/etc\/nginx\/(?:opfield|gateway)\/(?:conf\.d\/\*\.conf|sites\.include\.conf))$/;

const LEGACY_LABELS: ReadonlyArray<[RegExp, string]> = [
  [/^lua_|_by_lua/, 'lua_'],
  [/^perl/, 'perl_'],
];

const LISTEN_ADDRESS = /^(?:(?:\*|0\.0\.0\.0|\[::\]):)?(80|443)$/;
const LISTEN_FLAGS = new Set(['ssl', 'http2']);

const UPSTREAM_SERVER_FLAGS = /^(?:weight|max_fails|fail_timeout|max_conns|slow_start)=[0-9a-z]+$|^(?:backup|down)$/;

const CACHE_PATH_PARAMETER =
  /^(?:levels=[12](?::[12]){0,2}|keys_zone=[A-Za-z0-9_-]+:[0-9]+[kKmM]?|max_size=[0-9]+[kKmMgG]?|inactive=[0-9]+[smhd]?|use_temp_path=off|min_free=[0-9]+[kKmMgG]?)$/;

const TRY_FILES_ARGUMENT = /^(?:(?:\$uri|\$document_uri)?[A-Za-z0-9_./-]*|=[0-9]{3}|@[A-Za-z0-9_-]+)$/;

/** Variables Opfield's own configs read a file path or a decision from; a config of a route may not assign them. */
const RESERVED_VARIABLE = /^\$?(?:opfield|gateway)_/i;
const ASSIGNING_DIRECTIVES = new Set(['set', 'map', 'geo', 'split_clients', 'auth_request_set']);
const ADVANCED_FORBIDDEN = new Set([
  'access_log',
  'error_log',
  'listen',
  'server_name',
  'ssl_certificate',
  'ssl_certificate_key',
  'ssl_trusted_certificate',
]);

function hasTemplateValue(word: string): boolean {
  return word.includes(TEMPLATE_VALUE);
}

function forbidden(name: string, line: number): string {
  const label = LEGACY_LABELS.find(([pattern]) => pattern.test(name))?.[1] ?? name;
  return `Forbidden directive "${label}" found on line ${line}`;
}

function logTargetAllowed(name: string, target: string | undefined): boolean {
  if (target === undefined || target.startsWith('syslog:')) return true;
  if (name === 'access_log' && target === 'off') return true;
  if (name === 'error_log' && (target === 'stderr' || target.startsWith('memory:'))) return true;
  return target.startsWith(NGINX_LOG_DIRECTORY) && !target.includes('$') && !target.split('/').includes('..');
}

function normalizeHostname(name: string): string {
  return name.toLowerCase().replace(/\.$/, '');
}

function linkSocketId(path: string): string | null {
  return /^\/run\/(?:opfield-|gateway-)secure-links\/([0-9a-f-]{36})\.sock$/i.exec(path)?.[1]?.toLowerCase() ?? null;
}

function routeUpstreamName(name: string, route: NginxRouteContext | undefined): boolean {
  const match = /^(?:opfield|gateway)_(?:additional_)?secure_link_([0-9a-f_]{36})$/i.exec(name);
  if (!match || !route) return false;
  const id = match[1]!.replace(/_/g, '-').toLowerCase();
  return [route.id, ...(route.secureLinkIds ?? [])].some((own) => own?.toLowerCase() === id);
}

interface Scope {
  context: DirectiveContext | 'unchecked';
}

class PolicyWalk {
  readonly errors: string[] = [];
  private readonly stack: Scope[];
  private readonly upstreamNames = new Set<string>();
  private readonly cacheZones = new Set<string>();
  private readonly route: NginxRouteContext | undefined;

  constructor(
    tokens: readonly ConfigToken[],
    private readonly options: DirectivePolicyOptions
  ) {
    this.route = options.route;
    const initial: DirectiveContext =
      options.mode === 'global'
        ? 'main'
        : options.mode === 'raw' || options.mode === 'template'
          ? 'http'
          : options.mode === 'location' || options.insideLocation
            ? 'location'
            : 'server';
    this.stack = [{ context: initial }];
    // Upstream blocks and cache zones the config declares itself may be named by the config.
    for (const token of tokens) {
      if (token.type === 'blockClose') continue;
      if (token.type === 'blockOpen' && token.words[0] === 'upstream' && token.words[1]) {
        this.upstreamNames.add(token.words[1].toLowerCase());
      }
      if (token.words[0] === 'proxy_cache_path') {
        for (const word of token.words) {
          const zone = /^keys_zone=([^:]+):/.exec(word)?.[1];
          if (zone) this.cacheZones.add(zone);
        }
      }
    }
    for (const token of tokens) this.visit(token);
  }

  private get scope(): Scope {
    return this.stack[this.stack.length - 1] ?? { context: 'unchecked' };
  }

  private visit(token: ConfigToken): void {
    if (token.type === 'blockClose') {
      if (this.stack.length > 1) this.stack.pop();
      return;
    }
    const scope = this.scope;
    const name = token.words[0]?.toLowerCase() ?? '';
    const open = token.type === 'blockOpen';
    if (!name || scope.context === 'unchecked' || hasTemplateValue(name)) {
      // A directive name Handlebars renders is checked on the rendered config.
      if (open) this.stack.push({ context: scope.context === 'unchecked' ? 'unchecked' : this.innerContext(scope) });
      return;
    }
    if (scope.context === 'data') {
      if (name === 'include' && !this.trusted(token.words)) this.errors.push(forbidden(name, token.line));
      if (open) this.stack.push({ context: 'data' });
      return;
    }
    const errors = this.statementErrors(scope, name, token.words, token.line);
    this.errors.push(...errors);
    if (open) this.stack.push(this.childScope(scope, name, token.words, token.line));
  }

  private innerContext(scope: Scope): DirectiveContext {
    const context = scope.context as DirectiveContext;
    return context === 'server' || context === 'if' || context === 'limit_except' ? 'location' : context;
  }

  private trusted(words: readonly string[]): boolean {
    return this.options.allowedStatements?.has(statementKey(words)) === true;
  }

  private childScope(scope: Scope, name: string, words: readonly string[], line: number): Scope {
    if (DATA_BLOCKS.has(name)) return { context: 'data' };
    switch (name) {
      case 'events':
        return { context: 'events' };
      case 'http':
        return { context: 'globalHttp' };
      case 'server':
        return { context: scope.context === 'upstream' ? 'upstream' : 'server' };
      case 'upstream':
        return { context: 'upstream' };
      case 'if':
        return { context: 'if' };
      case 'limit_except':
        return { context: 'limit_except' };
      case 'location': {
        const root = /^(?:=\s*|\^~\s*)?\/$/.test(words.slice(1).join(' ').trim().replace(/\s+/g, ' '));
        if (
          this.options.mode === 'advanced' &&
          !this.options.insideLocation &&
          scope.context === 'server' &&
          this.stack.length === 1 &&
          root
        ) {
          this.errors.push(`Forbidden root location block found on line ${line}`);
        }
        return { context: 'location' };
      }
      default:
        return { context: 'unchecked' };
    }
  }

  private statementErrors(scope: Scope, name: string, words: readonly string[], line: number): string[] {
    const context = scope.context as Exclude<DirectiveContext, 'data'>;
    if (this.trusted(words)) return [];
    const restrictedAccess = this.options.mode === 'advanced' || this.options.mode === 'location';
    if (!ALLOWED_DIRECTIVES[context]?.has(name) || (restrictedAccess && ACCESS_DIRECTIVES.has(name))) {
      return [forbidden(name, line)];
    }
    // The route's server block already has its logs, ports, names and certificate.
    if (restrictedAccess && ADVANCED_FORBIDDEN.has(name)) return [forbidden(name, line)];
    if (
      this.options.mode === 'advanced' &&
      !this.options.insideLocation &&
      this.stack.length === 1 &&
      (PASS_DIRECTIVES.has(name) || name === 'proxy_pass')
    ) {
      return [`Forbidden top-level directive "${name}" found on line ${line}`];
    }
    return this.argumentErrors(context, name, words, line);
  }

  private argumentErrors(context: DirectiveContext, name: string, words: readonly string[], line: number): string[] {
    const args = words.slice(1);
    const at = ` found on line ${line}`;
    if (PASS_DIRECTIVES.has(name)) return this.targetErrors(name, args[0], false, at);
    if (context === 'upstream' && name === 'server') {
      const flags = args.slice(1).filter((arg) => !hasTemplateValue(arg) && !UPSTREAM_SERVER_FLAGS.test(arg));
      return [
        ...this.targetErrors(name, args[0], true, at),
        ...(flags.length > 0 ? [`Upstream server parameter "${flags[0]}" is not allowed${at}`] : []),
      ];
    }
    if (CACHE_ZONE_DIRECTIVES.has(name)) {
      const zone = args[0];
      if (zone === undefined || hasTemplateValue(zone) || zone === 'off' || this.cacheZones.has(zone)) return [];
      if (this.route?.id && zone === `cache_${this.route.id}`) return [];
      return [`Directive "${name}" may only use the route's own cache zone${at}`];
    }
    if (ASSIGNING_DIRECTIVES.has(name)) {
      // set and auth_request_set name the variable first; map, geo and split_clients last.
      const target = name === 'set' || name === 'auth_request_set' ? args[0] : args[args.length - 1];
      return target !== undefined && RESERVED_VARIABLE.test(target)
        ? [`Directive "${name}" may not set a variable reserved for Opfield${at}`]
        : [];
    }
    switch (name) {
      case 'access_log':
      case 'error_log':
        return logTargetAllowed(name, args[0])
          ? []
          : [`Directive "${name}" may only write to ${NGINX_LOG_DIRECTORY}${at}`];
      case 'listen':
        return this.listenErrors(args, at);
      case 'server_name':
        return this.serverNameErrors(args, at);
      case 'ssl_certificate':
      case 'ssl_certificate_key':
      case 'ssl_trusted_certificate':
        return args.every((path) => hasTemplateValue(path) || this.ownCertificatePath(path))
          ? []
          : [`Directive "${name}" may only name the route's own certificate${at}`];
      case 'proxy_cache_path':
        return this.cachePathErrors(args, at);
      case 'try_files':
        return args.every((arg) => hasTemplateValue(arg) || (TRY_FILES_ARGUMENT.test(arg) && !arg.includes('..')))
          ? []
          : [`Directive "try_files" may only name request paths, codes and named locations${at}`];
      case 'include':
        return args.length === 1 && GLOBAL_INCLUDES.test(args[0]!) ? [] : [forbidden(name, line)];
      case 'pid':
        return args.length === 1 && PID_FILES.has(args[0]!)
          ? []
          : [`Directive "pid" may only name nginx's pid file${at}`];
      default:
        return [];
    }
  }

  private targetErrors(name: string, value: string | undefined, upstreamServer: boolean, at: string): string[] {
    if (value === undefined || hasTemplateValue(value)) return [];
    const target = parseUpstreamTarget(value);
    if (target.unix) {
      const id = linkSocketId(target.host);
      const own = id !== null && [this.route?.id, ...(this.route?.secureLinkIds ?? [])].includes(id);
      return own || OPFIELD_SERVICE_SOCKETS.test(target.host)
        ? []
        : [`Directive "${name}" may not use a Unix socket upstream${at}`];
    }
    if (target.variableHost) return [`Directive "${name}" may not take its upstream host from a variable${at}`];
    const host = target.host.toLowerCase();
    if (!upstreamServer && !target.hasPort) {
      // Without a port nginx first looks the name up among every upstream block of the node.
      if (this.upstreamNames.has(host) || routeUpstreamName(host, this.route)) return [];
      return [`Directive "${name}" must name an upstream block of this config or a host with a port${at}`];
    }
    const authority = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?]/, 1)[0] ?? '';
    if (this.route?.ownUpstreams?.includes(authority)) return [];
    const refusal = upstreamHostRefusal(target.host);
    return refusal ? [`${refusal}${at}`] : [];
  }

  private listenErrors(args: readonly string[], at: string): string[] {
    const [address, ...flags] = args;
    if (address !== undefined && hasTemplateValue(address)) return [];
    if (address === undefined || !LISTEN_ADDRESS.test(address)) {
      return [`Directive "listen" may only use ports 80 and 443${at}`];
    }
    const extra = flags.find((flag) => !hasTemplateValue(flag) && !LISTEN_FLAGS.has(flag));
    return extra ? [`Directive "listen" parameter "${extra}" is not allowed${at}`] : [];
  }

  private serverNameErrors(args: readonly string[], at: string): string[] {
    const own = new Set((this.route?.domainNames ?? []).map(normalizeHostname));
    const foreign = args.find((arg) => {
      if (hasTemplateValue(arg)) return false;
      if (this.options.mode === 'global') return arg !== '_' && arg !== '' && arg !== 'localhost';
      return !own.has(normalizeHostname(arg));
    });
    return foreign === undefined ? [] : [`Directive "server_name" may only name the route's domains (${foreign})${at}`];
  }

  private ownCertificatePath(path: string): boolean {
    if (this.route?.certificatePaths?.includes(path)) return true;
    if (path.includes('..') || !path.startsWith('/etc/nginx/')) return false;
    const id = /\/certs\/([^/]+)\/(?:current\/)?(?:fullchain|privkey|chain)\.pem$/.exec(path)?.[1];
    return id !== undefined && (this.route?.certificateIds ?? []).includes(id);
  }

  private cachePathErrors(args: readonly string[], at: string): string[] {
    const [path, ...parameters] = args;
    const id = this.route?.id;
    const ownPath = id !== undefined && path === `/tmp/nginx-cache-${id}`;
    const parametersAllowed = parameters.every(
      (parameter) =>
        CACHE_PATH_PARAMETER.test(parameter) &&
        (!parameter.startsWith('keys_zone=') || parameter.startsWith(`keys_zone=cache_${id}:`))
    );
    return ownPath && parametersAllowed
      ? []
      : [`Directive "proxy_cache_path" may only declare the route's own cache${at}`];
  }
}

/** Every statement of the parsed config that the mode does not allow, with its line. */
export function directivePolicyErrors(tokens: readonly ConfigToken[], options: DirectivePolicyOptions): string[] {
  return new PolicyWalk(tokens, options).errors;
}
