import {
  classifyDownloadResponse,
  isPageOfDownload,
  retryAfterMs,
  type ArchiveDownload,
  type ArchiveOutcome,
  type TabDownload,
} from "@src/common/archive";
import { Logger } from "@src/common/logger";
import { messaging } from "@src/common/messaging";
import { authService } from "@src/common/services/auth-service";

const logger = new Logger("CTS-ArchiveDownload");

// While the reader looks at a check on the download itself, see if it passed
const CHECK_POLL_MS = 10_000;

const report = async (outcome: ArchiveOutcome) =>
  messaging.sendMessage("archiveOutcome", outcome);

const navigationEntry = () =>
  performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;

/** The download this tab was opened for, while it's still wanted. */
export async function getTabDownload(): Promise<TabDownload> {
  return messaging.sendMessage("archiveDownloadForTab", {
    url: window.location.href,
    redirected: navigationEntry().redirectCount > 0,
  });
}

async function isStillWanted(download: ArchiveDownload): Promise<boolean> {
  const current = await getTabDownload();

  return current !== "cancelled" && current?.id === download.id;
}

/**
 * Runs instead of the other content scripts in the background tab that
 * archiving opened, on the work's page and on any human check in its way.
 */
export async function runArchiveDownload(
  download: ArchiveDownload,
): Promise<void> {
  try {
    if (window.location.pathname.startsWith("/downloads/")) {
      await waitForDownloadCheck(download);
    } else {
      await downloadFromWorkPage(download);
    }
  } catch (error) {
    logger.error("Archive download failed:", error);
    await report({ kind: "wait" });
  }
}

async function downloadFromWorkPage(download: ArchiveDownload): Promise<void> {
  const navigation = navigationEntry();

  // The check replaces the page; once the reader passes it, the work's page
  // loads and this runs again.
  if (navigation.responseStatus === 403) {
    await report({ kind: "challenge" });

    return;
  }

  if (navigation.responseStatus === 404) {
    await report({
      kind: "missing",
      reason: "AO3 HTTP 404 for the work's page",
    });

    return;
  }

  // Rate limited, down, or a waiting room, which isn't one of AO3's pages
  if (navigation.responseStatus >= 400 || !document.getElementById("main")) {
    await report({ kind: "wait" });

    return;
  }

  // AO3 sometimes offers only HTML; the server makes the EPUB from it
  const link =
    document.querySelector<HTMLAnchorElement>('li.download a[href*=".epub"]') ??
    document.querySelector<HTMLAnchorElement>('li.download a[href*=".html"]');

  if (!link || !isPageOfDownload(link.href, download)) {
    await report({
      kind: "unavailable",
      reason: "AO3 shows no download link (logged out, or a hidden work?)",
    });

    return;
  }

  if ((await fetchFile(link.href, download)) === "challenge") {
    // Show the reader the check for the download itself
    window.location.assign(link.href);
  }
}

/** On the check for the download; nothing loads after it, so look again. */
async function waitForDownloadCheck(download: ArchiveDownload): Promise<void> {
  await report({ kind: "challenge" });

  let busy = false;
  const timer = setInterval(() => {
    if (busy || document.visibilityState !== "visible") {
      return;
    }

    busy = true;
    fetchFile(window.location.href, download)
      .then((verdict) => {
        if (verdict !== "challenge") {
          clearInterval(timer);
        }
      })
      .catch(async (error: unknown) => {
        logger.error("Archive download failed:", error);
        clearInterval(timer);
        await report({ kind: "wait" });
      })
      .finally(() => {
        busy = false;
      });
  }, CHECK_POLL_MS);
}

/** Fetches and uploads the file, and reports every outcome but a challenge. */
async function fetchFile(url: string, download: ArchiveDownload) {
  if (!(await isStillWanted(download))) {
    return "cancelled";
  }

  const response = await fetch(url, { credentials: "include" });
  const verdict = classifyDownloadResponse(response);

  switch (verdict) {
    case "file":
      await upload(response, download);
      break;
    // The work's own page just loaded, so the work isn't deleted
    case "missing":
      await report({
        kind: "unavailable",
        reason: `AO3 has the work, but its download link answered HTTP ${String(response.status)}`,
      });
      break;
    case "unavailable":
      await report({
        kind: "unavailable",
        reason: "AO3 redirected the download to another page",
      });
      break;
    case "wait":
      await report({
        kind: "wait",
        retryAfterMs: retryAfterMs(response.headers.get("retry-after")),
      });
      break;
    case "challenge":
    default:
      break;
  }

  return verdict;
}

async function upload(
  file: Response,
  download: ArchiveDownload,
): Promise<void> {
  const filename =
    /filename="([^"]+)"/.exec(
      file.headers.get("content-disposition") ?? "",
    )?.[1] ?? String(download.work_id);
  const form = new FormData();
  form.append("file", await file.blob(), filename);
  form.append("filename", filename);

  // Reading the file can take a while
  if (!(await isStillWanted(download))) {
    return;
  }

  const response = await authService.authenticatedFetch(
    await authService.apiUrl(
      `/api/fanfic/downloads/${encodeURIComponent(download.id)}/file`,
    ),
    { method: "POST", headers: { Accept: "application/json" }, body: form },
  );

  if (response.status === 422) {
    await report({
      kind: "unavailable",
      reason: "The server refused the file",
    });
  } else if (response.ok) {
    await report({ kind: "stored" });
  } else {
    throw new Error(`Upload failed: ${String(response.status)}`);
  }
}
