import {
  archiveTagPath,
  classifyDownloadResponse,
  isPageOfDownload,
  retryAfterMs,
  toAliasCheckResult,
} from "@src/common/archive";
import type { ParsedTagPage } from "@src/common/tag-page";
import { TagType } from "@src/types/tags";
import { describe, expect, it } from "vitest";

const DOWNLOAD = "https://download.archiveofourown.org/downloads/1/work.epub";

function verdict(
  status: number,
  headers: Record<string, string> = {},
  url = DOWNLOAD,
) {
  return classifyDownloadResponse({
    status,
    url,
    headers: new Headers(headers),
  });
}

describe("classifyDownloadResponse", () => {
  it("accepts a file, but not a page", () => {
    const html = { "content-type": "text/html" };

    expect(
      verdict(200, {
        ...html,
        "content-disposition": 'attachment; filename="A.html"',
      }),
    ).toBe("file");
    expect(verdict(200, { "content-type": "application/epub+zip" })).toBe(
      "file",
    );
    expect(verdict(200, html)).toBe("wait");
  });

  it("only calls a work missing on 404 and 410", () => {
    expect(verdict(404)).toBe("missing");
    expect(verdict(410)).toBe("missing");
    expect([403, 418, 429, 503, 525].map((s) => verdict(s))).toEqual(
      Array(5).fill("wait"),
    );
  });

  it("recognizes a Cloudflare challenge whatever the status", () => {
    expect(verdict(403, { "cf-mitigated": "challenge" })).toBe("challenge");
    expect(verdict(404, { "cf-mitigated": "challenge" })).toBe("challenge");
  });

  it("tells AO3's redirects from a waiting room at the same address", () => {
    const html = { "content-type": "text/html" };

    expect(verdict(200, html, "https://archiveofourown.org/users/login")).toBe(
      "unavailable",
    );
    expect(verdict(200, html)).toBe("wait");
  });
});

it("reads Retry-After seconds", () => {
  expect(retryAfterMs("120")).toBe(120_000);
  expect(retryAfterMs(null)).toBe(0);
  expect(retryAfterMs("Wed, 16 Dec 2026 00:00:00 GMT")).toBe(0);
});

it("ties a page to the work it belongs to", () => {
  const download = { id: "x", work_id: 12 };
  const ao3 = "https://archiveofourown.org";

  for (const url of [
    `${ao3}/works/12?view_adult=true`,
    `${ao3}/works/12/chapters/3`,
    `https://download.archiveofourown.org/downloads/12/A%20Title.epub?updated_at=1`,
  ]) {
    expect(isPageOfDownload(url, download)).toBe(true);
  }

  for (const url of [
    `${ao3}/works/123`,
    `${ao3}/downloads/13/A.epub`,
    `${ao3}/users/login`,
    "https://example.com/works/12",
    undefined,
  ]) {
    expect(isPageOfDownload(url, download)).toBe(false);
  }
});

describe("archiveTagPath", () => {
  it("uses the stored path without /works", () => {
    expect(archiveTagPath({ name: "x", url: "/tags/Peter%20Hale/works" })).toBe(
      "/tags/Peter%20Hale",
    );
  });

  it("builds AO3's escaped path from the name", () => {
    expect(archiveTagPath({ name: "Hurt/Comfort & #1", url: null })).toBe(
      "/tags/Hurt*s*Comfort%20*a*%20*h*1",
    );
  });

  it("ignores a stored url that is not a tag path", () => {
    expect(archiveTagPath({ name: "a", url: "//evil.example/tags/a" })).toBe(
      "/tags/a",
    );

    for (const url of [
      "/users/logout",
      "/tags/..",
      "/tags/..\\users",
      "/tags/%2e%2e/users",
    ]) {
      expect(archiveTagPath({ name: "a", url })).toBe("/tags/a");
    }
  });
});

describe("toAliasCheckResult", () => {
  const ref = (name: string, type: TagType) => ({
    name,
    url: `/tags/${name}`,
    type,
  });
  const page: ParsedTagPage = {
    name: "Steve",
    type: TagType.CHARACTER,
    canonical: true,
    synonymOf: null,
    synonyms: [ref("Stevie", TagType.CHARACTER)],
    parents: [ref("MCU", TagType.UNKNOWN)],
    children: [
      ref("Sub", TagType.UNKNOWN),
      ref("Steve/Tony", TagType.RELATIONSHIP),
    ],
    metas: [ref("Heroes", TagType.UNKNOWN)],
  };

  it("maps a canonical tag", () => {
    const result = toAliasCheckResult(page, "/tags/Steve");

    expect(result).toMatchObject({
      primaryTag: { aliasStatus: "CANONICAL", typeConfidence: 10 },
      mergerTag: null,
      metaTags: [{ name: "Heroes", type: "CHARACTER", typeConfidence: 10 }],
      parentTags: [{ name: "MCU", type: "UNKNOWN", typeConfidence: 0 }],
    });
    expect(result?.childTags.map((tag) => tag.name)).toEqual(["Steve/Tony"]);
  });

  it("maps a synonym to its merger", () => {
    const result = toAliasCheckResult(
      {
        ...page,
        canonical: false,
        synonymOf: ref("Steve Rogers", TagType.CHARACTER),
      },
      "/tags/Steve",
    );

    expect(result?.primaryTag.aliasStatus).toBe("ALIAS");
    expect(result?.mergerTag?.name).toBe("Steve Rogers");
  });

  it("calls a tag with neither status orphaned", () => {
    const result = toAliasCheckResult(
      { ...page, canonical: false },
      "/tags/Steve",
    );

    expect(result?.primaryTag.aliasStatus).toBe("ORPHANED");
  });

  it("refuses a page with an unknown category", () => {
    expect(
      toAliasCheckResult({ ...page, type: TagType.UNKNOWN }, "/tags/Steve"),
    ).toBeNull();
  });
});
