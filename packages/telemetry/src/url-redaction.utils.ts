import type { Attributes } from '@opentelemetry/api';

const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const redactedHostname = (hostname: string) => {
  if (IPV4_PATTERN.test(hostname) || hostname.includes(':')) return hostname;
  const labels = hostname.split('.');
  if (labels.length <= 2) return hostname;
  return `[redacted].${labels.slice(-2).join('.')}`;
};

/**
 * Builds classified-origin replacements for the URL span attributes of one outbound HTTP request.
 * @param request - Undici request identity carrying the origin and the origin-relative path.
 * @returns Attribute overrides keeping scheme, a subdomain-redacted host, and port while
 * dropping path, query, and userinfo.
 * @remarks Providers embed API keys in the URL path or query, and some in hostname labels, so
 * every URL-bearing attribute (`url.full` and `server.address` alike) is redacted on every host:
 * only the last two hostname labels survive, enough for dashboards to group by provider, at the
 * cost of over-redacting multi-part public suffixes. IP literals and one- or two-label hosts, such
 * as a compose service or localhost, pass through, and an unparseable URL becomes a fixed
 * placeholder. The retained labels are the deliberate boundary: for a public host they are at most
 * its registrable domain, which DNS, TLS SAN and SNI already expose. A deployment whose retained
 * labels are themselves secret is outside this threat model: front the bot with a scrubbing
 * collector, or leave telemetry off.
 */
export const redactedUrlAttributes = (request: { origin: string; path: string }): Attributes => {
  let url: URL;
  try {
    url = new URL(request.path, request.origin);
  } catch {
    return {
      'url.full': '[invalid-url]',
      'url.path': '[redacted]',
      'url.query': '',
      'server.address': '[invalid-url]',
    };
  }
  const hostname = redactedHostname(url.hostname);
  const host = url.port === '' ? hostname : `${hostname}:${url.port}`;
  return {
    'url.full': `${url.protocol}//${host}`,
    'url.path': '[redacted]',
    'url.query': '',
    'server.address': hostname,
  };
};
