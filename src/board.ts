import { ItemView, WorkspaceLeaf, MarkdownView, TFile, setIcon } from "obsidian";
import type PenseedPlugin from "./main";
import { notify } from "./notify";
import { extractChapterNumber, chapterDualLabel } from "./chapter";
import { buildVolumeNumberMapWithOrder, inferFileVolume } from "./volumeMapping";
import {
  ApiError,
  listProjects,
  listForeshadowingsByProject,
  updateForeshadowingStatus,
  ForeshadowingItem,
  ForeshadowingListByProjectResult,
  PenseedProject,
} from "./api";

export const VIEW_TYPE_FORESHADOWING_BOARD = "penseed-foreshadowing-board";

const COLUMNS: Array<{ status: string; label: string }> = [
  { status: "pending", label: "Pending" },
  { status: "in_progress", label: "In Progress" },
  { status: "resolved", label: "Resolved" },
  { status: "cancelled", label: "Cancelled" },
];

const PRIORITY_LEVELS: Array<{ level: number; label: string }> = [
  { level: 1, label: "Low" },
  { level: 2, label: "Medium" },
  { level: 3, label: "High" },
  { level: 4, label: "Critical" },
];

function truncate(text: string | null | undefined, max = 80): string {
  if (!text) return "";
  return text.length > max ? text.slice(0, max).trimEnd() + "…" : text;
}

function errorMessage(e: unknown): string {
  return e instanceof ApiError ? e.userMessage : "Please try again later.";
}

/**
 * Normalize a string for fuzzy matching: keep only letters and digits,
 * lowercase them, and record each kept character's original index so a match
 * in the normalized string can be mapped back to exact source offsets.
 */
function normalizeForMatch(text: string): {
  normalized: string;
  indices: number[];
} {
  const normalized: string[] = [];
  const indices: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!/[\p{L}\p{N}]/u.test(ch)) continue;
    normalized.push(ch.toLowerCase());
    indices.push(i);
  }
  return { normalized: normalized.join(""), indices };
}

/**
 * Locate `needle` in `content`, returning the exact [from, to) source offsets.
 * Tries, in order: exact match, case-insensitive match, normalized fuzzy match
 * (ignoring whitespace/punctuation/case), then a longest-word token anchor.
 * Returns null only when nothing plausible matches.
 */
