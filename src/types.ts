/** Single sync target: GitHub repo or GitLab scope */
export interface GitHubRepoConfig {
  owner: string;
  repo: string;
  label?: string;
  outputDir: string;
}

export type GitLabScopeType = "project" | "group" | "instance";

export interface GitLabScopeConfig {
  scopeType: GitLabScopeType;
  id?: number;
  label?: string;
  outputDir: string;
}

export interface IssueSyncSettings {
  /* ── GitHub ── */
  githubToken: string;
  githubRepos: GitHubRepoConfig[];

  /* ── GitLab ── */
  gitlabUrl: string;
  gitlabToken: string;
  /** Cookies for file/image downloads (from browser DevTools) */
  gitlabCookies: string;
  gitlabScopes: GitLabScopeConfig[];

  /* ── General ── */
  outputFolder: string;
  dateFormat: string;
  incrementalSync: boolean;
  downloadAttachments: boolean;
}

export const DEFAULT_SETTINGS: IssueSyncSettings = {
  githubToken: "",
  githubRepos: [],
  gitlabUrl: "https://gitlab.com",
  gitlabToken: "",
  gitlabCookies: "",
  gitlabScopes: [],
  outputFolder: "issues",
  dateFormat: "YYYY-MM-DD",
  incrementalSync: true,
  downloadAttachments: true,
};

/* ── Normalised issue/comment shapes ── */

export interface SyncComment {
  author: string;
  createdAt: string;
  body: string;
}

export interface SyncIssue {
  platform: "github" | "gitlab";
  projectPath: string;
  number: number;
  title: string;
  state: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  labels: string[];
  body: string;
  url: string;
  comments: SyncComment[];
}
