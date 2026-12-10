// Accepts only same-origin, app-relative paths such as `/agents/a1/capabilities/trading`.
// Rejects scheme URLs (`javascript:`, `https:`), protocol-relative `//host`, backslashes,
// and whitespace/control characters, which browsers strip before resolving a URL.
export function isAppRelativePath(href: string): boolean {
  if (!href.startsWith('/') || href.startsWith('//')) return false;
  return !/[\\\s\u0000-\u001f\u007f]/.test(href);
}
