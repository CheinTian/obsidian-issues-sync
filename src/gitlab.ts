import { requestUrl, RequestUrlResponse } from "obsidian";
import type { GitLabScopeConfig, SyncIssue, SyncComment, IssueSyncSettings } from "./types";

async function glFetch<T>(
  baseUrl: string,
  path: string,
  token: string,
  params?: Record<string, string>
): Promise<{ data: T; totalPages: number | null }> {
  const url = new URL(`${baseUrl}/api/v4${path}`);
  if (params) {
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  }

  const urlStr = url.toString();
  console.log(`[Issues Sync] GitLab API: GET ${urlStr}`);

  const resp: RequestUrlResponse = await requestUrl({
    url: urlStr,
    method: "GET",
    headers: {
      "PRIVATE-TOKEN": token,
      Accept: "application/json",
    },
  });

  console.log(`[Issues Sync] Response status: ${resp.status}`);
  
  // Log full response for debugging
  const respText = resp.text || "";
  console.log(`[Issues Sync] Raw response length: ${respText.length} chars`);
  console.log(`[Issues Sync] Raw response (first 2000): ${respText.substring(0, 2000)}`);
  
  // Try to parse JSON
  let jsonData: any;
  try {
    jsonData = resp.json;
    console.log(`[Issues Sync] Parsed JSON type:`, typeof jsonData);
    if (Array.isArray(jsonData)) {
      console.log(`[Issues Sync] Response is array with ${jsonData.length} items`);
      if (jsonData.length > 0) {
        console.log(`[Issues Sync] First item keys:`, Object.keys(jsonData[0]));
        console.log(`[Issues Sync] First item:`, JSON.stringify(jsonData[0]).substring(0, 500));
      }
    } else if (jsonData && typeof jsonData === "object") {
      console.log(`[Issues Sync] Response is object with keys:`, Object.keys(jsonData));
      if (jsonData.message) {
        console.log(`[Issues Sync] Error message:`, jsonData.message);
      }
    }
  } catch (e) {
    console.error(`[Issues Sync] JSON parse error:`, e);
    throw new Error(`Failed to parse GitLab response: ${respText.substring(0, 200)}`);
  }

  // Check for error responses
  if (resp.status >= 400) {
    throw new Error(`GitLab API error ${resp.status}: ${respText.substring(0, 200)}`);
  }

  // Parse pagination from Link header (if present)
  let totalPages: number | null = null;
  const linkHeader = resp.headers?.["link"] || resp.headers?.["Link"] || "";
  if (linkHeader) {
    console.log(`[Issues Sync] Link header:`, linkHeader);
    const match = linkHeader.match(/[?&]page=(\d+)[^>]*>; rel="last"/);
    if (match) totalPages = parseInt(match[1], 10);
  }

  return { data: jsonData as T, totalPages };
}

interface GlIssue {
  iid: number;
  title: string;
  state: string;
  author: { username: string };
  created_at: string;
  updated_at: string;
  labels: string[];
  description: string | null;
  web_url: string;
  project_id: number;
}

interface GlNote {
  author: { username: string };
  created_at: string;
  body: string;
  system: boolean;
}

interface GlProject {
  id: number;
  path_with_namespace: string;
}

/* ── Public API ── */

/**
 * Fetch issues for a single GitLab project.
 */
export async function fetchGitLabProjectIssues(
  projectId: number,
  settings: IssueSyncSettings,
  since?: string
): Promise<SyncIssue[]> {
  console.log(`[Issues Sync] ====== Fetching issues for project #${projectId} ======`);
  console.log(`[Issues Sync] Settings: url=${settings.gitlabUrl}, since=${since || "none"}`);
  return fetchProjectIssuesPaginated(projectId, settings, since);
}

/**
 * Fetch issues for all projects in a GitLab group (recursive).
 */
