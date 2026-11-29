const OPENABLE = /^(https?:\/\/|mailto:)/i;

/** True for an absolute `http:`, `https:`, or `mailto:` address. A fragment or a relative path would open this page again. */
export function isOpenableLink(href: string | null | undefined): href is string {
  if (href === null || href === undefined || !OPENABLE.test(href.trim())) return false;
  return URL.canParse(href.trim());
}

/** Opens a permitted address in a new tab with no opener and no referrer. Does nothing for another address. */
export function openLink(href: string | null | undefined): boolean {
  if (!isOpenableLink(href)) return false;
  window.open(href.trim(), "_blank", "noopener,noreferrer");
  return true;
}
