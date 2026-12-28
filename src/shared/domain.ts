const DNS_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Returns true if the URL uses http: or https: and is eligible for ad blocking.
 */
export function isSupportedPageUrl(url: string | undefined | null): boolean {
  return extractHostname(url) !== null;
}

/**
 * Extracts and normalizes the hostname from an http/https URL.
 * Returns null for unsupported protocols (e.g. chrome://, about:blank) or invalid URLs.
 */
export function extractHostname(url: string | undefined | null): string | null {
  if (!url) {
    return null;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const normalized = normalizeDomain(parsed.hostname);
    return normalized && isValidDomain(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a domain or hostname: trims whitespace, lowercases, and strips trailing dots.
 * Keeps "www." so allowlisting "www.example.com" does not silently allow sibling subdomains.
 */
export function normalizeDomain(domain: string): string {
  const trimmed = domain.trim().toLowerCase().replace(/\.+$/, '');
  return trimmed;
}

/**
 * Validates whether a domain string is a safe hostname, localhost, or IPv4 address.
 */
export function isValidDomain(domain: string): boolean {
  const normalized = normalizeDomain(domain);
  if (!normalized || normalized.length > 253) {
    return false;
  }
  if (/[\s/\\?#[\]@!$&'()*+,;=]/.test(normalized)) {
    return false;
  }

  const ipv4Match = IPV4_RE.exec(normalized);
  if (ipv4Match) {
    return ipv4Match.slice(1).every((octet) => {
      const num = Number(octet);
      return num >= 0 && num <= 255;
    });
  }

  return DNS_HOSTNAME_RE.test(normalized);
}

/**
 * Normalizes, validates, deduplicates, and sorts an allowlist of domains.
 */
export function normalizeAllowlist(allowlist: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const entry of allowlist) {
    const normalized = normalizeDomain(entry);
    if (normalized && isValidDomain(normalized)) {
      unique.add(normalized);
    }
  }
  return Array.from(unique).sort();
}

/**
 * Checks whether a hostname matches any domain in the allowlist
 * (exact match or subdomain match, e.g. "news.example.com" matches "example.com",
 * while "notexample.com" does not).
 */
export function isHostAllowlisted(
  hostname: string | null | undefined,
  allowlist: readonly string[],
): boolean {
  if (!hostname) {
    return false;
  }
  const normalizedHost = normalizeDomain(hostname);
  if (!normalizedHost) {
    return false;
  }

  for (const rawEntry of allowlist) {
    const entry = normalizeDomain(rawEntry);
    if (!entry) {
      continue;
    }
    if (normalizedHost === entry || normalizedHost.endsWith(`.${entry}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Removes all allowlist entries that match the given hostname
 * (both exact matches and parent domain matches for subdomains).
 */
export function removeMatchingAllowlistEntries(
  allowlist: readonly string[],
  hostname: string,
): string[] {
  const normalizedHost = normalizeDomain(hostname);
  if (!normalizedHost) {
    return normalizeAllowlist(allowlist);
  }
  return normalizeAllowlist(allowlist).filter(
    (entry) => !isHostAllowlisted(normalizedHost, [entry]),
  );
}

/**
 * Strips credentials, pathname identifiers, query parameters, hash fragments, and control characters
 * from a blocked request URL for privacy-safe display.
 */
export function sanitizeBlockedUrl(rawUrl: string | undefined | null): {
  host: string;
  displayUrl: string;
} {
  if (!rawUrl) {
    return { host: '', displayUrl: '' };
  }
  const cleaned = Array.from(rawUrl)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('')
    .trim();
  if (!cleaned) {
    return { host: '', displayUrl: '' };
  }
  try {
    const parsed = new URL(cleaned);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'ws:' ||
      parsed.protocol === 'wss:'
    ) {
      return {
        host: normalizeDomain(parsed.hostname),
        displayUrl: `${parsed.protocol}//${parsed.host}`,
      };
    }
    return { host: '', displayUrl: parsed.protocol };
  } catch {
    return { host: '', displayUrl: '[invalid-url]' };
  }
}
