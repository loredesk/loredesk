import { useState } from "preact/hooks";
import {
  type BannerStorage,
  dismissOssCloudBanner,
  OSS_CLOUD_URL,
  shouldShowOssCloudBanner,
} from "../lib/oss-cloud-banner.js";

export interface OssCloudBannerProps {
  allowLocalVault?: boolean | undefined;
  authMode: "local" | "token" | "public-read";
  readOnly?: boolean | undefined;
  okfPagesCount?: number | undefined;
  tasksCount?: number | undefined;
  storage?: BannerStorage | null | undefined;
  now?: number | undefined;
}

function getDefaultStorage(): BannerStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function OssCloudBanner({
  allowLocalVault,
  authMode,
  readOnly = false,
  okfPagesCount,
  tasksCount,
  storage,
  now,
}: OssCloudBannerProps) {
  const [dismissed, setDismissed] = useState(false);

  if (dismissed) {
    return null;
  }

  const effectiveStorage = storage !== undefined ? storage : getDefaultStorage();
  const visible = shouldShowOssCloudBanner({
    allowLocalVault,
    authMode,
    readOnly,
    okfPagesCount,
    tasksCount,
    storage: effectiveStorage,
    ...(now !== undefined ? { now } : {}),
  });

  if (!visible) {
    return null;
  }

  const handleDismiss = () => {
    setDismissed(true);
    dismissOssCloudBanner(effectiveStorage);
  };

  return (
    <div class="oss-cloud-banner" data-testid="oss-cloud-banner">
      <div class="oss-cloud-banner-header">
        <span class="oss-cloud-banner-title-wrap">
          <span class="oss-cloud-banner-dot" aria-hidden="true" />
          <span class="oss-cloud-banner-title">Loredesk Cloud</span>
        </span>
        <button
          type="button"
          class="oss-cloud-banner-dismiss"
          aria-label="Dismiss Loredesk Cloud banner"
          data-testid="oss-cloud-banner-dismiss"
          onClick={handleDismiss}
        >
          ×
        </button>
      </div>
      <p class="oss-cloud-banner-body">
        Sync this desk across devices and share it with your team &amp; AI agents.
      </p>
      <a
        class="oss-cloud-banner-link"
        href={OSS_CLOUD_URL}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="oss-cloud-banner-link"
      >
        Loredesk Cloud ↗
      </a>
    </div>
  );
}
