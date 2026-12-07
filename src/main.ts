import { Notice, Plugin, SuggestModal, TFile, setIcon } from "obsidian";
import {
  PenseedSettings,
  PenseedSettingTab,
  DEFAULT_SETTINGS,
} from "./settings";
import {
  ApiError,
  listProjects,
  createChapter,
  listChapters,
  listVolumes,
  reorderVolumes,
  listEntities,
  listForeshadowings,
  startSingleReanalysis,
  getSingleReanalysisStatus,
  startReanalysisBatch,
  getReanalysisBatchStatus,
  extractForeshadowing,
  extractEntities,
  saveForeshadowingsBatch,
  saveEntities,
  analyzeChapterResolution,
  updateForeshadowingStatus,
  cancelReanalysisBatch,
  uploadBatchSyncChunk,
  previewBatchSyncJob,
  startBatchSyncJob,
  cancelBatchSyncJob,
  getBatchAnalysisStatus,
  resumeCascade,
  createReferenceDoc,
  classifyManuscript,
  extractChapterNumberRemote,
  orderManuscript,
  OrderedManuscriptFile,
  BatchSyncChapterInput,
  BatchSyncPreview,
  ClassifiedFile,
  PendingFanout,
  PenseedProject,
  PenseedChapter,
  ForeshadowingSavePayload,
  ReanalysisBatchChapter,
  ReanalyzeResult,
} from "./api";
import {
  ReanalysisResultModal,
  ConfirmReanalysisModal,
  BatchProgressModal,
  OutdatedChaptersModal,
  ClassificationModal,
  SyncPreviewModal,
  VolumeOrderModal,
  VolumeOrderGroup,
  VolumeOrderResult,
  ReplayItem,
  ReanalysisBatchTaskState,
  ReanalysisTarget,
  ReanalysisDecision,
  WEB_BASE_URL,
} from "./ui";
import {
  AnalysisReviewModal,
  ReviewResolvedItem,
  ReviewChapterSummary,
  ReviewSelection,
} from "./review";
import { PenseedAuthManager } from "./auth";
import {
  ForeshadowingBoardView,
  VIEW_TYPE_FORESHADOWING_BOARD,
} from "./board";
import { notify } from "./notify";
import { extractChapterNumber, chapterDualLabel } from "./chapter";
import { staleChapterIds, staleBadgeText, mapStaleToDisplay } from "./stale";

function smartWordCount(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const chars = [...trimmed];
  const nonAscii = chars.filter((ch) => ch.charCodeAt(0) > 127).length;
  if (chars.length > 0 && nonAscii / chars.length > 0.3) {
    return trimmed.replace(/\s/g, "").length;
  }
  return trimmed.split(/\s+/).length;
}

function toStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map((v) => String(v)) : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * Retryable = network-level failure (no status) or a transient 5xx from the
 * reverse proxy. Auth/quota/client errors (4xx, 402, 429) must not be retried.
 */
function isRetryableError(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false;
  return e.status === null || e.status >= 500;
}

async function withRetry<T>(
  fn: () => Promise<T>,
  attempts = 3,
  baseDelayMs = 2000
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      if (attempt < attempts && isRetryableError(e)) {
        await sleep(baseDelayMs * Math.pow(2, attempt - 1));
        continue;
      }
      throw e;
    }
  }
  throw lastError;
}

/**
 * Phase 0.23 — free character-level diff: line-based LCS backtrack, returning
 * the total character count of added + removed lines as an approximation of
 * "how much the author actually changed". Used only when leaving a note, to
 * gate the re-analysis reminder — a few typo/punctuation edits stay under the
 * threshold and won't light up the reminder. No LLM, no quota.
 */
function diffChangedChars(oldText: string, newText: string): number {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array(m + 1).fill(0)
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let changed = 0;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      changed += a[i].length; // deleted line
      i++;
    } else {
      changed += b[j].length; // added line
      j++;
    }
  }
  while (i < n) {
    changed += a[i].length;
    i++;
  }
  while (j < m) {
    changed += b[j].length;
    j++;
  }
  return changed;
}

class ProjectSuggestModal extends SuggestModal<PenseedProject> {
  private projects: PenseedProject[];
  private resolve: (project: PenseedProject | null) => void;
  private preferredId: number | null;
  private settled = false;

  constructor(
    app: import("obsidian").App,
    projects: PenseedProject[],
    resolve: (project: PenseedProject | null) => void,
    preferredId?: number | null
  ) {
    super(app);
    this.projects = projects;
    this.resolve = resolve;
    this.preferredId = preferredId ?? null;
    this.setPlaceholder("Choose a Penseed project");
  }

  getSuggestions(query: string): PenseedProject[] {
    const q = query.toLowerCase();
    const matches = this.projects.filter((p) =>
      p.title.toLowerCase().includes(q)
    );
    // 无输入时把上次用过的项目排最前，回车即选；仍可输入/方向键换选。
    if (q === "" && this.preferredId != null) {
      const preferred = matches.find((p) => p.id === this.preferredId);
      if (preferred) {
        return [preferred, ...matches.filter((p) => p.id !== this.preferredId)];
      }
    }
    return matches;
  }

  renderSuggestion(project: PenseedProject, el: HTMLElement): void {
    el.createDiv({ text: project.title });
    el.createEl("small", { text: `Project #${project.id}` });
  }

  onChooseSuggestion(
    project: PenseedProject,
    evt: MouseEvent | KeyboardEvent
  ): void {
    this.settled = true;
    this.resolve(project);
  }

  onClose(): void {
    // Obsidian calls close() BEFORE onChooseSuggestion() when a suggestion is
    // selected, so resolving null here would win the race and swallow the
    // choice. Defer cancellation to the next task; a real selection (which
    // fires synchronously right after close) then wins instead.
    window.setTimeout(() => {
      if (!this.settled) {
        this.settled = true;
        this.resolve(null);
      }
    }, 0);
    super.onClose();
  }
}

interface SingleReanalysisTaskState {
  taskId: string;
  projectId: number;
  chapterId: number;
  chapterNumber: number | null;
  // Phase 7.5: 卷内双标签（后端权威下发的卷内序号，仅格式化展示）。
  volumeNumber: number | null;
  volumeInternalNumber: number | null;
  notePath: string;
  content: string;
  status: "running" | "completed" | "error" | "cancelled";
  error: string | null;
  result: ReanalyzeResult | null;
}

export default class PenseedPlugin extends Plugin {
  settings!: PenseedSettings;
  auth!: PenseedAuthManager;
  private batchTask: ReanalysisBatchTaskState | null = null;
  private singleTask: SingleReanalysisTaskState | null = null;
  private batchStatusItem: HTMLElement | null = null;
  // Outdated-chapters badge: hidden until the remembered project has stale chapters.
  private staleStatusItem: HTMLElement | null = null;
  private staleChapterIds: number[] = [];
  // Phase 0.23: edit-reminder state — the note path currently flagged, plus the
  // last active note path so "leaving a note" can be detected on leaf changes.
  private changeReminderStatusItem: HTMLElement | null = null;
  private lastActiveNotePath: string | null = null;
  private remindedNotePath: string | null = null;
  // Phase 0.23: per-note debounce timers so an edit is detected while the note
  // is still open (not just on leave).
  private editCheckTimers: Map<string, number> = new Map();

  // Phase 0.22: last-analyzed content per note path, so the backend's
  // sentence-level semantic gate can compare the author's old vs new text.
  // Bounded to avoid unbounded growth on 2000+ chapter vaults.
  private static readonly MAX_CONTENT_CACHE = 2000;
  private contentCache: Map<string, string> = new Map();

  // Phase 0.59: chapter_number → notePath + uploaded content, filled during
  // buildManuscriptChapters so the sync-completion handler can refresh the cache
  // for exactly the chapters the backend reported as fully re-analyzed.
  private syncUploadMap = new Map<number, { notePath: string; content: string }>();
  // Phase 0.59: notes submitted by manual batch reanalysis (all stale → all
  // full reanalysis), refreshed on completion.
  private batchSubmittedNotes: { notePath: string; content: string }[] = [];

