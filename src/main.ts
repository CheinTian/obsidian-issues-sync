import { Plugin, Notice, TFile, moment, requestUrl } from "obsidian";
import { IssueSyncSettingTab } from "./settings";
import { DEFAULT_SETTINGS, IssueSyncSettings } from "./types";
import { fetchGitHubIssues } from "./github";
import { fetchGitLabIssues } from "./gitlab";
import { renderIssueMarkdown, issueFilename, issueSubfolder } from "./renderer";
import { downloadAttachmentsAndRewrite } from "./attachments";
import type { SyncIssue } from "./types";

function targetKey(platform: "github" | "gitlab", identifier: string): string {
  return `isync:${platform}:${identifier}`;
}

export default class IssuesSyncPlugin extends Plugin {
  settings: IssueSyncSettings = DEFAULT_SETTINGS;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addRibbonIcon("sync", "Sync Issues", () => { this.runSync(); });

    this.addCommand({ id: "sync-all", name: "Sync all configured issues", callback: () => this.runSync() });
    this.addCommand({ id: "sync-all-force", name: "Force full sync all", callback: () => this.runSync(undefined, true) });
    this.addCommand({ id: "sync-github", name: "Sync GitHub issues only", callback: () => this.runSync("github") });
    this.addCommand({ id: "sync-github-force", name: "Force full sync GitHub", callback: () => this.runSync("github", true) });
    this.addCommand({ id: "sync-gitlab", name: "Sync GitLab issues only", callback: () => this.runSync("gitlab") });
    this.addCommand({ id: "sync-gitlab-force", name: "Force full sync GitLab", callback: () => this.runSync("gitlab", true) });
    this.addCommand({ id: "test-gitlab", name: "Test GitLab connection", callback: () => this.testGitLabConnection() });
    this.addCommand({ id: "test-github", name: "Test GitHub connection", callback: () => this.testGitHubConnection() });
    this.addCommand({ id: "test-cookies", name: "Test cookie download", callback: () => this.testCookieDownload() });
    this.addCommand({ id: "reset-all-sync", name: "Reset all sync timestamps", callback: async () => {
      await this.clearAllSyncTimestamps(); new Notice("All sync timestamps cleared.");
    }});

