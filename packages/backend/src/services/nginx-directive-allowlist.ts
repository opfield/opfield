/**
 * The nginx directives a config written without proxy:unrestricted may use, per context. Everything else is refused:
 * a directive that opens, writes, owns or loads a file on the node (temp, cache and store paths, WebDAV, root, alias,
 * include, modules, certificates and keys), sends the node's traffic somewhere of its own choice (mirror, resolver,
 * bind) or runs code (njs, Lua, Perl, SSI). Directives that take a path, an address, a name or a port are allowed only
 * with arguments that pass nginx-directive-policy.ts.
 */

function family(prefixes: readonly string[], suffixes: readonly string[]): string[] {
  return prefixes.flatMap((prefix) => suffixes.map((suffix) => `${prefix}${suffix}`));
}

const UPSTREAM_MODULES = ['proxy', 'grpc', 'fastcgi', 'uwsgi', 'scgi', 'memcached'] as const;

/** Upstream module settings without a path, an address or code (`<module>_pass` is checked as a target). */
const UPSTREAM_MODULE_SETTINGS = family(UPSTREAM_MODULES, [
  '_pass',
  '_set_header',
  '_hide_header',
  '_pass_header',
  '_ignore_headers',
  '_http_version',
  '_connect_timeout',
  '_send_timeout',
  '_read_timeout',
  '_buffering',
  '_buffer_size',
  '_buffers',
  '_busy_buffers_size',
  '_request_buffering',
  '_redirect',
  '_cookie_domain',
  '_cookie_path',
  '_cookie_flags',
  '_intercept_errors',
  '_next_upstream',
  '_next_upstream_timeout',
  '_next_upstream_tries',
  '_set_body',
  '_pass_request_body',
  '_pass_request_headers',
  '_pass_trailers',
  '_method',
  '_ignore_client_abort',
  '_headers_hash_max_size',
  '_headers_hash_bucket_size',
  '_ssl_server_name',
  '_ssl_name',
  '_ssl_protocols',
  '_ssl_ciphers',
  '_ssl_verify',
  '_ssl_verify_depth',
  '_ssl_session_reuse',
  '_limit_rate',
  '_max_temp_file_size',
  '_temp_file_write_size',
  '_force_ranges',
  '_socket_keepalive',
  '_cache',
  '_cache_key',
  '_cache_valid',
  '_cache_use_stale',
  '_cache_background_update',
  '_cache_bypass',
  '_no_cache',
  '_cache_lock',
  '_cache_lock_age',
  '_cache_lock_timeout',
  '_cache_min_uses',
  '_cache_methods',
  '_cache_revalidate',
  '_cache_convert_head',
  '_cache_max_range_offset',
  '_param',
  '_index',
  '_split_path_info',
  '_keep_conn',
  '_catch_stderr',
  '_modifier1',
  '_modifier2',
  '_gzip_flag',
]);

/** Directives that grant or check access. The advanced config of a route gets the route's access list instead. */
export const ACCESS_DIRECTIVES: ReadonlySet<string> = new Set([
  'allow',
  'deny',
  'auth_basic',
  'auth_request',
  'auth_request_set',
  'auth_delay',
  'satisfy',
  'internal',
]);

/** Valid in a location (and mostly in a server and http block as well). */
const LOCATION_DIRECTIVES = [
  ...UPSTREAM_MODULE_SETTINGS,
  ...ACCESS_DIRECTIVES,
  'add_header',
  'add_trailer',
  'expires',
  'etag',
  'if_modified_since',
  'default_type',
  'charset',
  'source_charset',
  'override_charset',
  'charset_types',
  'client_max_body_size',
  'client_body_buffer_size',
  'client_body_timeout',
  'client_body_in_single_buffer',
  'keepalive_timeout',
  'keepalive_requests',
  'keepalive_time',
  'keepalive_disable',
  'send_timeout',
  'sendfile',
  'sendfile_max_chunk',
  'tcp_nodelay',
  'tcp_nopush',
  'output_buffers',
  'postpone_output',
  'limit_rate',
  'limit_rate_after',
  'limit_req',
  'limit_req_status',
  'limit_req_log_level',
  'limit_req_dry_run',
  'limit_conn',
  'limit_conn_status',
  'limit_conn_log_level',
  'limit_conn_dry_run',
  'gzip',
  'gzip_buffers',
  'gzip_comp_level',
  'gzip_disable',
  'gzip_http_version',
  'gzip_min_length',
  'gzip_proxied',
  'gzip_types',
  'gzip_vary',
  'gunzip',
  'gunzip_buffers',
  'index',
  'error_page',
  'recursive_error_pages',
  'log_not_found',
  'log_subrequest',
  'return',
  'rewrite',
  'rewrite_log',
  'set',
  'break',
  'uninitialized_variable_warn',
  'sub_filter',
  'sub_filter_once',
  'sub_filter_last_modified',
  'sub_filter_types',
  'addition_types',
  'add_before_body',
  'add_after_body',
  'chunked_transfer_encoding',
  'absolute_redirect',
  'port_in_redirect',
  'server_name_in_redirect',
  'msie_padding',
  'msie_refresh',
  'lingering_close',
  'lingering_time',
  'lingering_timeout',
  'reset_timedout_connection',
  'server_tokens',
  'types_hash_max_size',
  'types_hash_bucket_size',
  'valid_referers',
  'secure_link',
  'secure_link_md5',
  'secure_link_secret',
  'empty_gif',
  'stub_status',
  'slice',
  'max_ranges',
  'subrequest_output_buffer_size',
  'real_ip_header',
  'set_real_ip_from',
  'real_ip_recursive',
  'try_files',
  'access_log',
  'error_log',
  'location',
  'if',
  'limit_except',
  'types',
];

