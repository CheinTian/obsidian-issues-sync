import { requestUrl, TFile, Vault } from "obsidian";
import type { SyncIssue, IssueSyncSettings } from "./types";
import { extractAttachmentUrls, attachmentFilename } from "./renderer";

export async function downloadAttachmentsAndRewrite(
  issue: SyncIssue,
  vault: Vault,
  assetsDir: string,
  issueFilePath: string,
  settings: IssueSyncSettings
): Promise<{ body: string; comments: { author: string; createdAt: string; body: string }[]; downloaded: number }> {
  const urls = extractAttachmentUrls(issue);
  if (urls.length === 0) return { body: issue.body, comments: issue.comments, downloaded: 0 };

  console.log(`[Issues Sync] Found ${urls.length} attachments in issue #${issue.number}`);

  const urlToLocal = new Map<string, string>();
  let downloadCount = 0;

  for (let i = 0; i < urls.length; i++) {
    const rawUrl = urls[i];
    const filename = attachmentFilename(rawUrl, i);
    const localPath = `${assetsDir}/${filename}`;
    const absoluteUrl = resolveUrl(rawUrl, issue);

    try {
      console.log(`[Issues Sync] [${i+1}/${urls.length}] ${absoluteUrl}`);
      const success = await downloadFile(absoluteUrl, vault, localPath, settings);
      if (success) {
        urlToLocal.set(rawUrl, `assets/${filename}`);
        downloadCount++;
        console.log(`[Issues Sync] ✓ ${filename}`);
      }
    } catch (e) {
      console.error(`[Issues Sync] ✗ ${absoluteUrl}`, e);
    }
  }

  return {
    body: rewriteUrls(issue.body, urlToLocal),
    comments: issue.comments.map(c => ({ ...c, body: rewriteUrls(c.body, urlToLocal) })),
    downloaded: downloadCount
  };
}

function resolveUrl(url: string, issue: SyncIssue): string {
  if (url.startsWith("http://") || url.startsWith("https://")) return url;

  if (url.startsWith("/uploads/") || url.startsWith("/-/uploads/")) {
    try {
      const host = new URL(issue.url).origin;
      return `${host}/${issue.projectPath}${url.replace(/^\/-\//, "/")}`;
    } catch {}
  }

  if (url.startsWith("/assets/") || url.startsWith("/files/")) {
    try { return `${new URL(issue.url).origin}${url}`; } catch { return `https://github.com${url}`; }
  }

  try { return issue.url.substring(0, issue.url.lastIndexOf("/")) + "/" + url; } catch { return url; }
}

/**
 * Download file. For GitLab, tries: cookies → private_token header → private_token query → access_token query
 */
async function downloadFile(url: string, vault: Vault, localPath: string, settings: IssueSyncSettings): Promise<boolean> {
  const dir = localPath.substring(0, localPath.lastIndexOf("/"));
  await ensureFolder(vault, dir);

  const isGitLab = settings.gitlabUrl && url.includes(settings.gitlabUrl.replace(/^https?:\/\//, ""));
  const isGitHub = url.includes("github") || url.includes("githubusercontent");

  // Build list of auth strategies to try
  const strategies: Array<{ name: string; headers: Record<string, string>; urlOverride?: string }> = [];

  if (isGitLab) {
    // Strategy 1: Cookies (most reliable for file downloads)
    if (settings.gitlabCookies) {
      strategies.push({
        name: "cookies",
        headers: { Cookie: settings.gitlabCookies, Referer: settings.gitlabUrl + "/" }
      });
    }

    // Strategy 2: PRIVATE-TOKEN header
    if (settings.gitlabToken) {
      strategies.push({
        name: "PRIVATE-TOKEN header",
        headers: { "PRIVATE-TOKEN": settings.gitlabToken }
      });

      // Strategy 3: ?private_token= query
      const sep = url.includes("?") ? "&" : "?";
      strategies.push({
        name: "?private_token= query",
        headers: {},
        urlOverride: `${url}${sep}private_token=${settings.gitlabToken}`
      });

      // Strategy 4: ?access_token= query
      strategies.push({
        name: "?access_token= query",
        headers: {},
        urlOverride: `${url}${sep}access_token=${settings.gitlabToken}`
      });
    }
  } else if (isGitHub && settings.githubToken) {
    strategies.push({ name: "Bearer token", headers: { Authorization: `Bearer ${settings.githubToken}` } });
  }

  // Always try no-auth as last resort
  strategies.push({ name: "no auth", headers: {} });

  for (const strategy of strategies) {
    const targetUrl = strategy.urlOverride || url;
    console.log(`[Issues Sync] Trying: ${strategy.name}`);

    const result = await tryDownload(targetUrl, strategy.headers);
    if (result.success) {
      console.log(`[Issues Sync] Success with ${strategy.name}! type=${result.contentType}, size=${result.buffer.byteLength}`);
      await saveFile(vault, localPath, result.buffer);
      return true;
    }
  }

  console.error(`[Issues Sync] All strategies failed for: ${url}`);
  return false;
}

async function tryDownload(url: string, headers: Record<string, string>): Promise<{ success: boolean; contentType: string; buffer: ArrayBuffer }> {
  try {
    const resp = await requestUrl({ url, method: "GET", headers });
    const contentType = (resp.headers?.["content-type"] || resp.headers?.["Content-Type"] || "").toLowerCase();
    const size = resp.arrayBuffer?.byteLength || 0;

    if (resp.status >= 400) return { success: false, contentType, buffer: new ArrayBuffer(0) };

    // HTML = login page or error
    if (contentType.includes("text/html") && size > 500) {
      return { success: false, contentType, buffer: new ArrayBuffer(0) };
    }

    // Binary content = success
    if (!contentType.includes("text/") || contentType.includes("text/xml")) {
      return { success: true, contentType, buffer: resp.arrayBuffer };
    }

    // Small text/plain might be valid
    if (contentType.includes("text/plain") || contentType.includes("application/octet-stream")) {
      return { success: true, contentType, buffer: resp.arrayBuffer };
    }

    return { success: false, contentType, buffer: new ArrayBuffer(0) };
  } catch (e) {
    return { success: false, contentType: "", buffer: new ArrayBuffer(0) };
  }
}

async function saveFile(vault: Vault, localPath: string, buffer: ArrayBuffer): Promise<void> {
  const existing = vault.getAbstractFileByPath(localPath);
  if (existing instanceof TFile) {
    await vault.modifyBinary(existing, buffer);
  } else {
    await vault.createBinary(localPath, buffer);
  }
}

function rewriteUrls(content: string, urlToLocal: Map<string, string>): string {
  let result = content;
  result = result.replace(/(!\[[^\]]*\]\()([^)]+)(\))/g, (m, pre, url, suf) => {
    const local = urlToLocal.get(url); return local ? `${pre}${local}${suf}` : m;
  });
  result = result.replace(/(<img[^>]+src=["'])([^"']+)(["'])/gi, (m, pre, url, suf) => {
    const local = urlToLocal.get(url); return local ? `${pre}${local}${suf}` : m;
  });
  result = result.replace(/(\[[^\]]*\]\()([^)]+)(\))/gi, (m, pre, url, suf) => {
    const local = urlToLocal.get(url); return local ? `${pre}${local}${suf}` : m;
  });
  return result;
}

async function ensureFolder(vault: Vault, path: string): Promise<void> {
  const parts = path.split("/");
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!vault.getAbstractFileByPath(current)) await vault.createFolder(current);
  }
}
