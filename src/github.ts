import { requestUrl, RequestUrlResponse } from "obsidian";
import type { GitHubRepoConfig, SyncIssue, SyncComment, IssueSyncSettings } from "./types";

const API = "https://api.github.com";

async function ghFetch<T>(
  path: string,
  token: string,
  params?: Record<string, string>
): Promise<T> {
  const url = new URL(`${API}${path}`);
  if (params) {
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  }
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const resp: RequestUrlResponse = await requestUrl({
    url: url.toString(),
    method: "GET",
    headers,
  });
  return resp.json as T;
}

interface GhIssue {
  number: number;
  title: string;
  state: string;
  user: { login: string };
  created_at: string;
  updated_at: string;
  labels: { name: string }[];
  body: string | null;
  html_url: string;
  comments: number;
}

interface GhComment {
  user: { login: string };
  created_at: string;
  body: string;
}

/**
 * Fetch all issues for a single GitHub repo, including comments.
 * Handles pagination (100 per page).
 */
export async function fetchGitHubIssues(
  repo: GitHubRepoConfig,
  settings: IssueSyncSettings,
  since?: string
): Promise<SyncIssue[]> {
  const issues: SyncIssue[] = [];
  let page = 1;
  const perPage = "100";

  while (true) {
    const params: Record<string, string> = {
      state: "all",
      per_page: perPage,
      page: String(page),
      sort: "updated",
      direction: "desc",
    };
    if (repo.label) params.labels = repo.label;
    if (since) params.since = since;

    const batch = await ghFetch<GhIssue[]>(
      `/repos/${repo.owner}/${repo.repo}/issues`,
      settings.githubToken,
      params
    );

    if (!batch || batch.length === 0) break;

    for (const issue of batch) {
      // Skip pull requests (they also appear in /issues)
      if ((issue as any).pull_request) continue;

      // If incremental and issue not updated since `since`, skip
      if (since && issue.updated_at <= since) continue;

      // Fetch comments if any
      let comments: SyncComment[] = [];
      if (issue.comments > 0) {
        comments = await fetchGitHubComments(
          repo.owner,
          repo.repo,
          issue.number,
          settings.githubToken
        );
      }

      issues.push({
        platform: "github",
        projectPath: `${repo.owner}/${repo.repo}`,
        number: issue.number,
        title: issue.title,
        state: issue.state,
        author: issue.user.login,
        createdAt: issue.created_at,
        updatedAt: issue.updated_at,
        labels: issue.labels.map((l) => l.name),
        body: issue.body || "",
        url: issue.html_url,
        comments,
      });
    }

    if (batch.length < parseInt(perPage)) break;
    page++;
  }

  return issues;
}

async function fetchGitHubComments(
  owner: string,
  repo: string,
  issueNumber: number,
  token: string
): Promise<SyncComment[]> {
  const comments: SyncComment[] = [];
  let page = 1;

  while (true) {
    const batch = await ghFetch<GhComment[]>(
      `/repos/${owner}/${repo}/issues/${issueNumber}/comments`,
      token,
      { per_page: "100", page: String(page) }
    );
    if (!batch || batch.length === 0) break;

    for (const c of batch) {
      comments.push({
        author: c.user.login,
        createdAt: c.created_at,
        body: c.body,
      });
    }
    if (batch.length < 100) break;
    page++;
  }
  return comments;
}
