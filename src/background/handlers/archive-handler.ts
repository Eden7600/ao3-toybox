import {
  archiveTagPath,
  classifyEpubResponse,
  retryAfterMs,
  toAliasCheckResult,
  type ArchiveTag,
  type TagPageOutcome,
} from "@src/common/archive";
import { AO3_CANONICAL_DOMAIN } from "@src/common/ao3";
import { serverFeaturesEnabled } from "@src/common/build-env";
import { Logger } from "@src/common/logger";
import { authService } from "@src/common/services/auth-service";
import { getAllSettings } from "@src/common/settings";
import { localExtStorage } from "@webext-core/storage";
import type { TagEnrichmentHandler } from "./tag-enrichment-handler";

const logger = new Logger("BG-Archive");

// One AO3 request at a time, at most this often: AO3 allows archiving as
// long as it's gentle.
const INTERVAL_MS = 60_000;
const BACKOFF_MS = 10 * 60_000;
// Persisted, because the browser stops an idle background worker
const NEXT_AT_KEY = "archiveNextAt";

const CHECK_NEEDED_TITLE =
  "Archiving is paused: AO3 wants to check you're human. Download any work on AO3 to pass it.";

// See tag-enrichment-handler: only Firefox's types are in the type roots.
declare const chrome: { action: typeof browser.action };

async function showCheckNeeded(needed: boolean): Promise<void> {
  const { action } = typeof browser === "undefined" ? chrome : browser;

  await action.setBadgeText({ text: needed ? "!" : "" });
  await action.setTitle({ title: needed ? CHECK_NEEDED_TITLE : "AO3 Toybox" });
}

type DownloadJob = { id: string; work_id: number | string };

/**
 * Fetches what the connected server wants archived: pending EPUB downloads
 * first, then tag checks. Driven by ticks from a visible AO3 tab, so it only
 * runs while the reader is on AO3.
 */
export class ArchiveHandler {
  private busy = false;

  constructor(private readonly tabs: TagEnrichmentHandler) {}

  /** Does one item's work; a returned tag is for the calling tab to fetch. */
  async tick(): Promise<ArchiveTag | null> {
    if (!serverFeaturesEnabled || this.busy) {
      return null;
    }

    this.busy = true;

    try {
      const settings = await getAllSettings();
      const enabled = settings.archiveDownloads || settings.archiveTagChecks;
      const nextAt = Number(await localExtStorage.getItem(NEXT_AT_KEY));

      if (!settings.connectToServer || !enabled || Date.now() < nextAt) {
        return null;
      }

      await this.pause(INTERVAL_MS);

      if (settings.archiveDownloads && (await this.downloadNext())) {
        return null;
      }

      if (!settings.archiveTagChecks) {
        return null;
      }

      const { tag } = await this.api<{ tag: ArchiveTag | null }>(
        "/api/fanfic/tags/next-for-alias-check",
      );

      return tag;
    } catch (error) {
      logger.error("Archiving failed; trying again later:", error);

      return null;
    } finally {
      this.busy = false;
    }
  }

  async submitTag(tag: ArchiveTag, page: TagPageOutcome): Promise<void> {
    const endpoint = `/api/fanfic/tags/${encodeURIComponent(tag.id)}`;

    if (page === "missing") {
      await this.api(`${endpoint}/alias-check-failure`, {
        reason: "AO3 has no such tag",
      });

      return;
    }

    const result = page && toAliasCheckResult(page, archiveTagPath(tag));

    if (!result) {
      // Rate limited, challenged or unrecognized; the server's lock expires
      logger.warn("Could not read the tag page; backing off", tag.name);
      await this.pause(BACKOFF_MS);

      return;
    }

    await this.api(`${endpoint}/alias-check-result`, {
      ...result,
      lock_owner: tag.lock_owner,
    });
  }

  /** Returns false when the server has nothing to download. */
  private async downloadNext(): Promise<boolean> {
    const { download } = await this.api<{ download: DownloadJob | null }>(
      "/api/fanfic/downloads/next?via=extension",
    );

    if (!download) {
      return false;
    }

    const url = `https://${AO3_CANONICAL_DOMAIN}/downloads/${encodeURIComponent(String(download.work_id))}/work.epub`;
    let response = await fetch(url, { credentials: "include" });
    let verdict = classifyEpubResponse(response);

    if (verdict === "challenge") {
      // Cloudflare checks /downloads/ separately, so load one in a tab; a work
      // that can't exist, because a real one would be saved to disk.
      const passed = await this.tabs.loadInTab(
        `https://${AO3_CANONICAL_DOMAIN}/downloads/0/check.epub`,
      );

      if (passed) {
        response = await fetch(url, { credentials: "include" });
        verdict = classifyEpubResponse(response);
      }
    }

    // A check that needs a click is the reader's to pass
    await showCheckNeeded(verdict === "challenge");

    logger.log(`Work ${String(download.work_id)}: ${verdict}`);

    if (verdict === "epub") {
      await this.upload(download, response);
    } else if (verdict === "missing" || verdict === "unavailable") {
      await this.fail(
        download,
        verdict === "missing"
          ? `AO3 HTTP ${String(response.status)}`
          : "AO3 redirected to another page (restricted or hidden work?)",
        verdict === "missing",
      );
    } else {
      await this.pause(
        Math.max(BACKOFF_MS, retryAfterMs(response.headers.get("retry-after"))),
      );
    }

    return true;
  }

  private async upload(download: DownloadJob, epub: Response): Promise<void> {
    const filename =
      /filename="([^"]+)"/.exec(
        epub.headers.get("content-disposition") ?? "",
      )?.[1] ?? `${String(download.work_id)}.epub`;
    const form = new FormData();
    form.append("file", await epub.blob(), filename);
    form.append("filename", filename);

    const response = await authService.authenticatedFetch(
      await authService.apiUrl(
        `/api/fanfic/downloads/${encodeURIComponent(download.id)}/file`,
      ),
      { method: "POST", headers: { Accept: "application/json" }, body: form },
    );

    if (response.status === 422) {
      await this.fail(download, "The server refused the file", false);
    } else if (!response.ok) {
      throw new Error(`Upload failed: ${String(response.status)}`);
    }
  }

  private async fail(
    download: DownloadJob,
    reason: string,
    deleted: boolean,
  ): Promise<void> {
    await this.api(
      `/api/fanfic/downloads/${encodeURIComponent(download.id)}/failure`,
      { reason, deleted_from_ao3: deleted },
    );
  }

  private async pause(ms: number): Promise<void> {
    await localExtStorage.setItem(NEXT_AT_KEY, Date.now() + ms);
  }

  /** GET, or POST when there is a body. */
  private async api<T>(
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const response = await authService.authenticatedFetch(
      await authService.apiUrl(path),
      {
        method: body ? "POST" : "GET",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        ...(body && { body: JSON.stringify(body) }),
      },
    );

    if (!response.ok) {
      throw new Error(`${path} answered ${String(response.status)}`);
    }

    return (await response.json()) as T;
  }
}
