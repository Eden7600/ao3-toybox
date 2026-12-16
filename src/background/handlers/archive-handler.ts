import {
  archiveTagPath,
  isPageOfDownload,
  toAliasCheckResult,
  type ArchiveDownload,
  type ArchiveOutcome,
  type ArchiveTag,
  type TabDownload,
  type TagPageOutcome,
} from "@src/common/archive";
import { AO3_CANONICAL_DOMAIN } from "@src/common/ao3";
import { Logger } from "@src/common/logger";
import { authService } from "@src/common/services/auth-service";
import { getAllSettings, type Settings } from "@src/common/settings";
import { localExtStorage, sessionExtStorage } from "@webext-core/storage";

const logger = new Logger("BG-Archive");

// One work or tag at a time, at most this often: AO3 allows archiving as long
// as it's gentle.
const INTERVAL_MS = 60_000;
const BACKOFF_MS = 10 * 60_000;
// The server hands a download out again after an hour
const JOB_MAX_AGE_MS = 55 * 60_000;
// Persisted, because the browser stops an idle background worker
const NEXT_AT_KEY = "archiveNextAt";
const JOB_KEY = "archiveJob";

const CHECK_NEEDED_TITLE =
  "AO3 wants to check you're human: open the AO3 tab that archiving left in the background";

type Job = {
  tabId: number;
  startedAt: number;
  serverUrl: string; // Where the download came from, and the only place it may go
  download: ArchiveDownload;
};

/** Whether the reader still wants a download and the server still expects it. */
function isWanted(job: Job, settings: Settings): boolean {
  return (
    settings.connectToServer &&
    settings.archiveDownloads &&
    settings.serverUrl === job.serverUrl &&
    Date.now() - job.startedAt < JOB_MAX_AGE_MS
  );
}

// Only firefox-webext-browser is in the tsconfig type roots (see
// tag-enrichment-handler); both browsers have the same promise-based APIs.
declare const chrome: Pick<
  typeof browser,
  "action" | "declarativeNetRequest" | "tabs"
>;

const api = () => (typeof browser === "undefined" ? chrome : browser);

async function showCheckNeeded(needed: boolean): Promise<void> {
  await api().action.setBadgeText({ text: needed ? "!" : "" });
  await api().action.setTitle({
    title: needed ? CHECK_NEEDED_TITLE : "AO3 Toybox",
  });
}

/**
 * AO3 redirects a work's download link to its download host, which doesn't
 * let AO3's own pages read the file. Allow that, for AO3's pages only.
 */
async function allowReadingDownloads(): Promise<void> {
  const header = (name: string, value: string) => ({
    header: name,
    operation: "set" as const,
    value,
  });

  await api().declarativeNetRequest.updateSessionRules({
    removeRuleIds: [1],
    addRules: [
      {
        id: 1,
        condition: {
          requestDomains: [`download.${AO3_CANONICAL_DOMAIN}`],
          initiatorDomains: [AO3_CANONICAL_DOMAIN],
          resourceTypes: ["xmlhttprequest"],
        },
        action: {
          type: "modifyHeaders",
          responseHeaders: [
            header(
              "access-control-allow-origin",
              `https://${AO3_CANONICAL_DOMAIN}`,
            ),
            header("access-control-allow-credentials", "true"),
            header(
              "access-control-expose-headers",
              "content-disposition, cf-mitigated, retry-after",
            ),
          ],
        },
      },
    ],
  });
}

/**
 * Fetches what the connected server wants archived: pending EPUB downloads
 * first, then tag checks. Driven by ticks from a visible AO3 tab, so it only
 * starts something while the reader is on AO3.
 *
 * A download opens the work's page in a background tab, where the
 * archive-download content script follows AO3's own EPUB link and reports
 * back. If AO3 wants a human check, the tab stays open for the reader to pass
 * it, and the script carries on from there.
 */
export class ArchiveHandler {
  private busy = false;

  constructor() {
    api().tabs.onRemoved.addListener((tabId) => {
      void this.tabClosed(tabId);
    });
  }

