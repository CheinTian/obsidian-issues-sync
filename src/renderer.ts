import type { SyncIssue } from "./types";
import { moment } from "obsidian";

/**
 * Convert a SyncIssue to a Markdown string with YAML frontmatter.
 */
export function renderIssueMarkdown(issue: SyncIssue): string {
  const fm = buildFrontmatter(issue);
  const body = buildBody(issue);
  return `${fm}\n${body}`;
}

/**
 * Build filename from issue title.
 * Preserves Chinese and other unicode characters.
 * Sanitizes filesystem-unsafe characters only.
 */
export function issueFilename(issue: SyncIssue): string {
  const sanitized = sanitizeFilename(issue.title);
  if (!sanitized) {
    return `${issue.number}-issue.md`;
  }
  return `${sanitized}.md`;
}

/**
 * For group sync: returns project subfolder path.
 * e.g. "my-group/my-project"
 * For direct project sync: returns just the project name.
 */
export function issueSubfolder(issue: SyncIssue): string {
  return issue.projectPath;
}

/**
 * Extract all image and attachment URLs from issue body and comments.
 * Handles GitLab/GitHub specific URL patterns.
 */
export function extractAttachmentUrls(issue: SyncIssue): string[] {
  const urls = new Set<string>();
  const allContent = [issue.body, ...issue.comments.map(c => c.body)].join("\n");

  // Markdown images: ![alt](url)
  const mdImgRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
  let match;
  while ((match = mdImgRegex.exec(allContent)) !== null) {
    urls.add(match[1]);
  }

  // HTML images: <img src="url">
  const htmlImgRegex = /<img[^>]+src=["']([^"']+)["']/gi;
  while ((match = htmlImgRegex.exec(allContent)) !== null) {
    urls.add(match[1]);
  }

  // Markdown links to attachments: [text](url) - catch all links that look like files
  const mdLinkRegex = /\[([^\]]*)\]\(([^)]+)\)/g;
  while ((match = mdLinkRegex.exec(allContent)) !== null) {
    const url = match[2];
    // Only include if it looks like a file (has extension) or is an upload
    if (/\.\w{2,5}($|\?)/.test(url) || /\/uploads\//.test(url) || /\/attachments\//.test(url)) {
      // Exclude regular web links (keep only uploads/attachments/file links)
      if (/\/uploads\//.test(url) || /\/attachments\//.test(url) || /\/files\//.test(url)) {
        urls.add(url);
      }
    }
  }

  // GitLab upload pattern: /uploads/<hash>/<filename>
  const uploadRegex = /\/uploads\/[a-f0-9]+\/[^\s)"']+/g;
  while ((match = uploadRegex.exec(allContent)) !== null) {
    urls.add(match[0]);
  }

  return Array.from(urls);
}

/**
 * Get a safe local filename from a URL.
 */
export function attachmentFilename(url: string, index: number): string {
  try {
    // For URLs with path segments
    const urlObj = new URL(url.startsWith("http") ? url : `https://placeholder.com${url}`);
    const pathParts = urlObj.pathname.split("/");
    const lastPart = pathParts[pathParts.length - 1];
    if (lastPart && lastPart.includes(".")) {
      // Decode URL-encoded characters (important for Chinese filenames)
      return decodeURIComponent(lastPart).replace(/[\/\\:*?"<>|]/g, "_");
    }
  } catch {
    // not a valid URL, use index
  }
  // Try to extract filename from raw URL
  const parts = url.split("/");
  const last = parts[parts.length - 1].split("?")[0];
  if (last && last.includes(".")) {
    return decodeURIComponent(last).replace(/[\/\\:*?"<>|]/g, "_");
  }
  return `attachment-${index}`;
}

/* ── Internal ── */

function buildFrontmatter(issue: SyncIssue): string {
  const tags = issue.labels.map((l) => `  - "${l}"`).join("\n");
  const created = formatDate(issue.createdAt);
  const updated = formatDate(issue.updatedAt);

  let fm = `---
title: "${escapeYaml(issue.title)}"
number: ${issue.number}
state: "${issue.state}"
author: "${issue.author}"
platform: "${issue.platform}"
project: "${issue.projectPath}"
created: "${created}"
updated: "${updated}"
url: "${issue.url}"
labels:
${tags || "  []"}
---`;
  return fm;
}

function buildBody(issue: SyncIssue): string {
  const lines: string[] = [];

  lines.push(`# #${issue.number} – ${issue.title}`);
  lines.push("");
  lines.push(`| Field | Value |`);
  lines.push(`|-------|-------|`);
  lines.push(`| **State** | \`${issue.state}\` |`);
  lines.push(`| **Author** | @${issue.author} |`);
  lines.push(`| **Created** | ${formatDate(issue.createdAt)} |`);
  lines.push(`| **Updated** | ${formatDate(issue.updatedAt)} |`);
  lines.push(`| **Platform** | ${issue.platform} |`);
  lines.push(`| **Project** | ${issue.projectPath} |`);
  if (issue.labels.length > 0) {
    lines.push(`| **Labels** | ${issue.labels.join(", ")} |`);
  }
  lines.push(`| **Link** | [View on ${issue.platform === "github" ? "GitHub" : "GitLab"}](${issue.url}) |`);
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## Description");
  lines.push("");
  lines.push(issue.body || "_No description provided._");
  lines.push("");

  if (issue.comments.length > 0) {
    lines.push("---");
    lines.push("");
    lines.push(`## Comments (${issue.comments.length})`);
    lines.push("");
    issue.comments.forEach((c) => {
      lines.push(`### @${c.author} – ${formatDate(c.createdAt)}`);
      lines.push("");
      lines.push(c.body);
      lines.push("");
    });
  }

  return lines.join("\n");
}

function formatDate(iso: string): string {
  if (!iso) return "";
  return moment(iso).format("YYYY-MM-DD HH:mm");
}

function escapeYaml(s: string): string {
  return s.replace(/"/g, '\\"');
}

/**
 * Sanitize filename: remove only filesystem-unsafe characters.
 * Preserves Chinese, Japanese, Korean and other unicode characters.
 */
function sanitizeFilename(s: string): string {
  return s
    // Remove characters that are invalid in filenames on most OS
    .replace(/[\/\\:*?"<>|]/g, "")
    // Replace multiple spaces with single space
    .replace(/\s+/g, " ")
    // Trim
    .trim()
    // Limit length (keeping in mind UTF-8 bytes)
    .substring(0, 200);
}