    this.addSettingTab(new IssueSyncSettingTab(this.app, this));
    console.log("[Issues Sync] Plugin loaded");
  }

  onunload(): void {}
  async loadSettings(): Promise<void> { this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData()); }
  async saveSettings(): Promise<void> { await this.saveData(this.settings); }

  async getLastSyncTime(key: string): Promise<string | undefined> { return (await this.loadData())?.[key]; }
  async setLastSyncTime(key: string, time: string): Promise<void> { const d = await this.loadData() || {}; d[key] = time; await this.saveData(d); }
  async clearSyncTimestamp(key: string): Promise<void> { const d = await this.loadData() || {}; delete d[key]; await this.saveData(d); }
  async clearAllSyncTimestamps(): Promise<void> {
    const d = await this.loadData() || {};
    for (const k of Object.keys(d)) { if (k.startsWith("isync:")) delete d[k]; }
    await this.saveData(d);
  }

  /* ── Connection tests ── */

  async testGitLabConnection(): Promise<void> {
    if (!this.settings.gitlabUrl || !this.settings.gitlabToken) { new Notice("❌ GitLab URL and token required"); return; }
    new Notice("Testing GitLab connection...");
    try {
      const resp = await requestUrl({ url: `${this.settings.gitlabUrl}/api/v4/user`, headers: { "PRIVATE-TOKEN": this.settings.gitlabToken, Accept: "application/json" } });
      new Notice(resp.status === 200 ? `✅ Connected! User: ${resp.json.username}` : `❌ Error: ${resp.status}`);
    } catch (e) { new Notice(`❌ Failed: ${e.message}`); }
  }

  async testGitHubConnection(): Promise<void> {
    if (!this.settings.githubToken) { new Notice("❌ GitHub token required"); return; }
    new Notice("Testing GitHub connection...");
    try {
      const resp = await requestUrl({ url: "https://api.github.com/user", headers: { Authorization: `Bearer ${this.settings.githubToken}`, Accept: "application/vnd.github+json" } });
      new Notice(resp.status === 200 ? `✅ Connected! User: ${resp.json.login}` : `❌ Error: ${resp.status}`);
    } catch (e) { new Notice(`❌ Failed: ${e.message}`); }
  }

  /**
   * Test cookie-based download.
   * Uses the first configured GitLab project's web page as test URL.
   */
  async testCookieDownload(): Promise<void> {
    if (!this.settings.gitlabCookies) { new Notice("❌ Enter cookies first"); return; }
    if (!this.settings.gitlabUrl) { new Notice("❌ Enter GitLab URL first"); return; }

    // Find a project to test with
    let testProjectPath = "";
    if (this.settings.gitlabScopes.length > 0) {
      const scope = this.settings.gitlabScopes[0];
      if (scope.scopeType === "project" && scope.id) {
        // Get project path from API
        try {
          const resp = await requestUrl({
            url: `${this.settings.gitlabUrl}/api/v4/projects/${scope.id}`,
            headers: { "PRIVATE-TOKEN": this.settings.gitlabToken, Accept: "application/json" }
          });
          if (resp.status === 200) testProjectPath = resp.json.path_with_namespace;
        } catch {}
      }
    }

    if (!testProjectPath) {
      // Fallback: use API to get first accessible project
      try {
        const resp = await requestUrl({
          url: `${this.settings.gitlabUrl}/api/v4/projects?membership=true&per_page=1`,
          headers: { "PRIVATE-TOKEN": this.settings.gitlabToken, Accept: "application/json" }
        });
        if (resp.status === 200 && resp.json.length > 0) {
          testProjectPath = resp.json[0].path_with_namespace;
        }
      } catch {}
    }

    if (!testProjectPath) {
      new Notice("❌ No project found to test with");
      return;
    }

    // Test by accessing the project's issues page (requires login)
    const testUrl = `${this.settings.gitlabUrl}/${testProjectPath}/-/issues`;
    new Notice(`Testing cookies on: ${testProjectPath}`);
    console.log(`[Issues Sync] Cookie test URL: ${testUrl}`);
    console.log(`[Issues Sync] Cookies: ${this.settings.gitlabCookies.substring(0, 50)}...`);

    try {
      const resp = await requestUrl({
        url: testUrl,
        method: "GET",
        headers: {
          Cookie: this.settings.gitlabCookies,
          Accept: "text/html"
        }
      });

      const contentType = (resp.headers?.["content-type"] || "").toLowerCase();
      const bodyPreview = new TextDecoder().decode(resp.arrayBuffer.slice(0, 500));
      console.log(`[Issues Sync] Test response: status=${resp.status}, type=${contentType}`);
      console.log(`[Issues Sync] Body preview: ${bodyPreview.substring(0, 200)}`);

      // Check if we got redirected to login
      if (bodyPreview.includes("devise-layout") || bodyPreview.includes("sign-in") || bodyPreview.includes("Log in")) {
        new Notice("❌ Cookies invalid or expired. Please get new cookies from browser.");
      } else if (resp.status === 200 && !contentType.includes("text/html")) {
        // Got actual content (unlikely for issues page, but possible for assets)
        new Notice(`✅ Cookies work! Got ${resp.arrayBuffer.byteLength} bytes`);
      } else if (resp.status === 200) {
        // Got HTML but not login page - probably the actual issues page
        new Notice(`✅ Cookies work! Can access ${testProjectPath}`);
      } else {
        new Notice(`⚠️ Unexpected response: ${resp.status}`);
      }
    } catch (e) {
      console.error("[Issues Sync] Cookie test failed:", e);
      new Notice(`❌ Test failed: ${e.message}`);
    }
  }

  /* ── Sync ── */

  async runSync(platformFilter?: "github" | "gitlab", forceFullSync = false): Promise<void> {
    console.log(`[Issues Sync] Starting sync (filter: ${platformFilter || "all"}, forceFull: ${forceFullSync})`);
    let totalIssues = 0, totalAttachments = 0, errorCount = 0;

    // GitHub
    if ((!platformFilter || platformFilter === "github") && this.settings.githubRepos.length > 0) {
      for (const repo of this.settings.githubRepos) {
        const identifier = `${repo.owner}/${repo.repo}`;
        const key = targetKey("github", identifier);
        let since: string | undefined;
        if (!forceFullSync && this.settings.incrementalSync) since = await this.getLastSyncTime(key);

        const label = since ? `${identifier} (since ${moment(since).format("MM-DD HH:mm")})` : `${identifier} (full)`;
        new Notice(`Syncing ${label}...`);
        try {
          const issues = await fetchGitHubIssues(repo, this.settings, since);
          const attachments = await this.writeIssues(issues, repo.outputDir);
          totalIssues += issues.length; totalAttachments += attachments;
          new Notice(`✓ ${issues.length} issues, ${attachments} files from ${identifier}`);
          if (!forceFullSync) await this.setLastSyncTime(key, moment().toISOString());
        } catch (e) { new Notice(`✗ ${identifier}: ${e.message}`); errorCount++; }
      }
    }

    // GitLab
    if ((!platformFilter || platformFilter === "gitlab") && this.settings.gitlabScopes.length > 0) {
      for (const scope of this.settings.gitlabScopes) {
        const label = scope.scopeType === "instance" ? "instance" : `${scope.scopeType}:${scope.id}`;
        const key = targetKey("gitlab", label);
        let since: string | undefined;
        if (!forceFullSync && this.settings.incrementalSync) since = await this.getLastSyncTime(key);

        const display = scope.scopeType === "instance" ? "all projects" : `${scope.scopeType} #${scope.id}`;
        new Notice(`Syncing GitLab ${display}${since ? " (incremental)" : " (full)"}...`);
        try {
          const issues = await fetchGitLabIssues(scope, this.settings, since);
          const attachments = await this.writeIssues(issues, scope.outputDir);
          totalIssues += issues.length; totalAttachments += attachments;
          new Notice(`✓ ${issues.length} issues, ${attachments} files from ${display}`);
          if (!forceFullSync) await this.setLastSyncTime(key, moment().toISOString());
        } catch (e) { new Notice(`✗ ${display}: ${e.message}`); errorCount++; }
      }
    }

    const msg = `Sync complete: ${totalIssues} issues, ${totalAttachments} attachments`;
    console.log(`[Issues Sync] ${msg}`);
    if (totalIssues === 0 && !forceFullSync) new Notice(`${msg}\n💡 Use "Force full sync" if needed.`);
    else new Notice(errorCount > 0 ? `${msg} (${errorCount} errors)` : msg);
  }

  /* ── File writing ── */

  private async writeIssues(issues: SyncIssue[], outputDir: string): Promise<number> {
    let attachmentCount = 0;
    for (const issue of issues) {
      const subfolder = issueSubfolder(issue);
      const folderPath = `${outputDir}/${subfolder}`;
      const filePath = `${folderPath}/${issueFilename(issue)}`;
      let finalBody = issue.body, finalComments = issue.comments;

      if (this.settings.downloadAttachments) {
        const assetsDir = `${folderPath}/assets`;
        const { body, comments, downloaded } = await downloadAttachmentsAndRewrite(
          issue, this.app.vault, assetsDir, filePath, this.settings
        );
        finalBody = body; finalComments = comments; attachmentCount += downloaded;
        if (downloaded > 0) console.log(`[Issues Sync] ${downloaded} files → ${assetsDir}/`);
      }

      const content = renderIssueMarkdown({ ...issue, body: finalBody, comments: finalComments });
      await this.ensureFolder(folderPath);
      const existing = this.app.vault.getAbstractFileByPath(filePath);
      if (existing instanceof TFile) await this.app.vault.modify(existing, content);
      else await this.app.vault.create(filePath, content);
    }
    return attachmentCount;
  }

  private async ensureFolder(path: string): Promise<void> {
    const parts = path.split("/"); let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) await this.app.vault.createFolder(current);
    }
  }
}