/** Valid in a server block in addition to the location directives. */
const SERVER_DIRECTIVES = [
  ...LOCATION_DIRECTIVES,
  'listen',
  'server_name',
  'ssl_certificate',
  'ssl_certificate_key',
  'ssl_trusted_certificate',
  'ssl_protocols',
  'ssl_ciphers',
  'ssl_prefer_server_ciphers',
  'ssl_session_cache',
  'ssl_session_timeout',
  'ssl_session_tickets',
  'ssl_buffer_size',
  'ssl_early_data',
  'ssl_ecdh_curve',
  'ssl_verify_client',
  'ssl_verify_depth',
  'ssl_reject_handshake',
  'ssl_stapling',
  'ssl_stapling_verify',
  'ssl_ocsp',
  'ssl_ocsp_cache',
  'http2',
  'http2_body_preread_size',
  'http2_chunk_size',
  'http2_max_concurrent_streams',
  'ignore_invalid_headers',
  'underscores_in_headers',
  'merge_slashes',
  'client_header_buffer_size',
  'client_header_timeout',
  'large_client_header_buffers',
];

/** The top level of a route's raw config or template, inside nginx's http block. */
const ROUTE_HTTP_DIRECTIVES = [
  'server',
  'upstream',
  'map',
  'geo',
  'split_clients',
  'limit_req_zone',
  'limit_conn_zone',
  'proxy_cache_path',
  'access_log',
  'error_log',
];

const UPSTREAM_DIRECTIVES = [
  'server',
  'keepalive',
  'keepalive_requests',
  'keepalive_time',
  'keepalive_timeout',
  'least_conn',
  'ip_hash',
  'hash',
  'random',
  'zone',
];

/** nginx.conf outside its http block. */
const MAIN_DIRECTIVES = [
  'worker_processes',
  'worker_rlimit_nofile',
  'worker_priority',
  'worker_cpu_affinity',
  'worker_shutdown_timeout',
  'timer_resolution',
  'pcre_jit',
  'pid',
  'error_log',
  'include',
  'events',
  'http',
];

const EVENTS_DIRECTIVES = [
  'worker_connections',
  'use',
  'multi_accept',
  'accept_mutex',
  'accept_mutex_delay',
  'worker_aio_requests',
];

/** nginx.conf's http block: what a server block may hold, plus the node-wide settings Opfield's nginx.conf sets. */
const GLOBAL_HTTP_DIRECTIVES = [
  ...SERVER_DIRECTIVES.filter((name) => name !== 'listen' && name !== 'server_name' && !name.startsWith('ssl_cert')),
  ...ROUTE_HTTP_DIRECTIVES.filter((name) => name !== 'proxy_cache_path'),
  'include',
  'log_format',
  'server_names_hash_max_size',
  'server_names_hash_bucket_size',
  'variables_hash_max_size',
  'variables_hash_bucket_size',
  'map_hash_max_size',
  'map_hash_bucket_size',
];

export type DirectiveContext =
  | 'main'
  | 'events'
  | 'http'
  | 'globalHttp'
  | 'server'
  | 'location'
  | 'if'
  | 'limit_except'
  | 'upstream'
  | 'data';

export const ALLOWED_DIRECTIVES: Readonly<Record<Exclude<DirectiveContext, 'data'>, ReadonlySet<string>>> = {
  main: new Set(MAIN_DIRECTIVES),
  events: new Set(EVENTS_DIRECTIVES),
  http: new Set(ROUTE_HTTP_DIRECTIVES),
  globalHttp: new Set(GLOBAL_HTTP_DIRECTIVES),
  server: new Set(SERVER_DIRECTIVES),
  location: new Set(LOCATION_DIRECTIVES),
  if: new Set(LOCATION_DIRECTIVES),
  limit_except: new Set(LOCATION_DIRECTIVES),
  upstream: new Set(UPSTREAM_DIRECTIVES),
};

/** Blocks whose entries are values, not directives (an `include` inside them is still nginx's include). */
export const DATA_BLOCKS: ReadonlySet<string> = new Set(['map', 'geo', 'split_clients', 'types', 'charset_map']);

/** The `<module>_pass` directives: their target goes through the upstream target policy. */
export const PASS_DIRECTIVES: ReadonlySet<string> = new Set(UPSTREAM_MODULES.map((module) => `${module}_pass`));

/** The `<module>_cache` directives: they may use only the route's own cache zone. */
export const CACHE_ZONE_DIRECTIVES: ReadonlySet<string> = new Set(UPSTREAM_MODULES.map((module) => `${module}_cache`));