  async onload(): Promise<void> {
    await this.loadSettings();
    await this.loadContentCache();
    this.auth = new PenseedAuthManager(this.app, this.settings.apiUrl);

    this.addSettingTab(new PenseedSettingTab(this.app, this));

    this.addRibbonIcon("feather", "Analyze current note with Penseed", () => {
      void this.analyzeCurrentNote();
    });

    this.registerView(
      VIEW_TYPE_FORESHADOWING_BOARD,
      (leaf) => new ForeshadowingBoardView(leaf, this)
    );

    this.addRibbonIcon("layout-grid", "Open foreshadowing board with Penseed", () => {
      void this.activateBoardView();
    });

    this.addRibbonIcon("book-open", "Analyze your whole manuscript with Penseed", () => {
      void this.syncManuscript();
    });

    this.addCommand({
      id: "analyze-current-note",
      name: "Analyze Current Note",
      callback: () => this.analyzeCurrentNote(),
    });

    this.addCommand({
      id: "open-foreshadowing-board",
      name: "Open Foreshadowing Board with Penseed",
      callback: () => this.activateBoardView(),
    });

    this.addCommand({
      id: "reassign-folder-project",
      name: "Change project for this note's folder",
      callback: () => this.reassignFolderProject(),
    });

    this.addCommand({
      id: "penseed-sync-manuscript",
      name: "Analyze whole manuscript with Penseed",
      callback: () => this.syncManuscript(),
    });

    // Persistent reminder: project-wide reports (element conflicts / World State /
    // rules) are no longer auto-run after re-analysis — the author triggers them on
    // the web. Kept in the status bar so it's always visible without opening a panel.
    const statusItem = this.addStatusBarItem();
    statusItem.addClass("penseed-status-warning");
    const statusIcon = statusItem.createSpan({ cls: "penseed-status-warning-icon" });
    setIcon(statusIcon, "alert-triangle");
    statusItem.createSpan({
      text: "Penseed: run conflicts / World State / rules on web",
    });
    statusItem.setAttribute(
      "title",
      "Project-wide reports (element conflicts, World State, rules) are not updated automatically. Open the Penseed web app to run them."
    );
    statusItem.addEventListener("click", () => {
      const projectId = this.settings.lastProjectId;
      window.open(
        projectId ? `${WEB_BASE_URL}/projects/${projectId}` : WEB_BASE_URL,
        "_blank"
      );
    });

    // Batch re-analysis progress indicator: hidden until a task starts, then
    // shows "Re-analyzing N/M" and re-opens the live progress modal on click.
    this.batchStatusItem = this.addStatusBarItem();
    this.batchStatusItem.addClass("penseed-batch-status");
    this.batchStatusItem.hide();
    this.batchStatusItem.addEventListener("click", () => {
      if (this.batchTask) {
        this.openBatchProgressModal();
      } else if (this.singleTask?.status === "running") {
        notify("Single-chapter re-analysis is running in the background.");
      }
    });

    // Outdated-chapters badge: hidden until the remembered project has stale chapters.
    this.staleStatusItem = this.addStatusBarItem();
    this.staleStatusItem.addClass("penseed-stale-badge");
    this.staleStatusItem.hide();
    this.staleStatusItem.addEventListener("click", () => {
      if (this.staleChapterIds.length > 0) {
        void this.openOutdatedChaptersModal();
      }
    });

    // ---- Phase 0.23: edit-reminder ----
    // A persistent status-bar marker that lights up when an analyzed note was
    // edited beyond the threshold and then left. Click re-analyzes; right-click
    // dismisses. Never auto-runs (that would silently spend quota).
    this.changeReminderStatusItem = this.addStatusBarItem();
    this.changeReminderStatusItem.addClass("penseed-change-reminder");
    this.changeReminderStatusItem.hide();
    this.changeReminderStatusItem.addEventListener("click", () => {
      const path = this.remindedNotePath;
      if (path) void this.openNoteAndAnalyze(path);
    });
    this.changeReminderStatusItem.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.clearChangeReminder();
    });

    // Detect "leaving a note" as the natural breakpoint to check for edits.
    this.lastActiveNotePath = this.app.workspace.getActiveFile()?.path ?? null;
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        const prev = this.lastActiveNotePath;
        const current = this.app.workspace.getActiveFile()?.path ?? null;
        this.lastActiveNotePath = current;
        if (prev && prev !== current) {
          void this.checkNoteForChanges(prev);
        }
      })
    );
    // Detect edits while the note is still open (not just on leave): debounce
    // `modify` so the reminder appears shortly after the author pauses typing,
    // without re-reading the file on every keystroke.
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        const path = file.path;
        const existing = this.editCheckTimers.get(path);
        if (existing !== undefined) window.clearTimeout(existing);
        this.editCheckTimers.set(
          path,
          window.setTimeout(() => {
            this.editCheckTimers.delete(path);
            void this.checkNoteForChanges(path);
          }, 1500)
        );
      })
    );
    // Also treat window blur (switching to another app) as a breakpoint.
    this.registerDomEvent(window, "blur", () => {
      const current = this.app.workspace.getActiveFile();
      if (current) void this.checkNoteForChanges(current.path);
    });

    // Initial outdated-chapters refresh: re-surfaces the badge after a restart
    // ("travelled back from a trip") as long as stale chapters remain persisted.
    void this.refreshStaleBadge();
  }

  onunload(): void {
    // Stop the background poll loop from touching a disposed plugin.
    this.batchTask = null;
    this.singleTask = null;
    this.batchStatusItem = null;
    this.staleStatusItem = null;
    this.changeReminderStatusItem = null;
    this.lastActiveNotePath = null;
    this.remindedNotePath = null;
    for (const t of this.editCheckTimers.values()) window.clearTimeout(t);
    this.editCheckTimers.clear();
  }

  async activateBoardView(): Promise<void> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_FORESHADOWING_BOARD)[0];
    if (existing) {
      void workspace.revealLeaf(existing);
      const view = existing.view;
      if (view instanceof ForeshadowingBoardView) view.refresh();
      return;
    }
    const leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf(true);
    await leaf.setViewState({
      type: VIEW_TYPE_FORESHADOWING_BOARD,
      active: true,
    });
    void workspace.revealLeaf(leaf);
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign(
      {},
      DEFAULT_SETTINGS,
      await this.loadData()
    ) as PenseedSettings;
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private contentCachePath(): string {
    return `${this.app.vault.configDir}/plugins/${this.manifest.id}/content-cache.json`;
  }

  private async loadContentCache(): Promise<void> {
    try {
      const raw = await this.app.vault.adapter.read(this.contentCachePath());
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && v.trim()) this.contentCache.set(k, v);
        }
      }
    } catch {
      // no cache yet, or unreadable — start empty
    }
  }

  private async persistContentCache(): Promise<void> {
    try {
      const obj: Record<string, string> = {};
      for (const [k, v] of this.contentCache) obj[k] = v;
      await this.app.vault.adapter.write(
        this.contentCachePath(),
        JSON.stringify(obj)
      );
    } catch (e) {
      console.error("[Penseed] Failed to persist content cache", e);
    }
  }

  private getRememberedContent(notePath: string): string {
    return this.contentCache.get(notePath) ?? "";
  }

  private rememberContent(notePath: string, content: string): void {
    const trimmed = (content ?? "").trim();
    if (!notePath || !trimmed) return;
    // refresh insertion order so this becomes most-recent, then evict oldest
    if (this.contentCache.has(notePath)) this.contentCache.delete(notePath);
    this.contentCache.set(notePath, trimmed);
    while (this.contentCache.size > PenseedPlugin.MAX_CONTENT_CACHE) {
      const oldest = this.contentCache.keys().next().value;
      if (oldest === undefined) break;
      this.contentCache.delete(oldest);
    }
    void this.persistContentCache();

    // Phase 0.23: re-analysis just committed this note's content, so its
    // edit-reminder (if any) is now stale — clear it.
    if (notePath === this.remindedNotePath) {
      this.clearChangeReminder();
    }
  }

  // ---- Phase 0.23: edit-reminder helpers ----

  private async checkNoteForChanges(notePath: string): Promise<void> {
    if (!notePath) return;
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile) || file.extension !== "md") return;
    if (
      this.singleTask?.status === "running" ||
      this.batchTask?.status === "running"
    ) {
      return;
    }
    const oldContent = this.getRememberedContent(notePath);
    if (!oldContent) return;

    let current: string;
    try {
      current = await this.app.vault.read(file);
    } catch {
      return;
    }
    const currentTrimmed = current.trim();
    const oldTrimmed = oldContent.trim();
    if (!currentTrimmed) return;
    if (currentTrimmed === oldTrimmed) {
      // Reverted to the remembered content — clear any stale reminder.
      if (notePath === this.remindedNotePath) this.clearChangeReminder();
      return;
    }

    const changedChars = diffChangedChars(oldTrimmed, currentTrimmed);
    const totalChars = currentTrimmed.length;
    const minChars = this.settings.changeReminderMinChars;
    const ratio = this.settings.changeReminderRatioPct / 100;
    const threshold = Math.max(minChars, totalChars * ratio);
    if (changedChars > threshold) {
      this.showChangeReminder(notePath);
    } else if (notePath === this.remindedNotePath) {
      // Change fell back below the threshold — clear the reminder.
      this.clearChangeReminder();
    }
  }

  private showChangeReminder(notePath: string): void {
    this.remindedNotePath = notePath;
    if (this.changeReminderStatusItem) {
      this.changeReminderStatusItem.textContent =
        "Penseed: note changed — re-analyze?";
      this.changeReminderStatusItem.setAttribute(
        "title",
        `"${notePath}" was edited after its last analysis. Click to re-analyze, right-click to dismiss.`
      );
      this.changeReminderStatusItem.show();
    }
    notify(
      "Note changed since last analysis — re-analyze to stay consistent."
    );
  }

  private clearChangeReminder(): void {
    this.remindedNotePath = null;
    if (this.changeReminderStatusItem) {
      this.changeReminderStatusItem.hide();
    }
  }

  private async openNoteAndAnalyze(notePath: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile)) return;
    await this.app.workspace.getLeaf().openFile(file);
    await this.analyzeCurrentNote();
  }

  // Phase 7.0: determine the project's top-level folder and (optionally) the
  // first-level sub-folder acting as a volume, from a note's position in the vault.
  // Top-level folder → project; sub-folder → volume; project root file → unassigned.
  private resolveVolumeForFile(file: TFile): {
    projectFolderPath: string;
    volumeFolderName: string | null;
  } {
    const parent = file.parent;
    if (!parent || parent.isRoot()) {
      return { projectFolderPath: "", volumeFolderName: null };
    }
    const grandparent = parent.parent;
    const parentIsTopLevel = !grandparent || grandparent.isRoot();
    if (parentIsTopLevel) {
      return { projectFolderPath: parent.path, volumeFolderName: null };
    }
    return { projectFolderPath: grandparent.path, volumeFolderName: parent.name };
  }

  private async analyzeCurrentNote(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") {
      notify("Please open a Markdown note first.");
      return;
    }

    const token = await this.auth.getAccessToken();
    if (!token) {
      notify("Please connect to Penseed in Settings first.");
      return;
    }

    const apiUrl = this.settings.apiUrl;

    let content: string;
    try {
      content = await this.app.vault.read(file);
    } catch (e) {
      notify("Penseed analysis failed.");
      console.error("[Penseed] Failed to read note", e);
      return;
    }

    // Resolve the target project. Phase 7.0: the TOP-LEVEL folder maps to the
    // project (a remembered mapping wins when still valid); a sub-folder within it
    // is a volume, resolved after the project is known.
    const { projectFolderPath, volumeFolderName } =
      this.resolveVolumeForFile(file);
    let projectId: number;
    let projects: PenseedProject[] = [];
    try {
      projects = await listProjects(apiUrl, token);
      if (projects.length === 0) {
        notify("You don't have any projects yet. Create one at Penseed first.");
        return;
      }
      const mapped = this.settings.folderProjectMap[projectFolderPath];
      if (mapped !== undefined && projects.some((p) => p.id === mapped)) {
        projectId = mapped;
      } else {
        const chosen = await this.chooseProject(projects);
        if (chosen === null) return;
        projectId = chosen.id;
        this.settings.folderProjectMap[projectFolderPath] = projectId;
        this.settings.lastProjectId = projectId;
        await this.saveSettings();
      }
    } catch (e) {
      this.notifyError(e);
      return;
    }

    // Phase 7.5: 章节号由后端权威提取（含罗马数字）。单章分析不再用本地
    // extractChapterNumber，避免与后端 numbering.py 漂移（如 "chapter II" 漏判）。
    let parsedChapterNumber: number | null;
    try {
      parsedChapterNumber = await extractChapterNumberRemote(
        apiUrl,
        token,
        file.basename
      );
    } catch (e) {
      console.warn("[Penseed] Failed to extract chapter number:", e);
      parsedChapterNumber = null;
    }

    // Phase 7.0: resolve the volume payload for a note inside a sub-folder. The
    // filename number is the VOLUME-INTERNAL number; the backend assigns the global
    // chapter_number. Unassigned notes (project root) keep the old global-number path.
    let volumePayload: {
      volumeId: number;
      volumeInternalNumber: number;
    } | null = null;
    let existingChapterId: number | null = null;
    if (volumeFolderName !== null) {
      const internalNumber = parsedChapterNumber;
      // Phase 7.6: authoritative volume number from the backend (single file).
      let volumeNumber: number | null = null;
      try {
        const singleOrder = await orderManuscript(apiUrl, token, {
          project_folder: projectFolderPath,
          files: [{ path: file.path, basename: file.basename }],
          persisted_volume_order: this.settings.volumeOrder[projectId] ?? null,
        });
        volumeNumber = singleOrder[0]?.volume_number ?? null;
      } catch (e) {
        console.warn("[Penseed] Failed to resolve volume via backend:", e);
      }
      if (internalNumber !== null && volumeNumber !== null) {
        try {
          const volumes = await listVolumes(apiUrl, token, projectId);
          const match = volumes.find((v) => v.volume_number === volumeNumber);
          if (match) {
            volumePayload = {
              volumeId: match.id,
              volumeInternalNumber: internalNumber,
            };
            // Phase 7.5: look up the existing chapter id (stable identity) so the
            // backend matches by id instead of creating a duplicate on re-analysis.
            const chapters = await listChapters(apiUrl, token, projectId);
            const existing = chapters.find(
              (c) => c.volume_number === volumeNumber && c.title === file.basename
            );
            if (existing) {
              existingChapterId = existing.id;
            }
          }
        } catch (e) {
          console.warn("[Penseed] Failed to resolve volume id:", e);
        }
      }
    }

    const notice = new Notice("Analyzing with Penseed...", 0);

    try {
      const wordCount = smartWordCount(content);

      // get_or_create the chapter by chapter_number. `isNew` (201 vs 200) is the
      // branch point: a brand-new chapter goes through extract → review → save,
      // while an existing chapter re-runs in place. When a note collides with an
      // existing chapter in the remembered project, confirm before overwriting.
      let chapter: PenseedChapter;
      let isNew = false;
      for (;;) {
        const created = await createChapter(
          apiUrl,
          token,
          projectId,
          file.basename,
          parsedChapterNumber,
          wordCount,
          content,
          volumePayload,
          existingChapterId
        );
        chapter = created.chapter;
        isNew = created.isNew;

        if (isNew) break;

        const targetProject = projects.find((p) => p.id === projectId);
        const decision = await this.confirmReanalysis({
          projectTitle: targetProject?.title ?? `#${projectId}`,
          chapterNumber: chapter.chapter_number ?? parsedChapterNumber,
          chapterTitle: chapter.title ?? file.basename,
          volumeNumber: chapter.volume_number ?? null,
          volumeInternalNumber: chapter.volume_internal_number ?? null,
        });

        if (decision === "overwrite") break;
        if (decision === "cancel") {
          notice.hide();
          return;
        }

        // "Choose Different Project": re-pick and retry get_or_create there.
        const chosen = await this.chooseProject(projects);
        if (chosen === null) {
          notice.hide();
          return;
        }
        projectId = chosen.id;
        this.settings.folderProjectMap[projectFolderPath] = projectId;
        this.settings.lastProjectId = projectId;
        await this.saveSettings();
      }

      if (!isNew) {
        // Historical chapter: recompute in place as a background task, then poll
        // and render the result (Phase 0.20). The synchronous reanalyze request
        // was dropped because it took tens of seconds and could time out at the
        // plugin network layer even though the server finished the work.
        notice.hide();
        await this.submitSingleReanalysis(
          apiUrl,
          token,
          chapter,
          content,
          projectId,
          file.path,
          this.getRememberedContent(file.path)
        );
        return;
      }

      // New chapter: extract candidates and entities without committing, run
      // resolution analysis, then let the author pick what to keep.
      const chapterNumber = chapter.chapter_number ?? parsedChapterNumber;

      const [foreshadowingResult, entityResult, resolutionResult] =
        await Promise.allSettled([
          extractForeshadowing(apiUrl, token, projectId, chapter.id, content),
          extractEntities(apiUrl, token, projectId, content),
          analyzeChapterResolution(apiUrl, token, projectId, chapter.id, content),
        ]);
      notice.hide();

      const candidates =
        foreshadowingResult.status === "fulfilled"
          ? foreshadowingResult.value.candidates ?? []
          : [];
      const entities =
        entityResult.status === "fulfilled"
          ? (entityResult.value.entities ?? []).map((e) => ({
              name: e.name,
              type: e.type,
              aliases: e.aliases,
              attributes: e.attributes,
              description: e.description,
            }))
          : [];
      const resolution =
        resolutionResult.status === "fulfilled" && resolutionResult.value.success
          ? resolutionResult.value.data
          : undefined;

      const resolvedItems: ReviewResolvedItem[] = [];
      for (const raw of resolution?.resolved_foreshadowings ?? []) {
        const item = raw as {
          is_resolved?: boolean;
          confidence?: number;
          resolution_type?: string;
          evidence?: string;
          foreshadowing?: {
            id?: number;
            foreshadowing_text_preview?: string;
            title?: string;
          };
        };
        if (item.is_resolved !== true) continue;
        if (typeof item.foreshadowing?.id !== "number") continue;
        resolvedItems.push({
          id: item.foreshadowing.id,
          text:
            item.foreshadowing.foreshadowing_text_preview ??
            item.foreshadowing.title ??
            "",
          confidence: typeof item.confidence === "number" ? item.confidence : null,
          resolutionType: item.resolution_type ?? null,
          evidence: item.evidence ?? null,
        });
      }

      const chapterSummary = resolution?.chapter_summary;
      const summary: ReviewChapterSummary | null = chapterSummary
        ? {
            revelations: toStringArray(chapterSummary.revelations),
            resolutions: toStringArray(chapterSummary.resolutions),
            plot_advances: toStringArray(chapterSummary.plot_advances),
            key_entities: toStringArray(chapterSummary.key_entities),
          }
        : null;

      new AnalysisReviewModal(this.app, {
        projectId,
        chapterId: chapter.id,
        chapterNumber,
        candidates,
        entities,
        resolvedItems,
        summary,
        onSave: async (selection) => {
          await this.saveReviewSelections(
            apiUrl,
            token,
            projectId,
            chapter.id,
            chapterNumber,
            selection
          );
          // Phase 0.22: cache the just-analyzed content so the chapter's FIRST
          // edit→re-analyze cycle can reuse it as the semantic gate's old text.
          this.rememberContent(file.path, content);
        },
      }).open();
    } catch (e) {
      notice.hide();
      this.notifyError(e);
    }
  }

  private async saveReviewSelections(
    apiUrl: string,
    token: string,
    projectId: number,
    chapterId: number,
    chapterNumber: number | null,
    selection: ReviewSelection
  ): Promise<void> {
    const items: ForeshadowingSavePayload[] = [];

    for (const candidate of selection.candidates) {
      const text = candidate.foreshadowing_text_preview ?? candidate.text ?? "";
      if (!text.trim()) continue;
      items.push({
        project_id: projectId,
        chapter_id: chapterId,
        foreshadowing_text_preview: text.slice(0, 2000),
        confidence:
          typeof candidate.confidence === "number"
            ? candidate.confidence
            : 0.5,
        start_position:
          typeof candidate.start_position === "number"
            ? candidate.start_position
            : -1,
        end_position:
          typeof candidate.end_position === "number"
            ? candidate.end_position
            : -1,
        is_foreshadowing: candidate.is_foreshadowing ?? true,
        foreshadowing_type: candidate.foreshadowing_type ?? undefined,
        target_elements: candidate.target_elements ?? undefined,
        emotional_tone: candidate.emotional_tone ?? undefined,
        narrative_function: candidate.narrative_function ?? undefined,
        analysis: candidate.analysis ?? undefined,
        improvement_suggestions:
          candidate.improvement_suggestions ?? undefined,
      });
    }

    let saved = 0;
    let skipped = 0;
    const failedErrors: string[] = [];

    if (items.length > 0) {
      try {
        const result = await saveForeshadowingsBatch(apiUrl, token, items);
        saved = result.created_count ?? 0;
        skipped = result.skipped_count ?? 0;
        for (const err of result.errors ?? []) {
          if (err) failedErrors.push(err);
        }
      } catch (e) {
        failedErrors.push(
          e instanceof ApiError ? e.userMessage : "unknown error"
        );
        console.error("[Penseed] Failed to save foreshadowings", e);
      }
    }

    if (selection.entities.length > 0) {
      try {
        await saveEntities(apiUrl, token, {
          project_id: projectId,
          chapter_id: chapterId,
          chapter_number: chapterNumber,
          entities: selection.entities.map((e) => ({
            name: e.name,
            type: e.type,
            aliases: e.aliases,
            attributes: e.attributes,
            description: e.description,
          })),
        });
      } catch (e) {
        console.error("[Penseed] Failed to save entities", e);
        notify("Failed to save elements.");
      }
    }

    let resolvedFailed = 0;
    for (const id of selection.resolvedIds) {
      try {
        await updateForeshadowingStatus(apiUrl, token, id, "resolved");
      } catch (e) {
        resolvedFailed++;
        console.error("[Penseed] Failed to mark foreshadowing resolved", e);
      }
    }

    const failed = failedErrors.length;
    if (failed > 0 || resolvedFailed > 0) {
      const parts: string[] = [];
      if (saved > 0) parts.push(`${saved} saved`);
      if (skipped > 0) parts.push(`${skipped} skipped`);
      if (failed > 0) parts.push(`${failed} failed`);
      if (resolvedFailed > 0) {
        parts.push(`${resolvedFailed} resolve-update failed`);
      }
      const suffix = failedErrors[0] ? ` — ${failedErrors[0]}` : "";
      notify(`Penseed: ${parts.join(", ")}.${suffix}`);
    } else {
      notify(saved > 0 ? `Saved ${saved} foreshadowing.` : "Saved.");
    }
  }

  private async buildReplayItems(
    apiUrl: string,
    token: string,
    projectId: number,
    affectedChapterIds: number[]
  ): Promise<{
    items: ReplayItem[];
    count: number;
    listChaptersFailed: boolean;
  }> {
    const count = affectedChapterIds.length;
    if (count === 0) {
      return { items: [], count: 0, listChaptersFailed: false };
    }

    // Map chapter id → chapter_number + volume info. If this list request fails,
    // we can't map ids to human-readable chapter numbers, so we degrade to a
    // count-only summary instead of showing misleading raw ids (Phase 0.20-06).
    const metaById = new Map<
      number,
      {
        chapterNumber: number;
        volumeNumber: number | null;
        volumeInternalNumber: number | null;
        sourcePath: string | null;
      }
    >();
    let listChaptersFailed = false;
    try {
      const chapters = await listChapters(apiUrl, token, projectId);
      for (const c of chapters) {
        if (typeof c.chapter_number === "number") {
          metaById.set(c.id, {
            chapterNumber: c.chapter_number,
            volumeNumber: typeof c.volume_number === "number" ? c.volume_number : null,
            volumeInternalNumber:
              typeof c.volume_internal_number === "number"
                ? c.volume_internal_number
                : null,
            sourcePath: typeof c.source_path === "string" ? c.source_path : null,
          });
        }
      }
    } catch (e) {
      listChaptersFailed = true;
      console.error("[Penseed] Failed to list chapters for replay mapping", e);
    }

    if (listChaptersFailed) {
      return { items: [], count, listChaptersFailed: true };
    }

    // Note lookup: exact source_path first (Phase 7.6 identity anchor), then
    // chapter_number→filename fallback for historical chapters (source_path NULL).
    const noteByPath = new Map<string, TFile>();
    const noteByNumber = new Map<number, TFile>();
    for (const f of this.app.vault.getMarkdownFiles()) {
      noteByPath.set(f.path, f);
      const n = extractChapterNumber(f.basename);
      if (n !== null) noteByNumber.set(n, f);
    }

    const items = affectedChapterIds.map((id) => {
      const meta = metaById.get(id);
      const chapterNumber = meta?.chapterNumber;
      const note = meta?.sourcePath
        ? noteByPath.get(meta.sourcePath)
        : chapterNumber !== undefined
        ? noteByNumber.get(chapterNumber)
        : undefined;
      return {
        chapterNumber: chapterNumber ?? id,
        noteTitle: note ? note.basename : null,
        volumeNumber: meta?.volumeNumber ?? null,
        volumeInternalNumber: meta?.volumeInternalNumber ?? null,
      };
    });

    return { items, count, listChaptersFailed: false };
  }

  private async submitSingleReanalysis(
    apiUrl: string,
    token: string,
    chapter: PenseedChapter,
    content: string,
    projectId: number,
    notePath: string,
    previousContent: string
  ): Promise<void> {
    if (
      this.singleTask?.status === "running" ||
      this.batchTask?.status === "running"
    ) {
      notify("A re-analysis is already running. Wait for it to finish.");
      return;
    }

    const started = await withRetry(() =>
      startSingleReanalysis(apiUrl, token, chapter.id, content, previousContent)
    );

    this.singleTask = {
      taskId: started.task_id,
      projectId,
      chapterId: chapter.id,
      chapterNumber: chapter.chapter_number ?? null,
      volumeNumber: chapter.volume_number ?? null,
      volumeInternalNumber: chapter.volume_internal_number ?? null,
      notePath,
      content,
      status: "running",
      error: null,
      result: null,
    };

    this.renderStatus();
    notify(
      "Re-analysis submitted. It runs in the background — check the status bar for progress."
    );
    void this.pollSingleTaskInBackground();
  }

  private async pollSingleTaskInBackground(): Promise<void> {
    const task = this.singleTask;
    if (!task) return;

    const apiUrl = this.settings.apiUrl;
    const token = await this.auth.getAccessToken();
    if (!token) {
      task.status = "error";
      task.error = "Penseed authentication lost. Reconnect in Settings.";
      this.renderStatus();
      return;
    }

    while (this.singleTask === task && task.status === "running") {
      try {
        const status = await withRetry(() =>
          getSingleReanalysisStatus(apiUrl, token, task.taskId)
        );

        task.chapterNumber = status.current_chapter ?? task.chapterNumber;

        if (status.status === "completed") {
          task.status = "completed";
          task.result = status.result ?? null;
          break;
        }
        if (status.status === "error") {
          task.status = "error";
          task.error = status.error || "Re-analysis failed.";
          break;
        }
        if (status.status === "cancelled") {
          task.status = "cancelled";
          break;
        }
      } catch (e) {
        task.status = "error";
        task.error =
          e instanceof ApiError ? e.userMessage : "Re-analysis failed.";
        console.error("[Penseed] Single re-analysis poll failed", e);
        break;
      }

      this.renderStatus();
      await sleep(3000);
    }

    // Plugin unloaded mid-poll: the task was detached; do not touch the UI.
    if (this.singleTask !== task) return;

    if (task.status === "completed") {
      await this.renderSingleReanalysisResult(task);
      void this.refreshStaleBadge();
    } else if (task.status === "error") {
      notify(task.error || "Single-chapter re-analysis failed.");
    } else if (task.status === "cancelled") {
      notify("Single-chapter re-analysis cancelled.");
    }

    // 完成后清空任务引用，避免状态栏残留旧的完成信息（单章/批量共用同一状态栏条目）。
    if (this.singleTask === task) {
      this.singleTask = null;
      this.renderStatus();
    }
  }

  private async renderSingleReanalysisResult(
    task: SingleReanalysisTaskState
  ): Promise<void> {
    const result = task.result;
    if (!result) {
      notify("Re-analysis completed but returned no result.");
      return;
    }

    // Phase 0.59 (D8): only refresh the cache when the chapter was FULLY
    // re-analyzed. On a noop the server did NOT re-extract facts, so caching the
    // new text would advance the diff baseline past the facts and compound
    // future gate false negatives.
    if (result.noop !== true) {
      this.rememberContent(task.notePath, task.content);
    }

    const apiUrl = this.settings.apiUrl;
    const token = await this.auth.getAccessToken();
    if (!token) return;

    const built = await this.buildReplayItems(
      apiUrl,
      token,
      task.projectId,
      result.affected_downstream_chapters
    );

    // Fetch the chapter's current foreshadowings & entities so the result modal
    // can list exactly what was extracted. Editing/removal stays on the web app
    // (read-only here). If a list request fails, surface a hint in the modal
    // instead of silently dropping the section (Phase 0.20-07).
    const [fsResult, entityResult] = await Promise.allSettled([
      listForeshadowings(apiUrl, token, task.chapterId, task.projectId),
      listEntities(apiUrl, token, task.projectId, task.chapterId),
    ]);

    const foreshadowings =
      fsResult.status === "fulfilled"
        ? (fsResult.value.items ?? []).map((f) => ({
            text: f.foreshadowing_text_preview ?? "",
            status: typeof f.status === "string" ? f.status : "",
          }))
        : [];
    const entities =
      entityResult.status === "fulfilled"
        ? entityResult.value.map((e) => ({
            name: e.display_name ?? e.canonical_name,
            type: e.entity_type,
          }))
        : [];

    new ReanalysisResultModal(this.app, {
      entityCount: result.entity_count,
      foreshadowingCount: result.foreshadowing_count,
      addedForeshadowings: result.added_foreshadowings,
      deletedForeshadowings: result.deleted_foreshadowings,
      semanticChangedCount: result.semantic_changed_count,
      resolvedCount: result.foreshadowings_resolved,
      partiallyResolved: result.partially_resolved,
      progressed: result.progressed,
      estimatedReplayCredits: result.estimated_replay_credits,
      projectId: task.projectId,
      affected: built.items,
      affectedCount: built.count,
      affectedListUnavailable: built.listChaptersFailed,
      isFirstAnalysis: false,
      unchanged: result.noop === true,
      noopReason: result.noop_reason ?? undefined,
      foreshadowings,
      entities,
      foreshadowingsError: fsResult.status !== "fulfilled",
      entitiesError: entityResult.status !== "fulfilled",
      onBatchReplay: () =>
        this.batchReanalyze(
          apiUrl,
          token,
          task.projectId,
          result.affected_downstream_chapters
        ),
    }).open();
  }

  private async batchReanalyze(
    apiUrl: string,
    token: string,
    projectId: number,
    chapterIds: number[]
  ): Promise<void> {
    // 重复触发防护：已有进行中的批处理任务时，不重复提交，直接打开进度浮窗。
    if (this.singleTask?.status === "running") {
      notify("A single-chapter re-analysis is already running.");
      return;
    }
    if (this.batchTask?.status === "running") {
      notify("A batch re-analysis is already running.");
      this.openBatchProgressModal();
      return;
    }

    // Map chapter id → chapter_number + stale + source_path.
    const numberById = new Map<number, number>();
    const sourcePathById = new Map<number, string>();
    const staleById = new Map<number, boolean>();
    try {
      const chapters = await listChapters(apiUrl, token, projectId);
      for (const c of chapters) {
        if (typeof c.chapter_number === "number") {
          numberById.set(c.id, c.chapter_number);
        }
        if (typeof c.source_path === "string") {
          sourcePathById.set(c.id, c.source_path);
        }
        staleById.set(c.id, c.stale === true);
      }
    } catch (e) {
      console.error("[Penseed] Failed to list chapters for batch reanalysis", e);
    }

    // Resolve the project title so the progress modal can name the project.
    let projectTitle: string | null = null;
    try {
      const projects = await listProjects(apiUrl, token);
      projectTitle = projects.find((p) => p.id === projectId)?.title ?? null;
    } catch (e) {
      console.error("[Penseed] Failed to resolve project title for batch reanalysis", e);
    }

    // Note lookup: exact source_path first, then chapter_number→filename fallback
    // for historical chapters (source_path NULL).
    const noteByPath = new Map<string, TFile>();
    const noteByNumber = new Map<number, TFile>();
    for (const f of this.app.vault.getMarkdownFiles()) {
      noteByPath.set(f.path, f);
      const n = extractChapterNumber(f.basename);
      if (n !== null) noteByNumber.set(n, f);
    }

    // Resume-only: submit chapters that are still stale. Already-processed
    // chapters have stale=False and are filtered out, so the backend's total
    // quota precheck doesn't double-count their credits (when stale info is
    // missing we conservatively submit the full set).
    const staleIds = chapterIds.filter((id) => staleById.get(id) !== false);

    // Order by chapter number ascending, then read each chapter's text once and
    // submit the whole set in a single POST. The backend runs the wave server-side
    // (start_wave → per-chapter deferred reanalysis → end_wave) so the plugin can
    // go offline right after — we only poll for progress.
    const ordered = staleIds
      .map((id) => ({ id, chapterNumber: numberById.get(id) ?? null }))
      .sort((a, b) => (a.chapterNumber ?? 0) - (b.chapterNumber ?? 0));

    const payload: ReanalysisBatchChapter[] = [];
    this.batchSubmittedNotes = [];
    let skippedNoNote = 0;
    for (const { id, chapterNumber } of ordered) {
      const sourcePath = sourcePathById.get(id);
      const note = sourcePath
        ? noteByPath.get(sourcePath)
        : chapterNumber !== null
        ? noteByNumber.get(chapterNumber)
        : undefined;
      if (!note) {
        skippedNoNote++;
        continue;
      }
      try {
        const content = await this.app.vault.read(note);
        payload.push({
          chapter_id: id,
          content,
          previous_content: this.getRememberedContent(note.path),
        });
        // Phase 0.59: submitted chapters are all stale → all full reanalysis,
        // refresh their cache on completion.
        this.batchSubmittedNotes.push({ notePath: note.path, content });
      } catch (e) {
        console.error("[Penseed] Failed to read note for chapter", id, e);
        skippedNoNote++;
      }
    }

    if (payload.length === 0) {
      notify(
        "No chapters to re-analyze (all up to date, or local notes not found)."
      );
      return;
    }

    const started = await withRetry(() =>
      startReanalysisBatch(apiUrl, token, projectId, payload)
    );

    this.batchTask = {
      taskId: started.task_id,
      projectId,
      projectTitle,
      total: started.total ?? payload.length,
      completed: 0,
      failed: 0,
      currentChapterNumber: null,
      currentChapterVolumeNumber: null,
      currentChapterVolumeInternalNumber: null,
      volumeCount: 0,
      status: "running",
      error: null,
      converged: null,
      newStaleChapterIds: [],
      skippedNoNote,
      currentWave: null,
      totalWaves: null,
      stoppedByLimit: null,
      stoppedReason: null,
      remainingStaleCount: null,
      pauseReason: null,
      pendingFanout: null,
    };

    this.renderStatus();
    notify(
      "Batch re-analysis submitted. It runs in the background — check the status bar for progress."
    );
    void this.pollBatchTaskInBackground();
  }

  private async pollBatchTaskInBackground(
    statusFetcher: (
      apiUrl: string,
      token: string,
      taskId: string
    ) => Promise<{
      status: string;
      total: number;
      completed: number;
      failed: number;
      current_chapter: number | null;
      current_chapter_volume_number?: number | null;
      current_chapter_volume_internal_number?: number | null;
      volume_count?: number | null;
      current_wave?: number | null;
      credits_used?: number | null;
      pause_reason?: string | null;
      pending_fanout?: PendingFanout | null;
      error: string | null;
      result?: {
        converged: boolean;
        new_stale_chapter_ids: number[];
        total_waves?: number;
        stopped_by_limit?: boolean;
        stopped_reason?: "converged" | "limit" | "no_content" | "cancelled";
        remaining_stale_count?: number;
        credits_used?: number;
        full_reanalyzed_chapter_numbers?: number[];
        unchanged_chapter_numbers?: number[];
      } | null;
    }> = getReanalysisBatchStatus
  ): Promise<void> {
    const task = this.batchTask;
    if (!task) return;

    const apiUrl = this.settings.apiUrl;
    const token = await this.auth.getAccessToken();
    if (!token) {
      task.status = "error";
      task.error = "Penseed authentication lost. Reconnect in Settings.";
      this.renderStatus();
      this.notifyBatchFinished(task);
      return;
    }

    while (this.batchTask === task && task.status === "running") {
      try {
        const status = await withRetry(() =>
          statusFetcher(apiUrl, token, task.taskId)
        );

        task.total = status.total ?? task.total;
        task.completed = status.completed ?? 0;
        task.failed = status.failed ?? 0;
        task.currentChapterNumber = status.current_chapter ?? null;
        task.currentChapterVolumeNumber = status.current_chapter_volume_number ?? null;
        task.currentChapterVolumeInternalNumber =
          status.current_chapter_volume_internal_number ?? null;
        task.volumeCount = status.volume_count ?? 0;
        task.currentWave = status.current_wave ?? null;

        if (status.status === "completed") {
          const result = status.result ?? {
            converged: true,
            new_stale_chapter_ids: [],
            wave_seq: null,
            max_waves_reached: false,
          };
          task.status = "completed";
          task.converged = result.converged ?? true;
          task.newStaleChapterIds = result.new_stale_chapter_ids ?? [];
          task.totalWaves = status.result?.total_waves ?? null;
          task.stoppedByLimit = status.result?.stopped_by_limit ?? null;
          task.stoppedReason = status.result?.stopped_reason ?? null;
          task.remainingStaleCount = status.result?.remaining_stale_count ?? null;
          // Phase 0.59: 全量重分析章 + 未改章都刷新缓存（noop 章不上锁/不刷缓存）；
          // 未改章当前内容 == 上次全量分析内容，缓存可安全兜底冷缓存（retention OFF）。
          const cacheableNumbers = new Set<number>([
            ...(status.result?.full_reanalyzed_chapter_numbers ?? []),
            ...(status.result?.unchanged_chapter_numbers ?? []),
          ]);
          for (const n of cacheableNumbers) {
            const m = this.syncUploadMap.get(n);
            if (m) this.rememberContent(m.notePath, m.content);
          }
          this.syncUploadMap.clear();
          for (const s of this.batchSubmittedNotes) {
            this.rememberContent(s.notePath, s.content);
          }
          this.batchSubmittedNotes = [];
          break;
        }
        if (status.status === "error") {
          task.status = "error";
          task.error = status.error || "Batch re-analysis failed.";
          break;
        }
        if (status.status === "cancelled") {
          task.status = "cancelled";
          break;
        }
        // Phase 0.55: 大扇出暂停（fanout）需用户决策；限速暂停后台自动 resume，继续轮询即可。
        if (
          status.status === "paused" &&
          (status.pause_reason ?? "rate_limit") === "fanout"
        ) {
          task.status = "paused";
          task.pauseReason = "fanout";
          task.pendingFanout = status.pending_fanout ?? null;
          break;
        }
      } catch (e) {
        // Non-retryable (4xx/402/429) or retries exhausted. Surface and stop.
        task.status = "error";
        task.error =
          e instanceof ApiError ? e.userMessage : "Batch re-analysis failed.";
        console.error("[Penseed] Batch re-analysis poll failed", e);
        break;
      }

      this.renderStatus();
      await sleep(3000);
    }

    // Plugin unloaded mid-poll: the task was detached; do not touch the UI.
    if (this.batchTask !== task) return;

    // Phase 0.55: 大扇出暂停——保留任务引用并弹出决策 UI，等用户点「继续/停在这里」。
    if (task.status === "paused") {
      this.renderStatus();
      notify(
        `Large re-analysis required — ${
          task.pendingFanout?.chapter_count ?? 0
        } downstream chapters. Choose Continue or Stop in the dialog.`
      );
      this.openBatchProgressModal();
      return;
    }

    this.notifyBatchFinished(task);
    void this.refreshStaleBadge();

    // 完成后清空任务引用，避免状态栏残留旧的完成信息（单章/批量共用同一状态栏条目）。
    if (this.batchTask === task) {
      this.batchTask = null;
      this.renderStatus();
    }
  }

  private renderStatus(): void {
    if (!this.batchStatusItem) return;
    const single = this.singleTask;
    const batch = this.batchTask;
    if (single?.status === "running") {
      this.renderSingleStatus();
      return;
    }
    if (batch) {
      this.renderBatchStatus();
      return;
    }
    if (single) {
      this.renderSingleStatus();
      return;
    }
    this.batchStatusItem.hide();
  }

  private renderSingleStatus(): void {
    if (!this.batchStatusItem) return;
    const task = this.singleTask;
    if (!task) {
      this.batchStatusItem.hide();
      return;
    }

    this.batchStatusItem.empty();
    this.batchStatusItem.show();

    const icon = this.batchStatusItem.createSpan({
      cls: "penseed-batch-status-icon",
    });

    if (task.status === "running") {
      setIcon(icon, "loader");
      const chapterNo = task.chapterNumber;
      this.batchStatusItem.createSpan({
        text:
          chapterNo != null
            ? `Re-analyzing ${chapterDualLabel(
                chapterNo,
                task.volumeNumber,
                task.volumeInternalNumber
              )}…`
            : "Re-analyzing…",
      });
      this.batchStatusItem.setAttribute(
        "title",
        "Single-chapter re-analysis in progress"
      );
    } else if (task.status === "completed") {
      setIcon(icon, "check-circle");
      this.batchStatusItem.createSpan({ text: "Re-analysis complete" });
      this.batchStatusItem.setAttribute(
        "title",
        "Single-chapter re-analysis complete"
      );
    } else if (task.status === "error") {
      setIcon(icon, "alert-circle");
      this.batchStatusItem.createSpan({ text: "Re-analysis failed" });
      this.batchStatusItem.setAttribute(
        "title",
        task.error || "Single-chapter re-analysis failed"
      );
    } else {
      setIcon(icon, "ban");
      this.batchStatusItem.createSpan({ text: "Re-analysis cancelled" });
    }
  }

  private renderBatchStatus(): void {
    if (!this.batchStatusItem) return;
    const task = this.batchTask;
    if (!task) {
      this.batchStatusItem.hide();
      return;
    }

    this.batchStatusItem.empty();
    this.batchStatusItem.show();

    const icon = this.batchStatusItem.createSpan({
      cls: "penseed-batch-status-icon",
    });

    if (task.status === "running") {
      setIcon(icon, "loader");
      const total = task.total || 0;
      const completed = task.completed || 0;
      const chapterNo = task.currentChapterNumber;
      const chapterLabel =
        chapterNo != null
          ? chapterDualLabel(
              chapterNo,
              task.currentChapterVolumeNumber,
              task.currentChapterVolumeInternalNumber
            )
          : null;
      const text =
        task.currentWave != null && task.currentWave > 1
          ? chapterLabel
            ? `Re-analyzing ${chapterLabel} · wave ${task.currentWave}…`
            : `Re-analyzing wave ${task.currentWave}…`
          : chapterLabel
            ? `Re-analyzing ${chapterLabel} (${completed}/${total})`
            : `Re-analyzing ${completed}/${total}`;
      this.batchStatusItem.createSpan({ text });
      this.batchStatusItem.setAttribute(
        "title",
        "Batch re-analysis in progress — click for details"
      );
    } else if (task.status === "completed") {
      setIcon(icon, "check-circle");
      const total = task.total || 0;
      const completed = task.completed || 0;
      // 级联跨波次时 completed 累计值会超过用户提交章数，回退到 total。
      const didCascade = (task.totalWaves ?? 1) > 1;
      const analyzedCount = didCascade ? total : completed;
      this.batchStatusItem.createSpan({
        text: `Re-analysis done: ${analyzedCount} chapters`,
      });
      this.batchStatusItem.setAttribute(
        "title",
        "Batch re-analysis complete — click for results"
      );
    } else if (task.status === "error") {
      setIcon(icon, "alert-circle");
      this.batchStatusItem.createSpan({ text: "Re-analysis failed" });
      this.batchStatusItem.setAttribute(
        "title",
        task.error || "Batch re-analysis failed"
      );
    } else if (task.status === "paused") {
      setIcon(icon, "alert-circle");
      const count = task.pendingFanout?.chapter_count ?? 0;
      this.batchStatusItem.createSpan({
        text: `Review needed — ${count} chapters`,
      });
      this.batchStatusItem.setAttribute(
        "title",
        "Large re-analysis paused — click to continue or stop"
      );
    } else {
      setIcon(icon, "ban");
      this.batchStatusItem.createSpan({ text: "Re-analysis cancelled" });
    }
  }

  private notifyBatchFinished(task: ReanalysisBatchTaskState): void {
    if (task.status === "completed") {
      const waves = `${task.totalWaves ?? 1} wave${(task.totalWaves ?? 1) === 1 ? "" : "s"}`;
      if (task.stoppedReason === "limit") {
        notify(
          `Analysis stopped at the safety limit after ${waves} — ${
            task.remainingStaleCount ?? 0
          } chapters still need review. (Edit them, or raise max_waves.)`
        );
        return;
      }
      if (task.stoppedReason === "no_content") {
        notify(
          `Analysis done, but ${
            task.remainingStaleCount ?? 0
          } chapters are still outdated — re-paste their text to finish.`
        );
        return;
      }
      if (task.stoppedReason === "converged") {
        notify(`Analysis complete — converged after ${waves}. All chapters are up to date.`);
        return;
      }
      // 手动「Batch re-analyze outdated chapters」路径（无级联富结果）。
      const parts: string[] = [`Re-analysis done: ${task.completed} chapters`];
      if (task.skippedNoNote > 0) {
        parts.push(`${task.skippedNoNote} skipped (no local note)`);
      }
      if (task.failed > 0) {
        parts.push(`${task.failed} failed`);
      }
      notify(parts.join(", ") + ".");
    } else if (task.status === "error") {
      notify(task.error || "Batch re-analysis failed.");
    } else if (task.status === "cancelled") {
      notify("Batch re-analysis cancelled.");
    }
  }

  private openBatchProgressModal(): void {
    if (!this.batchTask) {
      notify("No batch re-analysis task in progress.");
      return;
    }
    new BatchProgressModal(
      this.app,
      () => this.batchTask,
      async () => {
        const task = this.batchTask;
        if (!task || task.status !== "running") return;
        const token = await this.auth.getAccessToken();
        if (!token) return;
        try {
          await cancelReanalysisBatch(this.settings.apiUrl, token, task.taskId);
        } catch (e) {
          this.notifyError(e);
        }
      },
      () => this.resumeBatchCascade(),
      () => this.stopBatchCascade()
    ).open();
  }

  // Phase 0.55: 用户点「继续」恢复大扇出级联。
  private async resumeBatchCascade(): Promise<void> {
    const task = this.batchTask;
    if (!task || task.status !== "paused") return;
    const token = await this.auth.getAccessToken();
    if (!token) return;
    try {
      await resumeCascade(this.settings.apiUrl, token, task.taskId);
    } catch (e) {
      this.notifyError(e);
      return;
    }
    task.status = "running";
    task.pauseReason = null;
    task.pendingFanout = null;
    this.renderStatus();
    notify("Cascade resumed — re-analyzing downstream chapters.");
    void this.pollBatchTaskInBackground(getBatchAnalysisStatus);
  }

  // Phase 0.55: 用户点「停在这里」中止级联（保留已完成章）。
  private async stopBatchCascade(): Promise<void> {
    const task = this.batchTask;
    if (!task || task.status !== "paused") return;
    const token = await this.auth.getAccessToken();
    if (!token) return;
    try {
      await cancelBatchSyncJob(this.settings.apiUrl, token, task.taskId);
    } catch (e) {
      this.notifyError(e);
    }
    task.status = "cancelled";
    this.renderStatus();
    notify(
      `Re-analysis stopped — ${task.completed} chapter${
        task.completed === 1 ? "" : "s"
      } kept.`
    );
    void this.refreshStaleBadge();
    if (this.batchTask === task) {
      this.batchTask = null;
      this.renderStatus();
    }
  }

  private async reassignFolderProject(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      notify("Open a note first.");
      return;
    }
    const token = await this.auth.getAccessToken();
    if (!token) {
      notify("Please connect to Penseed in Settings first.");
      return;
    }
    let projects: PenseedProject[];
    try {
      projects = await listProjects(this.settings.apiUrl, token);
    } catch (e) {
      this.notifyError(e);
      return;
    }
    if (projects.length === 0) {
      notify("You don't have any projects yet. Create one at Penseed first.");
      return;
    }
    const folderPath = file.parent?.path ?? "";
    const chosen = await this.chooseProject(projects);
    if (chosen === null) return;
    this.settings.folderProjectMap[folderPath] = chosen.id;
    this.settings.lastProjectId = chosen.id;
    await this.saveSettings();
    notify(`"${folderPath || "Vault root"}" now maps to "${chosen.title}".`);
  }

  private resolveFolderForProject(projectId: number): string | null {
    for (const [folder, id] of Object.entries(this.settings.folderProjectMap)) {
      if (id === projectId) return folder;
    }
    return null;
  }

  private async collectManuscriptFiles(
    projectId: number,
    apiUrl: string,
    token: string
  ): Promise<{ files: TFile[]; classified: ClassifiedFile[] }> {
    const folderPath = this.resolveFolderForProject(projectId);
    if (folderPath === null) {
      throw new Error("No folder mapped for this project");
    }
    // 目录边界：folder "MOBY-DICK" 不得误纳 "MOBY-DICK-3-for-test" 的子文件。
    const prefix = folderPath === "" ? "" : folderPath + "/";
    const files = this.app.vault
      .getMarkdownFiles()
      .filter((f) => f.path.startsWith(prefix));
    const excludePaths =
      this.settings.chapterRules[projectId]?.excludePaths ?? [];
    // 分类交由后端权威实现（/api/v1/manuscript/classify）——编号（含罗马数字）
    // 与级联裁决（低密度文件夹 / 前后置锚定）都在 Python 端收敛，插件只做薄壳。
    const classified = await classifyManuscript(apiUrl, token, {
      project_folder: folderPath,
      exclude_paths: excludePaths,
      files: files.map((f) => ({ path: f.path, basename: f.basename })),
    });

    // Phase 7.6: merge the authoritative volume mapping (/manuscript/order) into
    // each classified file, so ClassificationModal groups/sorts by backend volume
    // rather than a local volumeMapping.ts copy.
    const order = await orderManuscript(apiUrl, token, {
      project_folder: folderPath,
      files: files.map((f) => ({ path: f.path, basename: f.basename })),
      persisted_volume_order: this.settings.volumeOrder[projectId] ?? null,
    });
    const orderByPath = new Map(order.map((o) => [o.path, o]));
    for (const c of classified) {
      const o = orderByPath.get(c.path);
      if (o) {
        c.volume_folder = o.volume_folder;
        c.volume_number = o.volume_number;
        c.volume_internal_number = o.volume_internal_number;
      }
    }

    return { files, classified };
  }

  private async buildManuscriptChapters(
    files: TFile[],
    classified: ClassifiedFile[],
    includedPaths: Set<string>,
    projectId: number,
    apiUrl: string,
    token: string
  ): Promise<{ chunks: BatchSyncChapterInput[][]; manualChapterOrder: boolean }> {
    const keptFiles = files.filter((_, i) =>
      includedPaths.has(classified[i].path)
    );
    const kept = classified.filter((c) => includedPaths.has(c.path));

    // Phase 7.6: authoritative volume mapping + numbering + within-volume rank all
    // come from the backend (/manuscript/order). The plugin only submits file
    // paths/basenames and its persisted volume order — no local copy of
    // volumeMapping.ts / chapterNumbering.ts / extractChapterNumber.
    const projectFolder = this.resolveFolderForProject(projectId) ?? "";
    const orderPayload = () => ({
      project_folder: projectFolder,
      files: kept.map((c) => ({ path: c.path, basename: c.basename })),
      persisted_volume_order: this.settings.volumeOrder[projectId] ?? null,
    });
    let order = await orderManuscript(apiUrl, token, orderPayload());
    let manualChapterOrder = false;

    // Let the author confirm/reorder the order (volumes + chapters), then recompute
    // the authoritative numbers against the confirmed order. Single-volume projects
    // are included too (root chapters with volume_folder=null group under folder="").
    if (order.length > 0) {
      const oldFolderNumbers = new Map<string, number>();
      for (const o of order) {
        if (o.volume_folder !== null && !oldFolderNumbers.has(o.volume_folder)) {
          oldFolderNumbers.set(o.volume_folder, o.volume_number ?? 0);
        }
      }
      const confirmed = await this.confirmVolumeOrder(order);
      if (confirmed !== null) {
        const { groups, volumeChanged } = confirmed;
        const confirmedFolders = groups.map((g) => g.folder);
        this.settings.volumeOrder[projectId] = confirmedFolders;
        await this.saveSettings();
        // 卷序变了 → 先修正 volumes 表顺序（reorderVolumes 更新 volumes.volume_number，
        // 这是下方 manual_chapter_order 解析 volume_id 的前置条件）。
        if (volumeChanged) {
          await this.persistVolumeOrder(
            apiUrl,
            token,
            projectId,
            oldFolderNumbers,
            confirmedFolders
          );
        }
        // Phase 7.6：「Confirm order」是用户对弹窗所示顺序的权威确认，无论是否动手
        // 挪章都提交完整手动章序 + 置 manual_chapter_order，让后端在分析前全量重编号。
        // （旧实现仅在 chapterChanged 时才提交，导致 DB 已错序、用户直接确认想恢复时，
        // 后端 auto 模式按 source_path 复用旧错号、无法纠正——必须先挪一下再挪回。）
        manualChapterOrder = true;
        order = await orderManuscript(apiUrl, token, {
          ...orderPayload(),
          persisted_volume_order: confirmedFolders,
          persisted_chapter_order: groups.map((g) => ({
            folder: g.folder,
            paths: g.chapters.map((c) => c.path),
          })),
        });
      }
    }

    const byPath = new Map(order.map((o) => [o.path, o]));
    const chapters: BatchSyncChapterInput[] = [];
    const skippedEmpty: string[] = [];
    this.syncUploadMap.clear();
    for (let i = 0; i < keptFiles.length; i++) {
      const content = await this.app.vault.read(keptFiles[i]);
      const notePath = keptFiles[i].path;
      // 尚未动笔的空章节（占位文件）跳过，否则后端 content 校验 422 会拖垮整本分析。
      if (content.trim() === "") {
        skippedEmpty.push(keptFiles[i].basename);
        continue;
      }
      const ordered = byPath.get(notePath);
      const chapterNumber = ordered?.number ?? null;
      const chapter: BatchSyncChapterInput = {
        chapter_number: chapterNumber,
        title: keptFiles[i].basename,
        content,
        source_path: notePath,
      };
      if (ordered?.volume_number != null) {
        chapter.volume_number = ordered.volume_number;
        chapter.volume_internal_number = ordered.volume_internal_number ?? null;
      }
      // Phase 0.59: only attach previous_content for changed chapters (D6);
      // unchanged chapters short-circuit server-side and never read it.
      const remembered = this.getRememberedContent(notePath);
      if (remembered && remembered.trim() !== content.trim()) {
        chapter.previous_content = remembered;
      }
      chapters.push(chapter);
      if (typeof chapterNumber === "number") {
        this.syncUploadMap.set(chapterNumber, { notePath, content });
      }
    }
    if (skippedEmpty.length > 0) {
      const preview = skippedEmpty.slice(0, 3).join(", ");
      const extra =
        skippedEmpty.length > 3 ? ` (+${skippedEmpty.length - 3} more)` : "";
      notify(
        `Skipped ${skippedEmpty.length} empty chapter${
          skippedEmpty.length === 1 ? "" : "s"
        }: ${preview}${extra}`
      );
    }
    const chunks: BatchSyncChapterInput[][] = [];
    for (let i = 0; i < chapters.length; i += 100) {
      chunks.push(chapters.slice(i, i + 100));
    }
    return { chunks, manualChapterOrder };
  }

  private confirmVolumeOrder(
    order: OrderedManuscriptFile[]
  ): Promise<VolumeOrderResult | null> {
    // Build folder → chapters (path + basename) in backend-computed order. Group
    // order follows the current volume_number; chapter order within a group follows
    // the backend `number` (no local extractChapterNumber). The full group structure
    // is returned so the author can reorder chapters within/across volumes.
    // Root chapters (volume_folder=null) land in a folder="" group; the backend
    // treats an empty folder as "no volume" (no volume_number assigned).
    const byFolder = new Map<
      string,
      { path: string; basename: string; number: number | null }[]
    >();
    const folderNumber = new Map<string, number>();
    for (const o of order) {
      const folder = o.volume_folder ?? "";
      if (!byFolder.has(folder)) {
        byFolder.set(folder, []);
        folderNumber.set(folder, o.volume_number ?? 0);
      }
      byFolder.get(folder)!.push({
        path: o.path,
        basename: o.path.split("/").pop() ?? o.path,
        number: o.number,
      });
    }
    const groups: VolumeOrderGroup[] = [...byFolder.entries()]
      .sort((a, b) => (folderNumber.get(a[0]) ?? 0) - (folderNumber.get(b[0]) ?? 0))
      .map(([folder, members]) => {
        members.sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
        return {
          folder,
          chapters: members.map((m) => ({ path: m.path, basename: m.basename })),
        };
      });

    return new Promise((resolve) => {
      new VolumeOrderModal(this.app, groups, (g) => resolve(g)).open();
    });
  }

  // Phase 7.5/7.6: 用户确认新卷序后，把后端卷 id 按新顺序提交给 reorder 端点。
  // folder → 旧卷号(oldFolderNumbers) → 后端 volume id；newFolders 决定新排序。
  private async persistVolumeOrder(
    apiUrl: string,
    token: string,
    projectId: number,
    oldFolderNumbers: Map<string, number>,
    newFolders: string[]
  ): Promise<void> {
    try {
      const volumes = await listVolumes(apiUrl, token, projectId);
      if (volumes.length < 2) return;
      const idByNumber = new Map<number, number>();
      for (const v of volumes) idByNumber.set(v.volume_number, v.id);
      const volumeIds: number[] = newFolders
        .map((folder) => {
          const oldNumber = oldFolderNumbers.get(folder);
          return oldNumber === undefined
            ? undefined
            : idByNumber.get(oldNumber);
        })
        .filter((id): id is number => id !== undefined);
      if (volumeIds.length > 1) {
        // 同步流程：只换卷号、不重编号章号。章号由批量同步 finalize 的
        // _apply_manual_chapter_order 统一重编号，好让 drift 提示能拿到真实旧号基线。
        await reorderVolumes(apiUrl, token, projectId, volumeIds, false);
      }
    } catch (e) {
      this.notifyError(e);
    }
  }

  private async syncManuscript(): Promise<void> {
    const { apiUrl } = this.settings;
    const token = await this.auth.getAccessToken();
    if (!token) {
      notify("Please connect to Penseed in Settings first.");
      return;
    }
    // 先问用户 sync 哪个项目：多项目 vault 下 lastProjectId 静默决定会把不同项目的章节混在一起。
    let projects: PenseedProject[];
    try {
      projects = await listProjects(apiUrl, token);
    } catch (e) {
      this.notifyError(e);
      return;
    }
    if (projects.length === 0) {
      notify("You don't have any projects yet. Create one at Penseed first.");
      return;
    }
    const chosen = await this.chooseProject(
      projects,
      this.settings.lastProjectId
    );
    if (chosen === null) return;
    const projectId = chosen.id;
    this.settings.lastProjectId = projectId;
    await this.saveSettings();

    // 该项目必须已关联 vault 文件夹，否则无法定位章节范围。
    if (this.resolveFolderForProject(projectId) === null) {
      notify(
        `"${chosen.title}" isn't linked to a folder in this vault yet. ` +
          `Open one of its chapter notes and analyze it once, or run ` +
          `"Change project for this note's folder".`
      );
      return;
    }

    // 0) 分类（廉价，不读内容）→ 预览确认 D
    let collected: { files: TFile[]; classified: ClassifiedFile[] };
    try {
      collected = await this.collectManuscriptFiles(projectId, apiUrl, token);
    } catch (e) {
      notify(
        e instanceof Error
          ? e.message
          : "No folder mapped for this project."
      );
      return;
    }
    const { files, classified } = collected;
    if (files.length === 0) {
      notify("No markdown notes found in the project folder.");
      return;
    }

    const confirmed = await this.confirmClassification(classified);
    if (!confirmed) return;
    const { includedPaths, persistExcludes } = confirmed;
    if (persistExcludes.length > 0) {
      this.settings.chapterRules[projectId] = { excludePaths: persistExcludes };
      await this.saveSettings();
    }

    // Phase 7.5：reference note → /api/reference-docs（不进章节时间线），
    // chapter note → 章节时间线。files/classified 平行数组（collectManuscriptFiles 保证）。
    for (let i = 0; i < classified.length; i++) {
      const c = classified[i];
      if (c.verdict !== "reference" || !includedPaths.has(c.path)) continue;
      try {
        const content = await this.app.vault.read(files[i]);
        await withRetry(() =>
          createReferenceDoc(apiUrl, token, {
            project_id: projectId,
            doc_type: "other",
            title: files[i].basename,
            filename: files[i].basename,
            content,
          })
        );
      } catch (e) {
        this.notifyError(e);
      }
    }

    // 章节路径 = includedPaths 去掉 reference（reference 走独立端点）。
    const chapterIncludedPaths = new Set<string>();
    for (const c of classified) {
      if (c.verdict !== "reference" && includedPaths.has(c.path)) {
        chapterIncludedPaths.add(c.path);
      }
    }

    const { chunks, manualChapterOrder } = await this.buildManuscriptChapters(
      files,
      classified,
      chapterIncludedPaths,
      projectId,
      apiUrl,
      token
    );
    if (chunks.length === 0) {
      notify("No chapters selected.");
      return;
    }

    try {
      // 1) 分片上传：首片 jobId=null 建 job，末片 isLast=true 置 ready
      let jobId: string | null = null;
      for (let i = 0; i < chunks.length; i++) {
        const res = await withRetry(() =>
          uploadBatchSyncChunk(
            apiUrl,
            token,
            projectId,
            jobId,
            i,
            i === chunks.length - 1,
            chunks[i],
            manualChapterOrder
          )
        );
        jobId = res.job_id;
      }

      // 2) 预览分类（零 LLM）：new/unchanged/changed + 漂移提示 + 配额估算
      const preview = await withRetry(() =>
        previewBatchSyncJob(apiUrl, token, projectId, jobId!)
      );

      // 3) 用户确认；取消则中止 job
      const ok = await this.confirmSyncPreview(preview);
      if (!ok) {
        await withRetry(() => cancelBatchSyncJob(apiUrl, token, jobId!));
        return;
      }

      // 4) 启动同步（task_id == job_id）+ 复用轮询
      const started = await withRetry(() =>
        startBatchSyncJob(apiUrl, token, projectId, jobId!)
      );
      this.batchTask = {
        taskId: started.task_id,
        projectId,
        projectTitle: chosen.title,
        total: started.total ?? 0,
        completed: 0,
        failed: 0,
        currentChapterNumber: null,
        currentChapterVolumeNumber: null,
        currentChapterVolumeInternalNumber: null,
        volumeCount: 0,
        status: "running",
        error: null,
        converged: null,
        newStaleChapterIds: [],
        skippedNoNote: 0,
        currentWave: null,
        totalWaves: null,
        stoppedByLimit: null,
        stoppedReason: null,
        remainingStaleCount: null,
        pauseReason: null,
        pendingFanout: null,
      };
      this.renderStatus();
      notify(
        "Manuscript analysis started. It runs in the background — check the status bar for progress."
      );
      void this.pollBatchTaskInBackground(getBatchAnalysisStatus);
    } catch (e) {
      this.notifyError(e);
    }
  }

  private confirmClassification(
    classified: ClassifiedFile[]
  ): Promise<{ includedPaths: Set<string>; persistExcludes: string[] } | null> {
    return new Promise((resolve) => {
      new ClassificationModal(this.app, classified, resolve).open();
    });
  }

  private confirmSyncPreview(preview: BatchSyncPreview): Promise<boolean> {
    return new Promise((resolve) => {
      new SyncPreviewModal(this.app, preview, resolve).open();
    });
  }

  private chooseProject(
    projects: PenseedProject[],
    preferredId?: number | null
  ): Promise<PenseedProject | null> {
    return new Promise((resolve) => {
      new ProjectSuggestModal(this.app, projects, resolve, preferredId).open();
    });
  }

  private confirmReanalysis(
    target: ReanalysisTarget
  ): Promise<ReanalysisDecision> {
    return new Promise((resolve) => {
      new ConfirmReanalysisModal(this.app, target, resolve).open();
    });
  }

  private notifyError(e: unknown): void {
    if (e instanceof ApiError) {
      notify(e.userMessage);
    } else {
      notify("Penseed analysis failed.");
    }
    console.error("[Penseed]", e);
  }

  private async refreshStaleBadge(): Promise<void> {
    const item = this.staleStatusItem;
    if (!item) return;

    const projectId = this.settings.lastProjectId;
    if (!projectId) {
      this.staleChapterIds = [];
      item.hide();
      return;
    }

    const token = await this.auth.getAccessToken();
    if (!token) {
      this.staleChapterIds = [];
      item.hide();
      return;
    }

    let chapters: PenseedChapter[];
    try {
      chapters = await listChapters(this.settings.apiUrl, token, projectId);
    } catch (e) {
      // 拉取失败不打扰用户；保留当前徽章状态，下次成功时刷新。
      return;
    }

    this.staleChapterIds = staleChapterIds(chapters);
    if (this.staleChapterIds.length === 0) {
      item.hide();
      return;
    }

    item.empty();
    const icon = item.createSpan({ cls: "penseed-stale-badge-icon" });
    setIcon(icon, "alert-triangle");
    item.createSpan({ text: staleBadgeText(this.staleChapterIds.length) });
    item.setAttribute(
      "title",
      "Click to see which chapters are out of date and re-analyze them."
    );
    item.show();
  }

  private async openOutdatedChaptersModal(): Promise<void> {
    const projectId = this.settings.lastProjectId;
    if (!projectId) return;
    const apiUrl = this.settings.apiUrl;
    const token = await this.auth.getAccessToken();
    if (!token) return;

    let chapters: PenseedChapter[];
    try {
      chapters = await listChapters(apiUrl, token, projectId);
    } catch (e) {
      this.notifyError(e);
      return;
    }

    const noteTitleByNumber = new Map<number, string>();
    for (const f of this.app.vault.getMarkdownFiles()) {
      const n = extractChapterNumber(f.basename);
      if (n !== null) noteTitleByNumber.set(n, f.basename);
    }

    const items = mapStaleToDisplay(chapters, noteTitleByNumber);
    if (items.length === 0) {
      notify("No outdated chapters.");
      return;
    }

    const ids = staleChapterIds(chapters);
    new OutdatedChaptersModal(this.app, items, () =>
      this.batchReanalyze(apiUrl, token, projectId, ids)
    ).open();
  }
}