  /** Starts what is due; a returned tag is for the calling tab to fetch. */
  async tick(): Promise<ArchiveTag | null> {
    if (this.busy) {
      return null;
    }

    this.busy = true;

    try {
      const settings = await getAllSettings();
      const nextAt = Number(await localExtStorage.getItem(NEXT_AT_KEY));

      if (
        (await this.jobInProgress(settings)) ||
        !settings.connectToServer ||
        Date.now() < nextAt
      ) {
        return null;
      }

      if (settings.archiveDownloads) {
        await this.pause(INTERVAL_MS);

        if (await this.startDownload(settings)) {
          return null;
        }
      }

      if (!settings.archiveTagChecks) {
        return null;
      }

      await this.pause(INTERVAL_MS);
      const { tag } = await authService.apiCall<{ tag: ArchiveTag | null }>(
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
      await authService.apiCall(`${endpoint}/alias-check-failure`, "POST", {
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

    await authService.apiCall(`${endpoint}/alias-check-result`, "POST", {
      ...result,
      lock_owner: tag.lock_owner,
    });
  }

  /**
   * The download a tab was opened for, if any. Asked again before every
   * transfer, because a check can keep a tab waiting for a long time.
   */
  async downloadFor(
    tabId: number | undefined,
    page: { url: string; redirected: boolean },
  ): Promise<TabDownload> {
    const job = await this.getJob();

    if (!job || job.tabId !== tabId) {
      return null;
    }

    // AO3 sends hidden works to its login or home page. Anything else is the
    // reader using the tab for something else: it's theirs now.
    const sentAway =
      page.redirected &&
      ["/", "/users/login"].includes(new URL(page.url).pathname);

    if (!isPageOfDownload(page.url, job.download) && !sentAway) {
      await this.forget();
      await this.pause(BACKOFF_MS);

      return null;
    }

    if (!isWanted(job, await getAllSettings())) {
      await this.forget();
      await api().tabs.remove(job.tabId);

      return "cancelled";
    }

    return job.download;
  }

  /** What became of the download in a tab. */
  async finish(
    tabId: number | undefined,
    outcome: ArchiveOutcome,
  ): Promise<void> {
    const job = await this.getJob();

    if (!job || job.tabId !== tabId) {
      return;
    }

    logger.log(`Work ${String(job.download.work_id)}: ${outcome.kind}`);
    await showCheckNeeded(outcome.kind === "challenge");

    if (outcome.kind === "challenge") {
      return;
    }

    if (outcome.kind === "wait") {
      await this.pause(Math.max(BACKOFF_MS, outcome.retryAfterMs ?? 0));
    }

    await this.forget();
    await api().tabs.remove(job.tabId);

    if (outcome.kind === "missing" || outcome.kind === "unavailable") {
      await authService.apiCall(
        `/api/fanfic/downloads/${encodeURIComponent(job.download.id)}/failure`,
        "POST",
        {
          reason: outcome.reason,
          deleted_from_ao3: outcome.kind === "missing",
        },
      );
    }
  }

  /** Returns false when the server has nothing to download. */
  private async startDownload(settings: Settings): Promise<boolean> {
    const { download } = await authService.apiCall<{
      download: ArchiveDownload | null;
    }>("/api/fanfic/downloads/next?via=extension");

    if (!download) {
      return false;
    }

    await allowReadingDownloads();
    // Opened blank first, so the job is stored before the page asks for it
    const tab = await api().tabs.create({ url: "about:blank", active: false });

    if (tab.id === undefined) {
      return true;
    }

    await sessionExtStorage.setItem(JOB_KEY, {
      tabId: tab.id,
      startedAt: Date.now(),
      serverUrl: settings.serverUrl,
      download,
    } satisfies Job);
    await api().tabs.update(tab.id, {
      url: `https://${AO3_CANONICAL_DOMAIN}/works/${encodeURIComponent(String(download.work_id))}?view_adult=true`,
    });

    return true;
  }

  private async jobInProgress(settings: Settings): Promise<boolean> {
    const job = await this.getJob();

    if (!job) {
      return false;
    }

    const tab = await api()
      .tabs.get(job.tabId)
      .catch(() => null);
    // Never close a tab that the reader has since used for something else
    const ours =
      tab !== null &&
      (tab.status === "loading" || isPageOfDownload(tab.url, job.download));

    if (ours && isWanted(job, settings)) {
      return true;
    }

    await this.forget();

    if (ours) {
      await api().tabs.remove(job.tabId);
    }

    return false;
  }

  /** The reader closed the tab: leave them alone for a while. */
  private async tabClosed(tabId: number): Promise<void> {
    if ((await this.getJob())?.tabId === tabId) {
      await this.forget();
      await this.pause(BACKOFF_MS);
    }
  }

  // Session storage: tab ids mean nothing after a browser restart
  private async getJob(): Promise<Job | null> {
    return (await sessionExtStorage.getItem(JOB_KEY)) as Job | null;
  }

  /** Before closing the tab, so that isn't taken for the reader doing it. */
  private async forget(): Promise<void> {
    await sessionExtStorage.removeItem(JOB_KEY);
    await showCheckNeeded(false);
  }

  private async pause(ms: number): Promise<void> {
    await localExtStorage.setItem(NEXT_AT_KEY, Date.now() + ms);
  }
}