export async function fetchGitLabGroupIssues(
  groupId: number,
  settings: IssueSyncSettings,
  since?: string
): Promise<SyncIssue[]> {
  console.log(`[Issues Sync] ====== Listing projects in group #${groupId} ======`);
  const projects = await listGroupProjects(settings.gitlabUrl, groupId, settings.gitlabToken);
  console.log(`[Issues Sync] Found ${projects.length} projects in group #${groupId}`);
  if (projects.length === 0) {
    console.warn(`[Issues Sync] No projects found in group #${groupId}. Check if group ID is correct and token has access.`);
  }
  const allIssues: SyncIssue[] = [];
  for (const proj of projects) {
    const issues = await fetchProjectIssuesPaginated(proj.id, settings, since, proj.path_with_namespace);
    allIssues.push(...issues);
  }
  return allIssues;
}

/**
 * Fetch issues from ALL accessible projects on the GitLab instance.
 */
export async function fetchGitLabInstanceIssues(
  settings: IssueSyncSettings,
  since?: string
): Promise<SyncIssue[]> {
  console.log(`[Issues Sync] ====== Listing all accessible projects ======`);
  const projects = await listAllProjects(settings.gitlabUrl, settings.gitlabToken);
  console.log(`[Issues Sync] Found ${projects.length} accessible projects`);
  if (projects.length === 0) {
    console.warn(`[Issues Sync] No accessible projects found. Check token permissions.`);
  }
  const allIssues: SyncIssue[] = [];
  for (const proj of projects) {
    const issues = await fetchProjectIssuesPaginated(proj.id, settings, since, proj.path_with_namespace);
    allIssues.push(...issues);
  }
  return allIssues;
}

/**
 * Entry point used by main.ts – dispatches by scope type.
 */
export async function fetchGitLabIssues(
  scope: GitLabScopeConfig,
  settings: IssueSyncSettings,
  since?: string
): Promise<SyncIssue[]> {
  console.log(`[Issues Sync] GitLab sync: scope=${scope.scopeType}, id=${scope.id}, outputDir=${scope.outputDir}`);
  switch (scope.scopeType) {
    case "project":
      return fetchGitLabProjectIssues(scope.id!, settings, since);
    case "group":
      return fetchGitLabGroupIssues(scope.id!, settings, since);
    case "instance":
      return fetchGitLabInstanceIssues(settings, since);
  }
}

/* ── Internal helpers ── */

async function fetchProjectIssuesPaginated(
  projectId: number,
  settings: IssueSyncSettings,
  since?: string,
  projectPath?: string
): Promise<SyncIssue[]> {
  const issues: SyncIssue[] = [];
  let page = 1;
  const perPage = "20"; // Use smaller page for debugging

  // Resolve project path if not provided
  if (!projectPath) {
    try {
      console.log(`[Issues Sync] Resolving project #${projectId} path...`);
      const { data } = await glFetch<GlProject>(
        settings.gitlabUrl,
        `/projects/${projectId}`,
        settings.gitlabToken
      );
      projectPath = data.path_with_namespace;
      console.log(`[Issues Sync] Project path: ${projectPath}`);
    } catch (e) {
      console.error(`[Issues Sync] Failed to resolve project #${projectId}:`, e);
      projectPath = `project/${projectId}`;
    }
  }

  console.log(`[Issues Sync] Fetching issues for ${projectPath} (project ID: ${projectId})...`);

  while (true) {
    const params: Record<string, string> = {
      state: "all",
      per_page: perPage,
      page: String(page),
      order_by: "updated_at",
      sort: "desc",
    };
    if (since) params.updated_after = since;

    console.log(`[Issues Sync] Fetching page ${page} with params:`, params);
    
    let batch: GlIssue[];
    try {
      const { data } = await glFetch<GlIssue[]>(
        settings.gitlabUrl,
        `/projects/${projectId}/issues`,
        settings.gitlabToken,
        params
      );
      batch = data;
      console.log(`[Issues Sync] Page ${page} response:`, batch ? `${batch.length} items` : 'null/undefined');
    } catch (e) {
      console.error(`[Issues Sync] ERROR fetching issues for project #${projectId}:`, e);
      console.error(`[Issues Sync] Error details:`, e.message, e.stack);
      break;
    }

    if (!batch) {
      console.warn(`[Issues Sync] Got null/undefined response for project #${projectId}`);
      break;
    }
    
    if (batch.length === 0) {
      console.log(`[Issues Sync] No more issues found for ${projectPath} (page ${page})`);
      break;
    }

    console.log(`[Issues Sync] Processing ${batch.length} issues from ${projectPath} (page ${page})`);

    for (const issue of batch) {
      console.log(`[Issues Sync] Processing issue #${issue.iid}: "${issue.title}" by ${issue.author?.username || 'unknown'}`);
      
      // Fetch comments (notes), excluding system notes
      let comments: SyncComment[] = [];
      try {
        comments = await fetchIssueNotes(
          settings.gitlabUrl,
          projectId,
          issue.iid,
          settings.gitlabToken
        );
        console.log(`[Issues Sync] Issue #${issue.iid} has ${comments.length} comments`);
      } catch (e) {
        console.error(`[Issues Sync] Failed to fetch comments for issue #${issue.iid}:`, e);
      }

      issues.push({
        platform: "gitlab",
        projectPath: projectPath!,
        number: issue.iid,
        title: issue.title,
        state: issue.state,
        author: issue.author?.username || "unknown",
        createdAt: issue.created_at,
        updatedAt: issue.updated_at,
        labels: issue.labels || [],
        body: issue.description || "",
        url: issue.web_url,
        comments,
      });
    }

    if (batch.length < parseInt(perPage)) {
      console.log(`[Issues Sync] Reached end of issues for ${projectPath} (${batch.length} < ${perPage})`);
      break;
    }
    page++;
  }

  console.log(`[Issues Sync] ====== Total: ${issues.length} issues from ${projectPath} ======`);
  return issues;
}

