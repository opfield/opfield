import { LEGACY_NGINX_DIR } from '@/lib/legacy-compat.js';
import { createChildLogger } from '@/lib/logger.js';
import { type ConfigToken, parseNginxTokens, statementKey } from './nginx-config-parser.js';
import {
  type DirectivePolicyMode,
  directivePolicyErrors,
  type NginxRouteContext,
  TEMPLATE_VALUE,
} from './nginx-directive-policy.js';

export type { NginxRouteContext } from './nginx-directive-policy.js';

const logger = createChildLogger('ConfigValidatorService');

interface CheckOptions {
  /** null: only the structure is checked (unrestricted). */
  mode: DirectivePolicyMode | null;
  /** Size, line length and brace checks for stored text; rendered output is checked for directives only. */
  limits: { maxLength: number } | null;
  /** nginx syntax and block structure, for snippets that Handlebars does not assemble into whole statements. */
  syntax: boolean;
  /** Statements (see statementKey) allowed even though the policy refuses them. */
  allowedStatements?: ReadonlySet<string>;
  /** The text is inserted into a non-root location Opfield renders. */
  insideLocation?: boolean;
  route?: NginxRouteContext;
}

export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
}

/** `{{logPath}}`, the route's log file prefix, always renders inside nginx's log directory. */
const TEMPLATE_LOG_PATH = /{{\s*logPath\s*}}/g;

/** Statements with forbidden directives or arguments that Opfield's own templates emit, in their template form. */
const OPFIELD_TEMPLATE_STATEMENTS: readonly RegExp[] = [
  /include\s+{{\s*pagesRouteIncludePath\s*}}\s*;/g,
  // legacy-name: the legacy nginx tree in templates saved before 2.12.1 — remove once every node reports none
  new RegExp(
    String.raw`auth_basic_user_file\s+(?:\/etc\/nginx\/opfield|${LEGACY_NGINX_DIR.replaceAll('/', '/')})\/htpasswd\/access-list-{{\s*accessList\.id\s*}}\s*;`,
    'g'
  ),
  /proxy_cache_path\s+\/tmp\/nginx-cache-{{\s*id\s*}}\s+levels=1:2\s+keys_zone=cache_{{\s*id\s*}}:10m\s+max_size=100m\s+inactive={{\s*cacheMaxAge\s*}}s\s*;/g,
];

/** Fixed statements of the configs Opfield renders that a raw config or template may keep as they are. */
const OPFIELD_FIXED_STATEMENTS: readonly (readonly string[])[] = [
  ['alias', '/var/www/acme-challenge/.well-known/acme-challenge/'],
  ['alias', '$opfield_pages_runtime_config_path'],
  // legacy-name: the pre-Opfield variable of configs rendered before 2.12.1 — remove once every node reports none
  ['alias', '$gateway_pages_runtime_config_path'],
  // The identity an access list's check returns (nginx-access-list.ts).
  ['auth_request_set', '$opfield_access_assertion', '$upstream_http_x_opfield_access_assertion'],
  ['auth_request_set', '$opfield_access_email', '$upstream_http_x_opfield_access_email'],
  ['auth_request_set', '$opfield_access_user', '$upstream_http_x_opfield_access_user'],
];

const RAW_MAX_LENGTH = 262144;
const ADVANCED_MAX_LENGTH = 65536;

function blank(text: string): string {
  return text.replace(/[^\n]/g, ' ');
}

/**
 * Template text as nginx-shaped text: block helpers (`{{#if}}`, `{{/if}}`, `{{else}}`, comments) render nothing and
 * become blanks; a value becomes TEMPLATE_VALUE, so a directive name or argument Handlebars renders is left to the
 * check of the rendered config instead of being read as the word that follows it.
 */
