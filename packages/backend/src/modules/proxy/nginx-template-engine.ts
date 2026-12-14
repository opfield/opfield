/**
 * The Handlebars engine of nginx route templates: the helpers templates use and the render itself. It renders only
 * inside the nginx template worker (nginx-template-renderer.ts), which stops a render that runs past its time or
 * memory budget, so a template or an advanced config that loops or grows without end costs that thread and never the
 * event loop. The service imports the values and pure functions below for what it builds around a render.
 */
import Handlebars from 'handlebars';
import { LEGACY_RESERVED_PATH_PREFIX } from '@/lib/legacy-compat.js';
import { escapeNginxReturnText, OPFIELD_NOT_FOUND_HTML } from '@/lib/opfield-error-pages.js';
import { injectAccessListIntoAdvancedLocations } from '@/services/nginx-advanced-location.js';
import type { ProxyAdditionalRouteConfig, ProxyHostConfig } from '@/services/nginx-config-generator.service.js';
import { additionalRouteAdvancedConfigErrors } from './additional-route.validation.js';
import { accessListDirectives } from './nginx-access-list.js';

/** A refusal a helper raises while rendering; the renderer turns it into the API error of the same status and code. */
export class NginxTemplateRenderFailure extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'NginxTemplateRenderFailure';
  }
}

/** The Pages runtime configuration script the rendered pages load (window.runtime.config). */
export const PAGES_CONFIG_SCRIPT_PATH = '/_opfield/pages/config.js';
/**
 * The pre-Opfield path of the script, answered the same way: it is documented, and pages may load it themselves.
 * legacy-name: Pages runtime configuration path customer pages may load directly — remove once no page loads it
 */
export const LEGACY_PAGES_CONFIG_SCRIPT_PATH = `${LEGACY_RESERVED_PATH_PREFIX}/pages/config.js`;
export const DEFAULT_RATE_LIMIT_BURST = 3000;
export const DEFAULT_CONNECTIONS_PER_IP = 1000;

// ---------------------------------------------------------------------------
// Register Handlebars helpers
// ---------------------------------------------------------------------------