async function fetchIssueNotes(
  baseUrl: string,
  projectId: number,
  issueIid: number,
  token: string
): Promise<SyncComment[]> {
  const comments: SyncComment[] = [];
  let page = 1;

  while (true) {
    const { data: batch } = await glFetch<GlNote[]>(
      baseUrl,
      `/projects/${projectId}/issues/${issueIid}/notes`,
      token,
      { per_page: "100", page: String(page), sort: "asc" }
    );
    if (!batch || batch.length === 0) break;

    for (const note of batch) {
      if (note.system) continue; // skip system-generated notes
      comments.push({
        author: note.author?.username || "unknown",
        createdAt: note.created_at,
        body: note.body,
      });
    }
    if (batch.length < 100) break;
    page++;
  }
  return comments;
}

async function listGroupProjects(
  baseUrl: string,
  groupId: number,
  token: string
): Promise<GlProject[]> {
  const projects: GlProject[] = [];
  let page = 1;

  console.log(`[Issues Sync] Listing projects for group #${groupId}...`);

  while (true) {
    try {
      const { data: batch } = await glFetch<GlProject[]>(
        baseUrl,
        `/groups/${groupId}/projects`,
        token,
        { per_page: "100", page: String(page), include_subgroups: "true" }
      );
      if (!batch || batch.length === 0) break;
      projects.push(...batch);
      console.log(`[Issues Sync] Group projects page ${page}: ${batch.length} projects`);
      if (batch.length < 100) break;
      page++;
    } catch (e) {
      console.error(`[Issues Sync] Failed to list group projects (page ${page}):`, e);
      break;
    }
  }
  
  console.log(`[Issues Sync] Total projects in group #${groupId}: ${projects.length}`);
  return projects;
}

async function listAllProjects(
  baseUrl: string,
  token: string
): Promise<GlProject[]> {
  const projects: GlProject[] = [];
  let page = 1;

  console.log(`[Issues Sync] Listing all accessible projects...`);

  while (true) {
    try {
      const { data: batch } = await glFetch<GlProject[]>(
        baseUrl,
        "/projects",
        token,
        {
          per_page: "100",
          page: String(page),
          membership: "true",
          order_by: "last_activity_at",
          sort: "desc",
        }
      );
      if (!batch || batch.length === 0) break;
      projects.push(...batch);
      console.log(`[Issues Sync] All projects page ${page}: ${batch.length} projects`);
      if (batch.length < 100) break;
      page++;
    } catch (e) {
      console.error(`[Issues Sync] Failed to list all projects (page ${page}):`, e);
      break;
    }
  }
  
  console.log(`[Issues Sync] Total accessible projects: ${projects.length}`);
  return projects;
}
