import { archiveTagPath } from "@src/common/archive";
import { serverFeaturesEnabled } from "@src/common/build-env";
import { messaging } from "@src/common/messaging";
import { acquireTagPage } from "@src/common/services/tag-enrichment";
import { ContentScript } from "../content-script";

const TICK_MS = 15_000;

/**
 * Tells the background that the reader is on AO3, which is when it may
 * archive. The background decides whether archiving is on and due.
 */
export default class ArchiveTicker extends ContentScript {
  getEnabled(): boolean {
    return serverFeaturesEnabled && this.settings.connectToServer;
  }

  async onPostProcess(): Promise<void> {
    const tick = () => {
      if (document.visibilityState === "visible") {
        this.tick().catch((error: unknown) => {
          this.logger.error("Archive tick failed:", error);
        });
      }
    };

    setInterval(tick, TICK_MS);
    tick();
  }

  private async tick(): Promise<void> {
    const tag = await messaging.sendMessage("archiveTick", undefined);

    if (!tag) {
      return;
    }

    const page = await acquireTagPage(
      new URL(archiveTagPath(tag), window.location.origin).href,
    );
    await messaging.sendMessage("submitArchiveTag", { tag, page });
  }
}
