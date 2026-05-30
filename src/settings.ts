import { App, PluginSettingTab, Setting, Notice, TFolder, FuzzySuggestModal, moment } from "obsidian";
import type IssuesSyncPlugin from "./main";

class FolderSuggestModal extends FuzzySuggestModal<string> {
  private folders: string[];
  private onChoose: (folder: string) => void;
  constructor(app: App, folders: string[], onChoose: (folder: string) => void) {
    super(app);
    this.folders = folders;
    this.onChoose = onChoose;
    this.setPlaceholder("Select a folder...");
  }
  getItems(): string[] { return this.folders; }
  getItemText(folder: string): string { return folder; }
  onChooseItem(folder: string): void { this.onChoose(folder); }
}

function getAllVaultFolders(app: App): string[] {
  const folders: string[] = [];
  function collect(folder: TFolder, path: string) {
    for (const child of folder.children) {
      if (child instanceof TFolder) {
        const childPath = path ? `${path}/${child.name}` : child.name;
        folders.push(childPath);
        collect(child, childPath);
      }
    }
  }
  collect(app.vault.getRoot(), "");
  return folders.sort();
}

export class IssueSyncSettingTab extends PluginSettingTab {
  plugin: IssuesSyncPlugin;

  constructor(app: App, plugin: IssuesSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  async display(): Promise<void> {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Issues Sync – Settings" });

    /* ───── General ───── */
    containerEl.createEl("h3", { text: "General" });

    this.createFolderPickerSetting(
      containerEl, "Default output folder", "Default vault folder for issues",
      this.plugin.settings.outputFolder,
      async (v) => { this.plugin.settings.outputFolder = v || "issues"; await this.plugin.saveSettings(); }
    );

    new Setting(containerEl)
      .setName("Incremental sync").setDesc("Track sync time per target")
      .addToggle((t) => t.setValue(this.plugin.settings.incrementalSync).onChange(async (v) => {
        this.plugin.settings.incrementalSync = v; await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName("Download attachments").setDesc("Download images and files from issues")
      .addToggle((t) => t.setValue(this.plugin.settings.downloadAttachments).onChange(async (v) => {
        this.plugin.settings.downloadAttachments = v; await this.plugin.saveSettings();
      }));

    /* ───── GitHub ───── */
    containerEl.createEl("h3", { text: "GitHub" });

    new Setting(containerEl)
      .setName("Personal access token").setDesc("GitHub PAT with repo read access")
      .addText((t) => {
        t.inputEl.type = "password"; t.inputEl.style.width = "360px";
        t.setPlaceholder("ghp_...").setValue(this.plugin.settings.githubToken)
          .onChange(async (v) => { this.plugin.settings.githubToken = v.trim(); await this.plugin.saveSettings(); });
      });

    await this.renderGitHubRepoList(containerEl);
    this.createAddGitHubRepoSetting(containerEl);

    /* ───── GitLab ───── */
    containerEl.createEl("h3", { text: "GitLab" });

    new Setting(containerEl)
      .setName("GitLab instance URL").setDesc("Base URL of your GitLab instance")
      .addText((t) => t.setPlaceholder("https://gitlab.com")
        .setValue(this.plugin.settings.gitlabUrl)
        .onChange(async (v) => { this.plugin.settings.gitlabUrl = v.trim().replace(/\/+$/, ""); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Personal access token").setDesc("GitLab PAT with read_api scope (for API)")
      .addText((t) => {
        t.inputEl.type = "password"; t.inputEl.style.width = "360px";
        t.setPlaceholder("glpat-...").setValue(this.plugin.settings.gitlabToken)
          .onChange(async (v) => { this.plugin.settings.gitlabToken = v.trim(); await this.plugin.saveSettings(); });
      });

    // Cookie field with detailed instructions
    const cookieSetting = new Setting(containerEl)
      .setName("Session cookies").setDesc("Required for downloading files/images (see instructions below)")
      .addText((t) => {
        t.inputEl.type = "password"; t.inputEl.style.width = "360px";
        t.inputEl.style.fontSize = "11px";
        t.setPlaceholder("_gitlab_session=abc123; ...").setValue(this.plugin.settings.gitlabCookies)
          .onChange(async (v) => { this.plugin.settings.gitlabCookies = v.trim(); await this.plugin.saveSettings(); });
      });

    // Add test button for cookies
    cookieSetting.addButton((btn) => {
      btn.setButtonText("Test cookies");
      btn.onClick(async () => {
        if (!this.plugin.settings.gitlabCookies) {
          new Notice("❌ Please enter cookies first");
          return;
        }
        new Notice("Testing cookie download...");
        await this.plugin.testCookieDownload();
      });
    });

    // Cookie instructions
    const instructionsEl = containerEl.createDiv("isync-cookie-instructions");
    instructionsEl.createEl("summary", { text: "📋 How to get cookies", cls: "isync-instructions-toggle" });
    const detailsContent = instructionsEl.createDiv("isync-instructions-content");
    
    const steps = detailsContent.createEl("ol");
    steps.createEl("li", { text: "Open your GitLab instance in a browser and make sure you're logged in" });
    steps.createEl("li", { text: "Navigate to any project issue that has images/attachments" });
    steps.createEl("li", { text: "Open Developer Tools (F12 or Cmd+Option+I)" });
    steps.createEl("li", { text: "Go to the Network tab and refresh the page" });
    steps.createEl("li", { text: "Click on any image/attachment request to load it" });
    steps.createEl("li", { text: "In the Network tab, find the image request and copy the Cookie header value" });
    steps.createEl("li", { text: "Paste the full cookie string here" });
    
    detailsContent.createEl("p", { 
      text: "💡 Tip: You can also right-click any image → Inspect Element → look for the request in Network tab",
      cls: "isync-tip"
    });

    // Existing GitLab scopes
    await this.renderGitLabScopeList(containerEl);
    this.createAddGitLabScopeSetting(containerEl);
  }

  /* ── Folder picker ── */

  private createFolderPickerSetting(
    containerEl: HTMLElement, name: string, desc: string,
    currentValue: string, onChange: (value: string) => Promise<void>
  ): Setting {
    const setting = new Setting(containerEl).setName(name).setDesc(desc);
    const valueEl = setting.controlEl.createSpan({ text: currentValue || "Not set", cls: "isync-folder-value" });

    setting.addButton((btn) => {
      btn.setButtonText("Browse");
      btn.onClick(() => {
        const modal = new FolderSuggestModal(this.app, getAllVaultFolders(this.app), async (folder) => {
          await onChange(folder);
          valueEl.textContent = folder || "Not set";
        });
        modal.open();
      });
    });

    setting.addButton((btn) => {
      btn.setButtonText("Edit");
      btn.onClick(() => {
        const input = createEl("input", { type: "text", value: currentValue, placeholder: "issues", attr: { style: "width:200px" } });
        valueEl.replaceWith(input); input.focus();
        btn.buttonEl.textContent = "Save";
        btn.onClick(async () => { await onChange(input.value.trim()); this.display(); });
      });
    });

    return setting;
  }

  /* ── Add GitHub repo ── */

  private createAddGitHubRepoSetting(containerEl: HTMLElement): void {
    const setting = new Setting(containerEl).setName("Add GitHub repository").setDesc("owner/repo");
    let repoInput: HTMLInputElement;
    let dirValue = this.plugin.settings.outputFolder;

    setting.addText((t) => { t.setPlaceholder("owner/repo"); t.inputEl.style.width = "180px"; repoInput = t.inputEl; });

    const dirDisplay = setting.controlEl.createSpan({ text: dirValue, cls: "isync-folder-value isync-inline-dir" });
    setting.addButton((btn) => {
      btn.setButtonText("📁");
      btn.onClick(() => {
        const modal = new FolderSuggestModal(this.app, getAllVaultFolders(this.app), (f) => { dirValue = f || dirDisplay.textContent; dirDisplay.textContent = dirValue; });
        modal.open();
      });
    });

    setting.addButton((b) => b.setButtonText("Add").onClick(async () => {
      const val = repoInput.value.trim();
      if (!val || !val.includes("/")) { new Notice("Enter owner/repo"); return; }
      const [owner, repo] = val.split("/");
      if (this.plugin.settings.githubRepos.some(r => r.owner === owner && r.repo === repo)) { new Notice("Already added"); return; }
      this.plugin.settings.githubRepos.push({ owner, repo, outputDir: dirValue });
      await this.plugin.saveSettings(); this.display();
    }));
  }

  /* ── Add GitLab scope ── */

  private createAddGitLabScopeSetting(containerEl: HTMLElement): void {
    const setting = new Setting(containerEl).setName("Add GitLab scope").setDesc('"project 123", "group 456", or "instance"');
    let scopeInput: HTMLInputElement;
    let dirValue = this.plugin.settings.outputFolder;

    setting.addText((t) => { t.setPlaceholder("project 123"); t.inputEl.style.width = "180px"; scopeInput = t.inputEl; });

    const dirDisplay = setting.controlEl.createSpan({ text: dirValue, cls: "isync-folder-value isync-inline-dir" });
    setting.addButton((btn) => {
      btn.setButtonText("📁");
      btn.onClick(() => {
        const modal = new FolderSuggestModal(this.app, getAllVaultFolders(this.app), (f) => { dirValue = f || dirDisplay.textContent; dirDisplay.textContent = dirValue; });
        modal.open();
      });
    });

    setting.addButton((b) => b.setButtonText("Add").onClick(async () => {
      const val = scopeInput.value.trim().toLowerCase();
      if (!val) { new Notice("Enter a scope"); return; }
      const parts = val.split(/\s+/);
      const scopeType = parts[0] as "project" | "group" | "instance";
      if (!["project", "group", "instance"].includes(scopeType)) { new Notice('Must be "project", "group", or "instance"'); return; }
      const id = parts[1] ? parseInt(parts[1], 10) : undefined;
      if (scopeType !== "instance" && (!id || isNaN(id))) { new Notice(`Provide numeric ID for ${scopeType}`); return; }
      if (this.plugin.settings.gitlabScopes.some(s => s.scopeType === scopeType && s.id === id)) { new Notice("Already added"); return; }
      this.plugin.settings.gitlabScopes.push({ scopeType, id, outputDir: dirValue });
      await this.plugin.saveSettings(); this.display();
    }));
  }

  /* ── List renderers ── */

  private async renderGitHubRepoList(containerEl: HTMLElement): Promise<void> {
    if (this.plugin.settings.githubRepos.length === 0) return;
    const ul = containerEl.createEl("ul", { cls: "isync-list" });

    for (const [idx, repo] of this.plugin.settings.githubRepos.entries()) {
      const identifier = `${repo.owner}/${repo.repo}`;
      const key = `isync:github:${identifier}`;
      const lastSync = await this.plugin.getLastSyncTime(key);

      const li = ul.createEl("li");
      li.createSpan({ text: identifier, cls: "isync-item-name" });
      li.createSpan({ text: `→ ${repo.outputDir}`, cls: "isync-item-dir" });
      li.createSpan({ text: lastSync ? `⏱ ${moment(lastSync).fromNow()}` : "⏱ never", cls: "isync-item-time" });

      const resetBtn = li.createEl("button", { text: "↻", cls: "isync-reset", attr: { title: "Reset sync time" } });
      resetBtn.addEventListener("click", async () => { await this.plugin.clearSyncTimestamp(key); this.display(); });

      const removeBtn = li.createEl("button", { text: "✕", cls: "isync-remove" });
      removeBtn.addEventListener("click", async () => { this.plugin.settings.githubRepos.splice(idx, 1); await this.plugin.saveSettings(); this.display(); });
    }
  }

  private async renderGitLabScopeList(containerEl: HTMLElement): Promise<void> {
    if (this.plugin.settings.gitlabScopes.length === 0) return;
    const ul = containerEl.createEl("ul", { cls: "isync-list" });

    for (const [idx, scope] of this.plugin.settings.gitlabScopes.entries()) {
      const label = scope.scopeType === "instance" ? "All accessible projects" : `${scope.scopeType} #${scope.id}`;
      const keyLabel = scope.scopeType === "instance" ? "instance" : `${scope.scopeType}:${scope.id}`;
      const key = `isync:gitlab:${keyLabel}`;
      const lastSync = await this.plugin.getLastSyncTime(key);

      const li = ul.createEl("li");
      li.createSpan({ text: label, cls: "isync-item-name" });
      li.createSpan({ text: `→ ${scope.outputDir}`, cls: "isync-item-dir" });
      li.createSpan({ text: lastSync ? `⏱ ${moment(lastSync).fromNow()}` : "⏱ never", cls: "isync-item-time" });

      const resetBtn = li.createEl("button", { text: "↻", cls: "isync-reset", attr: { title: "Reset sync time" } });
      resetBtn.addEventListener("click", async () => { await this.plugin.clearSyncTimestamp(key); this.display(); });

      const removeBtn = li.createEl("button", { text: "✕", cls: "isync-remove" });
      removeBtn.addEventListener("click", async () => { this.plugin.settings.gitlabScopes.splice(idx, 1); await this.plugin.saveSettings(); this.display(); });
    }
  }
}