// Characters that end a directive, open or close a block or string, start a comment or a variable, or (`\`, tabs
// and other control characters) escape or split the token structure nginx reads. Plain spaces stay: values such as
// header values are rendered inside quotes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes.
export const DANGEROUS_CHARS = /[\x00-\x1f\x7f;'"{}`$#\\]/g;

Handlebars.registerHelper('sanitize', (value: unknown) => {
  if (typeof value !== 'string') return value;
  return new Handlebars.SafeString(value.replace(DANGEROUS_CHARS, ''));
});

// Rewrite regexes and replacements need `$` for anchors and captures ($1) and
// `\` for escapes, so only the characters that could end or break out of the
// directive are removed: whitespace (the arguments are unquoted) and a trailing
// unpaired backslash, which would escape the separator after the argument.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes.
const DANGEROUS_REWRITE_CHARS = /[\x00-\x1f\x7f\s;'"{}`#]/g;

export function sanitizeRewriteArgument(value: string): string {
  const cleaned = value.replace(DANGEROUS_REWRITE_CHARS, '');
  const trailingBackslashes = cleaned.length - cleaned.replace(/\\+$/, '').length;
  return trailingBackslashes % 2 === 1 ? cleaned.slice(0, -1) : cleaned;
}

Handlebars.registerHelper('sanitizeRewrite', (value: unknown) => {
  if (typeof value !== 'string') return value;
  return new Handlebars.SafeString(sanitizeRewriteArgument(value));
});

// Custom templates cloned before regex rewrites worked render them with the
// generic sanitize helper, which strips `$`. Upgrade that exact directive.
const LEGACY_REWRITE_ARGUMENTS = /rewrite \{\{sanitize this\.source\}\} \{\{sanitize this\.destination\}\}/g;

export function upgradeLegacyRewriteArguments(content: string): string {
  return content.replace(
    LEGACY_REWRITE_ARGUMENTS,
    'rewrite {{sanitizeRewrite this.source}} {{sanitizeRewrite this.destination}}'
  );
}

Handlebars.registerHelper('eq', (a: unknown, b: unknown) => a === b);

Handlebars.registerHelper('indent', (value: unknown, spaces: unknown) => {
  if (typeof value !== 'string' || !value) return '';
  const pad = ' '.repeat(typeof spaces === 'number' ? spaces : 4);
  return new Handlebars.SafeString(
    value
      .split('\n')
      .map((line, i) => (i === 0 ? line : pad + line))
      .join('\n')
  );
});

Handlebars.registerHelper('applyAccessListToAdvancedLocations', (advancedConfig: unknown, accessList: unknown) => {
  if (typeof advancedConfig !== 'string') return '';
  return injectAccessListIntoAdvancedLocations(
    advancedConfig,
    accessListDirectives(accessList as ProxyHostConfig['accessList'])
  );
});

// The directives of a location the route's access list protects, followed by a blank line.
Handlebars.registerHelper('accessListDirectives', (accessList: unknown) => {
  const directives = accessListDirectives(accessList as ProxyHostConfig['accessList']);
  if (directives.length === 0) return '';
  return new Handlebars.SafeString(`${directives.map((directive) => `        ${directive}`).join('\n')}\n`);
});

export function routeNginxValue(value: string): string {
  return value.replace(DANGEROUS_CHARS, '');
}

function routeRegexPath(path: string): string {
  return path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function safePagesFallbackUrl(value: string | null | undefined): string | null {
  if (!value || /[\s;'"{}\\`$#]/.test(value)) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function renderAdditionalRouteLocation(
  route: ProxyAdditionalRouteConfig,
  hostId: string,
  accessList: ProxyHostConfig['accessList'],
  rateLimitEnabled: boolean,
  rateLimitBurst: number,
  connectionsPerIp: number
): string {
  const path = routeNginxValue(route.path);
  const upstreamName = `opfield_additional_secure_link_${route.id.replace(/-/g, '_')}`;
  const upstream = route.secureLinkUpstream
    ? `${route.forwardScheme}://${upstreamName}`
    : `${route.forwardScheme}://${routeNginxValue(route.forwardHost ?? '')}:${route.forwardPort ?? 0}`;
  const access = accessListDirectives(accessList).map((directive) => `        ${directive}`);
  const limits = rateLimitEnabled
    ? [
        '        limit_req_status 429;',
        `        limit_req zone=ratelimit_${hostId} burst=${rateLimitBurst} nodelay;`,
        '        limit_conn_status 429;',
        `        limit_conn connlimit_${hostId} ${connectionsPerIp};`,
      ]
    : [];
  const common = [...access, ...(access.length > 0 ? [''] : []), ...limits, ...(limits.length > 0 ? [''] : [])];
  // The deny-list was applied on save unless the editor held proxy:unrestricted on the Route; the stored lines must
  // still be complete directives, or they would run into the directives rendered after them.
  const advancedErrors = route.advancedConfig ? additionalRouteAdvancedConfigErrors(route.advancedConfig, true) : [];
  if (advancedErrors.length > 0) {
    throw new NginxTemplateRenderFailure(
      400,
      'INVALID_ADDITIONAL_ROUTE_CONFIG',
      `Additional Route ${path} advanced config is invalid: ${advancedErrors.join(', ')}`
    );
  }
  const advanced = route.advancedConfig ? route.advancedConfig.split(/\r?\n/).map((line) => `        ${line}`) : [];
  if (route.targetKind === 'pages') {
    const scopedConfigPath = `${path}${PAGES_CONFIG_SCRIPT_PATH}`;
    // legacy-name: pages written before 2.12.1 may load the pre-Opfield script path themselves
    const legacyScopedConfigPath = `${path}${LEGACY_PAGES_CONFIG_SCRIPT_PATH}`;
    const escaped = routeRegexPath(path);
    const notFoundLocation = `opfield_pages_not_found_${route.id.replace(/-/g, '_')}`;
    const notFoundPageLocation = `opfield_pages_404_${route.id.replace(/-/g, '_')}`;
    const spaLocation = `opfield_pages_spa_${route.id.replace(/-/g, '_')}`;
    const fallbackUrl = safePagesFallbackUrl(route.pagesFallbackUrl);
    const errorPage = route.pagesSpaFallback
      ? `        error_page 404 = @${spaLocation};`
      : fallbackUrl
        ? `        error_page 404 =302 ${fallbackUrl};`
        : // No "=": the project's own 404.html is served with the original 404 status.
          `        error_page 404 @${notFoundPageLocation};`;
    const pageBody = [
      ...common,
      '        limit_except GET HEAD { deny all; }',
      '        add_header X-Content-Type-Options nosniff always;',
      '        add_header Referrer-Policy same-origin always;',
      `        rewrite ^${escaped}(?:/(.*))?$ /$1 break;`,
      `        include ${routeNginxValue(route.pagesRouteIncludePath ?? '')};`,
      ...advanced,
      errorPage,
      // The SPA location answers a missing file path with 404 itself; that second error page only runs when the first
      // error_page of the request allows it.
      ...(route.pagesSpaFallback ? ['        recursive_error_pages on;'] : []),
      // Resolve directory indexes explicitly so nginx does not internally redirect
      // a stripped Pages subpath (/) into the host's generic location /.
      '        try_files $uri/index.html $uri =404;',
      '        sub_filter_once on;',
      `        sub_filter '</head>' '<script src="${scopedConfigPath}"></script></head>';`,
    ];
    const configLocation = [scopedConfigPath, legacyScopedConfigPath].flatMap((scriptPath, index) => [
      ...(index > 0 ? [''] : []),
      `    location = ${scriptPath} {`,
      ...common,
      '        limit_except GET HEAD { deny all; }',
      `        alias ${routeNginxValue(route.pagesRuntimeConfigPath ?? '')};`,
      '        default_type application/javascript;',
      '        add_header Cache-Control "no-store" always;',
      '    }',
    ]);
    const fallbackLocations = [
      ...(route.pagesSpaFallback
        ? [
            `    location @${spaLocation} {`,
            ...common,
            '        limit_except GET HEAD { deny all; }',
            `        include ${routeNginxValue(route.pagesRouteIncludePath ?? '')};`,
            // SPA fallback covers app paths only: a missing path with a file extension answers 404 (the deployment's
            // 404.html when it has one), as on a preview.
            `        error_page 404 @${fallbackUrl ? notFoundLocation : notFoundPageLocation};`,
            '        if ($uri ~ "\\.[^/]+$") { return 404; }',
            `        try_files /index.html @${notFoundLocation};`,
            '        sub_filter_once on;',
            `        sub_filter '</head>' '<script src="${scopedConfigPath}"></script></head>';`,
            '    }',
            '',
          ]
        : []),
      ...(!fallbackUrl
        ? [
            // The deployment's top-level 404.html answers a missing path; without one the generic page does.
            `    location @${notFoundPageLocation} {`,
            ...common,
            `        include ${routeNginxValue(route.pagesRouteIncludePath ?? '')};`,
            `        try_files /404.html @${notFoundLocation};`,
            '        sub_filter_once on;',
            `        sub_filter '</head>' '<script src="${scopedConfigPath}"></script></head>';`,
            '    }',
            '',
            `    location @${notFoundLocation} {`,
            '        default_type text/html;',
            `        return 404 ${escapeNginxReturnText(OPFIELD_NOT_FOUND_HTML)};`,
            '    }',
            '',
          ]
        : []),
    ];
    return [
      `    location = ${path} {`,
      ...common,
      `        return 308 ${path}/;`,
      '    }',
      '',
      ...configLocation,
      '',
      // Keep this a normal prefix so the following dot-file regex can win;
      // `^~` would suppress regex locations and allow hidden files through.
      `    location ${path}/ {`,
      ...pageBody,
      '    }',
      '',
      ...fallbackLocations,
      `    location ~ ^${escaped}/\\. { deny all; }`,
    ].join('\n');
  }

  const body = [
    ...common,
    route.requestBuffering ? '        proxy_request_buffering on;' : '        proxy_request_buffering off;',
    route.responseBuffering ? '        proxy_buffering on;' : '        proxy_buffering off;',
    `        proxy_connect_timeout ${route.connectTimeoutSeconds}s;`,
    `        proxy_read_timeout ${route.readTimeoutSeconds}s;`,
    `        proxy_send_timeout ${route.sendTimeoutSeconds}s;`,
    ...advanced,
    ...(route.websocketSupport
      ? [
          '        proxy_http_version 1.1;',
          '        proxy_set_header Upgrade $http_upgrade;',
          '        proxy_set_header Connection "upgrade";',
        ]
      : ['        proxy_http_version 1.1;', '        proxy_set_header Connection "";']),
    '        proxy_set_header Host $host;',
    '        proxy_set_header X-Real-IP $remote_addr;',
    '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '        proxy_set_header X-Forwarded-Proto $scheme;',
    '        proxy_set_header X-Forwarded-Host $host;',
    '        proxy_set_header X-Forwarded-Port $server_port;',
    `        proxy_pass ${upstream}${route.stripPrefix ? '/' : ''};`,
  ];
  const exact = [`    location = ${path} {`, ...body, '    }'];
  const prefix = [`    location ^~ ${path}/ {`, ...body, '    }'];
  return [...exact, '', ...prefix].join('\n');
}

Handlebars.registerHelper(
  'renderAdditionalRoutes',
  (
    routes: unknown,
    hostId: unknown,
    accessList: unknown,
    rateLimitEnabled: unknown,
    rateLimitBurst: unknown,
    connectionsPerIp: unknown
  ) => {
    if (!Array.isArray(routes) || routes.length === 0) return '';
    const rendered = routes
      .filter((route): route is ProxyAdditionalRouteConfig => Boolean(route && typeof route === 'object'))
      .sort((left, right) => right.path.length - left.path.length || left.path.localeCompare(right.path))
      .map((route) =>
        renderAdditionalRouteLocation(
          route,
          typeof hostId === 'string' ? hostId : '00000000-0000-0000-0000-000000000000',
          accessList as ProxyHostConfig['accessList'],
          rateLimitEnabled === true,
          typeof rateLimitBurst === 'number' ? rateLimitBurst : DEFAULT_RATE_LIMIT_BURST,
          typeof connectionsPerIp === 'number' ? connectionsPerIp : DEFAULT_CONNECTIONS_PER_IP
        )
      );
    return new Handlebars.SafeString(rendered.join('\n\n'));
  }
);

/** What one render gave: the rendered text, or the error it raised (an Error does not cross a thread as itself). */
export type NginxTemplateRenderOutcome =
  | { ok: true; rendered: string }
  | { ok: false; error: { name: string; message: string; statusCode?: number; code?: string } };

/** Compile and render template content with a context, as the service did on its own thread before. */
export function renderNginxTemplateNow(content: string, context: Record<string, unknown>): NginxTemplateRenderOutcome {
  let template: HandlebarsTemplateDelegate;
  try {
    template = Handlebars.compile(content, { noEscape: true });
  } catch (err) {
    return {
      ok: false,
      error: {
        name: 'Error',
        message: `Template compilation error: ${err instanceof Error ? err.message : 'unknown'}`,
        statusCode: 400,
        code: 'INVALID_TEMPLATE',
      },
    };
  }
  try {
    return { ok: true, rendered: template(context) };
  } catch (err) {
    if (err instanceof NginxTemplateRenderFailure) {
      return { ok: false, error: { name: 'Error', message: err.message, statusCode: err.statusCode, code: err.code } };
    }
    return {
      ok: false,
      error: {
        name: err instanceof Error ? err.name : 'Error',
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}