function locateMatch(
  content: string,
  needle: string
): { from: number; to: number } | null {
  if (!needle || !content) return null;

  let offset = content.indexOf(needle);
  if (offset !== -1) return { from: offset, to: offset + needle.length };

  offset = content.toLowerCase().indexOf(needle.toLowerCase());
  if (offset !== -1) return { from: offset, to: offset + needle.length };

  const haystack = normalizeForMatch(content);
  const query = normalizeForMatch(needle);

  // Guard against overly short normalized needles, which would match
  // spuriously all over a long chapter.
  if (query.normalized.length >= 6) {
    const normOffset = haystack.normalized.indexOf(query.normalized);
    if (normOffset !== -1) {
      return {
        from: haystack.indices[normOffset],
        to: haystack.indices[normOffset + query.normalized.length - 1] + 1,
      };
    }
  }

  // Token-anchor fallback: hop to the longest distinctive word in the preview.
  const tokens = (needle.match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((t) => t.length >= 4)
    .sort((a, b) => b.length - a.length)
    .slice(0, 3);
  for (const token of tokens) {
    const tokenQuery = normalizeForMatch(token);
    const pos = haystack.normalized.indexOf(tokenQuery.normalized);
    if (pos !== -1) {
      return {
        from: haystack.indices[pos],
        to: haystack.indices[pos + tokenQuery.normalized.length - 1] + 1,
      };
    }
  }

  return null;
}

/**
 * Phase 0.13: a simplified kanban board in the plugin. It reuses the web board's
 * exact endpoints (`GET /api/foreshadowing/?project_id=` + `PUT /api/foreshadowing/{id}`),
 * so the backend `status` field is the single source of truth and both ends stay
 * in sync. Cards show only the preview + priority + chapter; complex operations
 * stay on the web app.
 */
export class ForeshadowingBoardView extends ItemView {
  plugin: PenseedPlugin;
  private items: ForeshadowingItem[] = [];
  private projectId: number | null = null;
  private boardEl: HTMLElement | null = null;
  private tooltipEl: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: PenseedPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_FORESHADOWING_BOARD;
  }

  getDisplayText(): string {
    return "Foreshadowing Board";
  }

  getIcon(): string {
    return "layout-grid";
  }

  async onOpen(): Promise<void> {
    this.projectId = this.plugin.settings.lastProjectId;
    await this.loadBoard();
  }

  async onClose(): Promise<void> {
    this.hideTooltip();
    this.tooltipEl?.remove();
    this.tooltipEl = null;
    this.contentEl.empty();
  }

  refresh(): void {
    void this.loadBoard();
  }

  private async loadBoard(): Promise<void> {
    const container = this.contentEl;
    container.empty();
    container.addClass("penseed-board");

    const token = await this.plugin.auth.getAccessToken();
    if (!token) {
      this.renderAuthRequired();
      return;
    }

    let projects: PenseedProject[];
    try {
      projects = await listProjects(this.plugin.settings.apiUrl, token);
    } catch (e) {
      this.renderError(e);
      return;
    }

    if (projects.length === 0) {
      this.renderNoProjects();
      return;
    }

    if (
      this.projectId === null ||
      !projects.some((p) => p.id === this.projectId)
    ) {
      this.projectId = projects[0].id;
    }

    this.renderHeader(projects);
    this.renderLegend();
    this.boardEl = container.createDiv({ cls: "penseed-board-columns" });
    this.boardEl.createDiv({
      cls: "penseed-board-loading",
      text: "Loading foreshadowings…",
    });

    let result: ForeshadowingListByProjectResult;
    try {
      result = await listForeshadowingsByProject(
        this.plugin.settings.apiUrl,
        token,
        this.projectId
      );
    } catch (e) {
      this.renderBoardError(e);
      return;
    }

    this.items = result.items ?? [];
    this.renderColumns();
  }

  private renderHeader(projects: PenseedProject[]): void {
    const header = this.contentEl.createDiv({ cls: "penseed-board-header" });

    const select = header.createEl("select", { cls: "dropdown" });
    for (const p of projects) {
      select.createEl("option", { text: p.title, value: String(p.id) });
    }
    select.value = String(this.projectId);
    select.addEventListener("change", () => {
      this.projectId = Number(select.value);
      this.plugin.settings.lastProjectId = this.projectId;
      void this.plugin.saveSettings();
      void this.loadBoard();
    });

    const refreshBtn = header.createEl("button", {
      cls: "penseed-board-refresh",
    });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.setAttribute("aria-label", "Refresh board");
    refreshBtn.addEventListener("click", () => {
      void this.loadBoard();
    });
  }

  private renderLegend(): void {
    const legend = this.contentEl.createDiv({ cls: "penseed-board-legend" });
    for (const p of PRIORITY_LEVELS) {
      const item = legend.createDiv({ cls: "penseed-board-legend-item" });
      item.createSpan({
        cls: `penseed-priority-dot penseed-priority-${p.level}`,
      });
      item.createSpan({ cls: "penseed-board-legend-label", text: p.label });
    }
  }

  private renderColumns(): void {
    if (!this.boardEl) return;
    this.boardEl.empty();

    for (const col of COLUMNS) {
      const columnEl = this.boardEl.createDiv({ cls: "penseed-col" });
      columnEl.dataset.status = col.status;

      const headerEl = columnEl.createDiv({ cls: "penseed-col-header" });
      headerEl.createSpan({ cls: "penseed-col-title", text: col.label });
      headerEl.createSpan({ cls: "penseed-col-count", text: "0" });

      columnEl.createDiv({ cls: "penseed-col-body" });

      columnEl.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        columnEl.addClass("penseed-col-dragover");
      });
      columnEl.addEventListener("dragleave", (e) => {
        if (!columnEl.contains(e.relatedTarget as Node)) {
          columnEl.removeClass("penseed-col-dragover");
        }
      });
      columnEl.addEventListener("drop", (e) => {
        e.preventDefault();
        columnEl.removeClass("penseed-col-dragover");
        const idRaw = e.dataTransfer?.getData("text/plain");
        if (idRaw) {
          void this.handleDrop(Number(idRaw), col.status);
        }
      });
    }

    for (const item of this.items) {
      this.appendCard(item);
    }

    this.updateColumnCounts();
  }

  private appendCard(item: ForeshadowingItem): void {
    if (!this.boardEl) return;
    const status = item.status ?? "pending";
    const bodyEl = this.boardEl.querySelector<HTMLElement>(
      `.penseed-col[data-status="${status}"] .penseed-col-body`
    );
    if (!bodyEl) return;

    const card = bodyEl.createDiv({ cls: "penseed-card" });
    card.draggable = true;
    card.dataset.id = String(item.id);

    const topEl = card.createDiv({ cls: "penseed-card-top" });
    const dotCls =
      item.priority !== null && item.priority !== undefined
        ? `penseed-priority-dot penseed-priority-${item.priority}`
        : "penseed-priority-dot";
    topEl.createSpan({ cls: dotCls });
    topEl.createSpan({
      cls: "penseed-card-text",
      text: truncate(item.foreshadowing_text_preview),
    });

    const openWebBtn = topEl.createEl("button", { cls: "penseed-card-web" });
    setIcon(openWebBtn, "external-link");
    openWebBtn.setAttribute("aria-label", "Open in Penseed");
    openWebBtn.setAttribute(
      "title",
      "Open this foreshadowing in the Penseed web app"
    );
    openWebBtn.addEventListener("mousedown", (e) => {
      e.stopPropagation();
    });
    openWebBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.openInWeb(item);
    });

    const chapter = item.chapter;
    let chapterLabel: string | null = null;
    if (chapter) {
      const title = chapter.title ?? null;
      const numLabel =
        chapter.chapter_number != null
          ? chapterDualLabel(
              chapter.chapter_number,
              chapter.volume_number ?? null,
              chapter.volume_internal_number ?? null
            )
          : null;
      chapterLabel = title
        ? numLabel
          ? `${numLabel}: ${title}`
          : title
        : numLabel;
    }
    if (chapterLabel) {
      card.createDiv({ cls: "penseed-card-chapter", text: chapterLabel });
    }

    card.addEventListener("dragstart", (e) => {
      e.dataTransfer?.setData("text/plain", String(item.id));
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      card.addClass("penseed-card-dragging");
    });
    card.addEventListener("dragend", () => {
      card.removeClass("penseed-card-dragging");
    });
    card.addEventListener("mouseenter", () => {
      this.showTooltip(item, card);
    });
    card.addEventListener("mouseleave", () => {
      this.hideTooltip();
    });
    card.addEventListener("dblclick", () => {
      void this.openAndHighlight(item);
    });
  }

  private showTooltip(item: ForeshadowingItem, card: HTMLElement): void {
    const text = item.foreshadowing_text_preview || "";
    const analysis = (item.analysis || "").trim();
    // Surface a tooltip when the card truncates the text, or when there's an
    // analysis to reveal beyond the visible quote.
    const textTruncated = text.length > 80;
    if (!textTruncated && !analysis) return;

    if (!this.tooltipEl) {
      this.tooltipEl = document.body.createDiv({ cls: "penseed-card-tooltip" });
    }
    const tooltip = this.tooltipEl;
    tooltip.empty();
    tooltip.removeClass("is-visible");
    if (!tooltip.isConnected) document.body.appendChild(tooltip);

    if (textTruncated) {
      tooltip.createDiv({ cls: "penseed-tooltip-label", text: "Foreshadowing text" });
      tooltip.createDiv({ text });
    }
    if (analysis) {
      tooltip.createDiv({ cls: "penseed-tooltip-label", text: "Analysis" });
      tooltip.createDiv({ cls: "penseed-tooltip-analysis", text: analysis });
    }

    const rect = card.getBoundingClientRect();
    const tipRect = tooltip.getBoundingClientRect();

    // Keep the tooltip clear of the "open in web" button: right-align it to the
    // button's left edge when present, otherwise the card's right edge. Expand
    // leftwards so it never overflows the right edge of the viewport.
    let rightEdge = rect.right;
    const openWebBtn = card.querySelector<HTMLElement>(".penseed-card-web");
    if (openWebBtn) {
      rightEdge = openWebBtn.getBoundingClientRect().left - 4;
    }
    let left = rightEdge - tipRect.width;
    left = Math.max(8, left);

    // Keep the tooltip's top from rising above the card (avoids the header),
    // but pull it back up if it would overflow the bottom of the viewport.
    let top = rect.top;
    top = Math.min(top, window.innerHeight - tipRect.height - 8);
    top = Math.max(8, top);

    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
    tooltip.addClass("is-visible");
  }

  private hideTooltip(): void {
    this.tooltipEl?.removeClass("is-visible");
  }

  /**
   * Resolve the local note for a foreshadowing's chapter.
   *
   * Single-volume projects keep the legacy "chapter_number == filename number"
   * path. Multi-volume projects can't: the backend assigns a GLOBAL chapter_number
   * (monotonic across volumes) while each filename carries only its volume-internal
   * number. There we match on (volume_number + title), since the title is the note
   * basename and the volume disambiguates colliding basenames like "chapter1".
   */
  private resolveNote(item: ForeshadowingItem): TFile | null {
    const projectId = this.projectId;
    if (projectId === null) return null;
    const folderMap = this.plugin.settings.folderProjectMap ?? {};
    const mappedFolders = Object.keys(folderMap).filter(
      (folder) => folderMap[folder] === projectId
    );
    const projectFolder = mappedFolders[0] ?? "";

    const chapter = item.chapter;
    const chapterNumber = chapter?.chapter_number;
    const chapterTitle = chapter?.title;
    const volumeNumber = chapter?.volume_number;

    const files = this.app.vault.getMarkdownFiles();

    // Multi-volume: resolve by (volume_number + basename). `inferFileVolume`
    // already scopes files to the project folder (outside → volume null).
    // NOTE: do NOT `return null` here when the loop misses — a single-volume
    // project still has a volume_number (e.g. 1) while its notes sit at the
    // project root, so the volume map is empty and no file matches; fall
    // through to the legacy chapter_number path below.
    if (typeof volumeNumber === "number" && chapterTitle) {
      const volumeMap = buildVolumeNumberMapWithOrder(
        projectFolder,
        files.map((f) => f.path),
        this.plugin.settings.volumeOrder[projectId]
      );
      for (const f of files) {
        if (f.basename !== chapterTitle) continue;
        const info = inferFileVolume(projectFolder, f.path, volumeMap);
        if (info.volumeNumber !== volumeNumber) continue;
        return f;
      }
    }

    // Legacy single-volume: filename number == global chapter_number.
    if (typeof chapterNumber !== "number") return null;
    for (const f of files) {
      const n = extractChapterNumber(f.basename);
      if (n !== chapterNumber) continue;
      const parent = f.parent?.path ?? "";
      // Project isolation: chapter numbers collide across projects (both have a
      // "Chapter 1"). Only accept notes under folders mapped to THIS project.
      if (mappedFolders.length > 0) {
        const belongs = mappedFolders.some(
          (folder) => parent === folder || parent.startsWith(folder + "/")
        );
        if (!belongs) continue;
      }
      return f;
    }
    return null;
  }

  private openInWeb(item: ForeshadowingItem): void {
    if (this.projectId === null) return;
    const webUrl = this.plugin.settings.webUrl.replace(/\/+$/, "");
    window.open(
      `${webUrl}/projects/${this.projectId}?tab=foreshadowing&foreshadowing_id=${item.id}`,
      "_blank"
    );
  }

  private async openAndHighlight(item: ForeshadowingItem): Promise<void> {
    const chapter = item.chapter;
    if (!chapter || (typeof chapter.chapter_number !== "number" && !chapter.title)) {
      notify("This foreshadowing has no chapter — open it on the web.");
      return;
    }

    const note = this.resolveNote(item);
    if (!note) {
      notify("No local note matched this chapter in this project.");
      return;
    }

    // Open in a tab leaf (not this board leaf, which can't host Markdown).
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.openFile(note);

    const text = item.foreshadowing_text_preview;
    if (!text || !text.trim()) return;

    let content: string;
    try {
      content = await this.app.vault.read(note);
    } catch {
      return;
    }

    const view = leaf.view;
    if (!(view instanceof MarkdownView)) return;

    // Fuzzy-locate the sentence: exact → case-insensitive → normalized →
    // token-anchor, each step mapping back to exact source offsets.
    const match = locateMatch(content, text);
    if (!match) {
      notify("Original text was edited — opened the chapter without highlighting.");
      return;
    }

    // The first open from an empty leaf resolves before the editor's document
    // is loaded; wait until it catches up before selecting, otherwise the
    // selection lands on an empty editor and is silently dropped.
    await this.waitForEditorReady(view, content.length);

    const editor = view.editor;
    const from = editor.offsetToPos(match.from);
    const to = editor.offsetToPos(match.to);
    editor.setSelection(from, to);
    editor.scrollIntoView({ from, to }, true);
  }

  private async waitForEditorReady(view: MarkdownView, minLength: number): Promise<void> {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (view.editor.getValue().length >= minLength) return;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }

  private async handleDrop(id: number, newStatus: string): Promise<void> {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    const oldStatus = item.status ?? "pending";
    if (oldStatus === newStatus) return;

    // Optimistic reorder: move the card into the target column immediately,
    // then persist. On failure the whole board is reloaded to roll back.
    const targetBody = this.boardEl?.querySelector(
      `.penseed-col[data-status="${newStatus}"] .penseed-col-body`
    ) as HTMLElement | null;
    const cardEl = this.boardEl?.querySelector(
      `.penseed-card[data-id="${id}"]`
    ) as HTMLElement | null;
    if (targetBody && cardEl) {
      targetBody.appendChild(cardEl);
      item.status = newStatus;
      this.updateColumnCounts();
    }

    const token = await this.plugin.auth.getAccessToken();
    if (!token) {
      notify("Please connect to Penseed in Settings first.");
      await this.loadBoard();
      return;
    }

    try {
      await updateForeshadowingStatus(
        this.plugin.settings.apiUrl,
        token,
        id,
        newStatus
      );
    } catch (e) {
      notify(
        e instanceof ApiError
          ? e.userMessage
          : "Failed to update foreshadowing status."
      );
      await this.loadBoard();
    }
  }

  private updateColumnCounts(): void {
    if (!this.boardEl) return;
    for (const col of COLUMNS) {
      const countEl = this.boardEl.querySelector<HTMLElement>(
        `.penseed-col[data-status="${col.status}"] .penseed-col-count`
      );
      if (!countEl) continue;
      const count = this.boardEl.querySelectorAll(
        `.penseed-col[data-status="${col.status}"] .penseed-card`
      ).length;
      countEl.textContent = String(count);
    }
  }

  private renderAuthRequired(): void {
    const box = this.contentEl.createDiv({ cls: "penseed-board-empty" });
    box.createDiv({ cls: "penseed-board-empty-title", text: "Connect to Penseed" });
    box.createDiv({
      cls: "penseed-board-empty-text",
      text: "Sign in to Penseed in Settings to see your foreshadowing board.",
    });
    const btn = box.createEl("button", { text: "Open Settings", cls: "mod-cta" });
    btn.addEventListener("click", () => {
      try {
        const setting = (this.app as unknown as {
          setting?: { open: () => void; openTabById?: (id: string) => void };
        }).setting;
        if (setting?.open) {
          setting.open();
          setting.openTabById?.("penseed");
          return;
        }
      } catch {
        // fall through to Notice
      }
      notify("Open Settings → Penseed to connect.");
    });
  }

  private renderNoProjects(): void {
    const box = this.contentEl.createDiv({ cls: "penseed-board-empty" });
    box.createDiv({ cls: "penseed-board-empty-title", text: "No projects yet" });
    box.createDiv({
      cls: "penseed-board-empty-text",
      text: "Create a project in Penseed first, then open the board here.",
    });
    const btn = box.createEl("button", { text: "Open Penseed", cls: "mod-cta" });
    btn.addEventListener("click", () => {
      const webUrl = this.plugin.settings.webUrl.replace(/\/+$/, "");
      window.open(webUrl, "_blank");
    });
  }

  private renderError(e: unknown): void {
    const box = this.contentEl.createDiv({ cls: "penseed-board-empty" });
    box.createDiv({ cls: "penseed-board-empty-title", text: "Something went wrong" });
    box.createDiv({ cls: "penseed-board-empty-text", text: errorMessage(e) });
  }

  private renderBoardError(e: unknown): void {
    if (!this.boardEl) return;
    this.boardEl.empty();
    const box = this.boardEl.createDiv({ cls: "penseed-board-empty" });
    box.createDiv({
      cls: "penseed-board-empty-title",
      text: "Couldn't load the board",
    });
    box.createDiv({ cls: "penseed-board-empty-text", text: errorMessage(e) });
    const btn = box.createEl("button", { text: "Retry", cls: "mod-cta" });
    btn.addEventListener("click", () => {
      void this.loadBoard();
    });
  }
}
