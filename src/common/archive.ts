import { AO3_CANONICAL_DOMAIN, isAo3Url } from "@src/common/ao3";
import type { ParsedTagPage, ParsedTagRef } from "@src/common/tag-page";
import { TagAliasStatus, TagType } from "@src/types/tags";

// Pure helpers for archiving through the connected server: it hands out work
// IDs and tags to look at, the browser fetches them from AO3 with the
// reader's own session, and the result goes back to the server.

/** A tag the server wants checked, locked for this client for an hour. */
export type ArchiveTag = {
  id: string;
  name: string;
  url: string | null;
  lock_owner: string;
};

/** A work the server wants a copy of. */
export type ArchiveDownload = { id: string; work_id: number | string };

/**
 * Whether a page belongs to a work's download: its own page or file, also
 * while AO3 shows a check there. Judged by path, for any of AO3's hosts.
 */
export function isPageOfDownload(
  url: string | undefined,
  download: ArchiveDownload,
): boolean {
  if (!url || !isAo3Url(url)) {
    return false;
  }

  const [, kind, id] = new URL(url).pathname.split("/");

  return (
    (kind === "works" || kind === "downloads") &&
    id === String(download.work_id)
  );
}

/** "cancelled" is a tab archiving opened for a download no longer wanted. */
export type TabDownload = ArchiveDownload | "cancelled" | null;

/** What became of a download; "challenge" leaves its tab to the reader. */
export type ArchiveOutcome =
  | { kind: "stored" | "challenge" }
  | { kind: "wait"; retryAfterMs?: number }
  | { kind: "missing" | "unavailable"; reason: string };

/** "missing" means AO3 answered that the tag doesn't exist. */
export type TagPageOutcome = ParsedTagPage | "missing" | null;

/**
 * What AO3 answered to a download.
 * - "file": the work, as EPUB or HTML.
 * - "missing": the work was deleted.
 * - "unavailable": redirected away (a login page, a hidden work).
 * - "challenge": Cloudflare wants a real page load first.
 * - "wait": AO3 is overloaded, rate limiting, or queueing visitors.
 */
export type DownloadVerdict =
  | "file"
  | "missing"
  | "unavailable"
  | "challenge"
  | "wait";

export function classifyDownloadResponse(response: {
  status: number;
  url: string;
  headers: { get(name: string): string | null };
}): DownloadVerdict {
  if (response.headers.get("cf-mitigated")?.includes("challenge")) {
    return "challenge";
  }

  if (response.status === 404 || response.status === 410) {
    return "missing";
  }

  if (response.status !== 200) {
    return "wait";
  }

  // An HTML type alone proves nothing: AO3's other pages have it too
  if (
    response.headers.get("content-disposition")?.includes("attachment") ||
    response.headers.get("content-type")?.includes("application/epub")
  ) {
    return "file";
  }

  // Cloudflare's waiting room also answers 200 with a page, but at the
  // download's own address; AO3 itself redirects elsewhere.
  return new URL(response.url).pathname.startsWith("/downloads/")
    ? "wait"
    : "unavailable";
}

/** Retry-After in milliseconds; AO3 sends seconds. 0 when absent. */
export function retryAfterMs(header: string | null): number {
  const seconds = Number(header);

  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

/** AO3's own escaping (Tag#to_param) for characters not allowed in a path. */
const TAG_PATH_ESCAPES: Record<string, string> = {
  "/": "*s*",
  "&": "*a*",
  ".": "*d*",
  "?": "*q*",
  "#": "*h*",
};

/** The path of a tag's page. Never leaves /tags/, whatever the server sent. */
export function archiveTagPath(tag: Pick<ArchiveTag, "name" | "url">): string {
  const base = `https://${AO3_CANONICAL_DOMAIN}`;

  if (tag.url && URL.canParse(tag.url, base)) {
    // Resolved first, so "/tags/../users" is judged by where it leads
    const url = new URL(tag.url, base);
    const path = url.origin === base ? url.pathname : "";

    if (/^\/tags\/[^/]+(?:\/works)?$/.test(path)) {
      return path.replace(/\/works$/, "");
    }
  }

  const escaped = tag.name.replace(
    /[/&.?#]/g,
    (char) => TAG_PATH_ESCAPES[char],
  );

  return `/tags/${encodeURIComponent(escaped)}`;
}

/**
 * The server's alias-check result for a parsed tag page, or null when the
 * page's category isn't recognized (better than overwriting a known type).
 */
export function toAliasCheckResult(parsed: ParsedTagPage, path: string) {
  if (parsed.type === TagType.UNKNOWN) {
    return null;
  }

  const toServerTag = (ref: ParsedTagRef, type = ref.type) => ({
    name: ref.name,
    type,
    typeConfidence: type === TagType.UNKNOWN ? 0 : 10,
    url: ref.url,
  });
  // Synonyms and metatags are always the same type as the tag itself
  const sameType = (ref: ParsedTagRef) => toServerTag(ref, parsed.type);

  let aliasStatus = TagAliasStatus.ORPHANED;

  if (parsed.synonymOf) {
    aliasStatus = TagAliasStatus.ALIAS;
  } else if (parsed.canonical) {
    aliasStatus = TagAliasStatus.CANONICAL;
  }

  return {
    primaryTag: {
      name: parsed.name,
      type: parsed.type,
      typeConfidence: 10,
      aliasStatus,
      url: path,
    },
    mergerTag: parsed.synonymOf ? sameType(parsed.synonymOf) : null,
    aliasTags: parsed.synonyms.map(sameType),
    metaTags: parsed.metas.map(sameType),
    parentTags: parsed.parents.map((ref) => toServerTag(ref)),
    // Untyped refs are subtags, not children
    childTags: parsed.children
      .filter((ref) => ref.type !== TagType.UNKNOWN)
      .map((ref) => toServerTag(ref)),
  };
}