function templateShape(text: string): string {
  return text.replace(/{{{[\s\S]*?}}}|{{[\s\S]*?}}/g, (expression) => {
    const inner = expression.replace(/^{{{?~?\s*/, '');
    if (/^[#/^!>]|^else\b/.test(inner)) return blank(expression);
    return `${TEMPLATE_VALUE}${expression.replace(/[^\n]/g, '')}`;
  });
}

function fixedStatements(extra: readonly (readonly string[])[] = []): Set<string> {
  return new Set([...OPFIELD_FIXED_STATEMENTS, ...extra].map(statementKey));
}

export class ConfigValidatorService {
  /** A snippet is inserted into a block Opfield renders, so it must not close that block or leave its own open. */
  private static blockStructureErrors(tokens: readonly ConfigToken[]): string[] {
    const open: number[] = [];
    for (const token of tokens) {
      if (token.type === 'blockOpen') open.push(token.line);
      if (token.type !== 'blockClose') continue;
      if (open.pop() === undefined) return [`Unexpected "}" on line ${token.line}`];
    }
    return open.length > 0 ? [`Block opened on line ${open[open.length - 1]} is not closed`] : [];
  }

  private check(source: string, nginxText: string, options: CheckOptions): ConfigValidationResult {
    const errors: string[] = [];

    // 1. Null byte check
    if (source.includes('\0')) {
      errors.push('Config snippet contains null bytes');
    }
    if (source.includes(TEMPLATE_VALUE)) {
      errors.push('Config snippet contains control characters');
    }

    // 2. Maximum length check
    if (options.limits && source.length > options.limits.maxLength) {
      errors.push(`Config exceeds maximum length of ${options.limits.maxLength / 1024} KB`);
    }

    // 3. Directives the context allows, read the way nginx reads them
    const parsed = parseNginxTokens(nginxText);
    if (options.mode) {
      errors.push(
        ...directivePolicyErrors(parsed.tokens, {
          mode: options.mode,
          insideLocation: options.insideLocation,
          allowedStatements: options.allowedStatements,
          route: options.route,
        })
      );
    }

    if (options.syntax) {
      if (parsed.syntaxError) errors.push(parsed.syntaxError);
      errors.push(...ConfigValidatorService.blockStructureErrors(parsed.tokens));
    }

    if (options.limits) {
      // 4. Excessively long line
      const lines = source.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].length > 4096) {
          errors.push(`Line ${i + 1} exceeds maximum length of 4096 characters`);
        }
      }

      // 5. Balanced braces
      let braceDepth = 0;
      for (let i = 0; i < nginxText.length; i++) {
        if (nginxText[i] === '{') braceDepth++;
        if (nginxText[i] === '}') braceDepth--;
        if (braceDepth < 0) {
          errors.push('Unbalanced curly braces: unexpected closing brace');
          break;
        }
      }
      if (braceDepth > 0) {
        errors.push('Unbalanced curly braces: missing closing brace(s)');
      }
    }

    if (errors.length > 0) {
      logger.debug('Config validation failed', { errorCount: errors.length, errors });
    }

    return { valid: errors.length === 0, errors };
  }

  /**
   * Validate a route's advanced config snippet or raw config written without proxy:unrestricted.
   *
   * Checks performed:
   * 1. No null bytes
   * 2. Only the directives the context allows (advanced: a server block's, raw: the http block's), with arguments
   *    that stay within the route (route: its domains, certificates and Secure Links)
   * 3. Valid nginx syntax with balanced blocks and curly braces
   * 4. No excessively long lines (> 4096 chars)
   * 5. Maximum snippet length (64 KB)
   */
  validate(
    snippet: string,
    rawMode = false,
    bypassRawValidation = false,
    route?: NginxRouteContext
  ): ConfigValidationResult {
    return this.check(snippet, rawMode ? snippet : templateShape(snippet), {
      mode: rawMode ? (bypassRawValidation ? null : 'raw') : 'advanced',
      limits: { maxLength: rawMode ? RAW_MAX_LENGTH : ADVANCED_MAX_LENGTH },
      syntax: true,
      allowedStatements: rawMode ? fixedStatements() : undefined,
      route,
    });
  }

  /**
   * Validate directives Opfield inserts into a non-root location it renders (Additional Route advanced config).
   * They get the location directives of an advanced config, so location directives like proxy_pass stay allowed.
   * With `unrestricted` only the structure is checked: complete directives that cannot close the location or run
   * into the directives Opfield renders after them.
   */
  validateLocationSnippet(snippet: string, unrestricted = false): ConfigValidationResult {
    return this.check(snippet, snippet, {
      mode: unrestricted ? null : 'location',
      limits: { maxLength: ADVANCED_MAX_LENGTH },
      syntax: true,
      insideLocation: true,
    });
  }

  /**
   * Validate custom nginx template content. A template is raw server configuration rendered by Handlebars:
   * what Handlebars renders is left to the check of the rendered config, everything else gets the raw config
   * directives. The Pages include, the access list password file, the route's cache and the `{{logPath}}` logs that
   * Opfield's own templates emit stay allowed in their template form.
   */
  validateTemplate(content: string): ConfigValidationResult {
    const withoutOpfieldStatements = OPFIELD_TEMPLATE_STATEMENTS.reduce(
      (text, pattern) => text.replace(pattern, blank),
      content.replace(TEMPLATE_LOG_PATH, '/var/log/nginx/proxy')
    );
    return this.check(content, templateShape(withoutOpfieldStatements), {
      mode: 'template',
      limits: { maxLength: RAW_MAX_LENGTH },
      syntax: false,
      allowedStatements: fixedStatements(),
    });
  }

  /**
   * Validate what a custom template rendered to. Handlebars can assemble any directive from literals and values,
   * so the output gets the raw config directives too, checked against the route (its domains, certificates, cache
   * and upstreams). Statements authorized elsewhere stay allowed: the given ones (the Pages include and password file
   * paths Opfield generated) and every statement of the route's own advanced snippets, which were validated, or
   * deliberately left unrestricted, when the route was saved.
   */
  validateRenderedTemplate(
    rendered: string,
    trusted: { statements?: readonly (readonly string[])[]; snippets?: readonly string[] } = {},
    route?: NginxRouteContext
  ): ConfigValidationResult {
    const allowedStatements = fixedStatements(trusted.statements ?? []);
    for (const snippet of trusted.snippets ?? []) {
      for (const token of parseNginxTokens(snippet).tokens) {
        if (token.type !== 'blockClose') allowedStatements.add(statementKey(token.words));
      }
    }
    return this.check(rendered, rendered, { mode: 'template', limits: null, syntax: false, allowedStatements, route });
  }

  /**
   * Validate nginx.conf written without proxy:unrestricted: the directives of Opfield's own nginx.conf and settings
   * without paths, addresses or code. Statements the node's current nginx.conf already has stay allowed as they are
   * (an integrated nginx.conf names its own modules, includes and user).
   */
  validateGlobalConfig(content: string, current = ''): ConfigValidationResult {
    const allowedStatements = new Set<string>();
    for (const token of parseNginxTokens(current).tokens) {
      if (token.type !== 'blockClose') allowedStatements.add(statementKey(token.words));
    }
    return this.check(content, content, {
      mode: 'global',
      limits: { maxLength: 1024 * 1024 },
      syntax: true,
      allowedStatements,
    });
  }
}
