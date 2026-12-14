/**
 * Returns true if the URL uses http: or https: and is eligible for ad blocking.
 */
export function isSupportedPageUrl(url: string | undefined | null): boolean {
  if (!url) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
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
    return normalized || null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a domain or hostname: trims whitespace, lowercases,
 * strips trailing dots, and removes a leading "www." prefix.
 */
export function normalizeDomain(domain: string): string {
  const trimmed = domain.trim().toLowerCase().replace(/\.+$/, '');
  if (!trimmed) {
    return '';
  }
  return trimmed.startsWith('www.') ? trimmed.slice(4) : trimmed;
}

/**
 * Normalizes, deduplicates, and sorts an allowlist of domains.
 */
export function normalizeAllowlist(allowlist: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const entry of allowlist) {
    const normalized = normalizeDomain(entry);
    if (normalized) {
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
