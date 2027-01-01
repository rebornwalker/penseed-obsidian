import { App, Modal, setIcon } from "obsidian";
import { ApiError, BatchSyncPreview, ChangedChapterDetail, PendingFanout } from "./api";
import { notify } from "./notify";
import type { StaleDisplayItem } from "./stale";
import type { ClassifiedFile, ManuscriptVerdict } from "./api";
import { chapterDualLabel } from "./chapter";

export interface ReplayItem {
  chapterNumber: number;
  noteTitle: string | null;
  volumeNumber: number | null;
  volumeInternalNumber: number | null;
}

export interface ReanalysisBatchTaskState {
  taskId: string;
  projectId: number;
  projectTitle: string | null;
  total: number;
  completed: number;
  failed: number;
  currentChapterNumber: number | null;
  // Phase 7.5: 卷内双标签（整本同步路径提供，多卷项目显示 Vol M · Ch K）。
  currentChapterVolumeNumber: number | null;
  currentChapterVolumeInternalNumber: number | null;
  volumeCount: number;
  status: "running" | "paused" | "completed" | "error" | "cancelled";
  error: string | null;
  converged: boolean | null;
  newStaleChapterIds: number[];
  skippedNoNote: number;
  // Phase 0.55: 级联富结果（仅整本同步路径提供）。
  currentWave: number | null;
  totalWaves: number | null;
  stoppedByLimit: boolean | null;
  stoppedReason: "converged" | "limit" | "no_content" | "cancelled" | null;
  remainingStaleCount: number | null;
  // Phase 0.55: 大扇出暂停决策态。
  pauseReason: "fanout" | "rate_limit" | null;
  pendingFanout: PendingFanout | null;
}

export interface ForeshadowingSummaryItem {
  text: string;
  status: string;
}

export interface EntitySummaryItem {
  name: string;
  type: string;
}

export interface ReanalysisSummary {
  entityCount: number;
  foreshadowingCount: number;
  addedForeshadowings: number;
  deletedForeshadowings: number;
  semanticChangedCount: number;
  resolvedCount: number;
  partiallyResolved: number;
  progressed: number;
  estimatedReplayCredits: number;
  projectId: number;
  affected: ReplayItem[];
  affectedCount?: number;
  affectedListUnavailable?: boolean;
  isFirstAnalysis: boolean;
  unchanged?: boolean;
  noopReason?: string;
  foreshadowings: ForeshadowingSummaryItem[];
  entities: EntitySummaryItem[];
  foreshadowingsError?: boolean;
  entitiesError?: boolean;
  onBatchReplay?: () => Promise<void>;
}

export const WEB_BASE_URL = "https://penseed.app";

function plural(n: number): string {
  return n === 1 ? "" : "s";
}

function parsePosInt(value: string): number | null {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

/**
 * Install a draggable resize handle on the bottom-right corner of a modal.
 * Returns a cleanup function to call in onClose. Mirrors AnalysisReviewModal's
 * resize behaviour so every Penseed modal is resizable the same way.
 */
function installModalResize(modal: Modal): () => void {
  const modalEl = modal.modalEl;
  const handle = modalEl.createDiv({ cls: "penseed-resize-handle" });

  let startX = 0;
  let startY = 0;
  let startWidth = 0;
  let startHeight = 0;
  let didResize = false;

  const onMove = (ev: MouseEvent): void => {
    didResize = true;
    const width = Math.min(
      window.innerWidth - 16,
      Math.max(360, startWidth + (ev.clientX - startX))
    );
    const height = Math.min(
      window.innerHeight - 16,
      Math.max(280, startHeight + (ev.clientY - startY))
    );
    modalEl.style.width = `${width}px`;
    modalEl.style.height = `${height}px`;
  };

  const stop = (): void => {
    document.body.classList.remove("penseed-resizing");
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", stop);
    // 点了一下没拖动：恢复默认尺寸，避免残留 user-resized class 让列表永久展开。
    if (!didResize) {
      modalEl.setCssProps({ width: "", height: "" });
      modalEl.removeClass("penseed-user-resized");
    }
  };

  handle.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    startX = ev.clientX;
    startY = ev.clientY;
    startWidth = modalEl.offsetWidth;
    startHeight = modalEl.offsetHeight;
    didResize = false;
    // 先钉住当前尺寸再加 class：.penseed-user-resized 会把 max-height:80vh 和
    // 列表 max-height:12em 都改成 none，若 addClass 前不固定内联尺寸，mousedown
    // 瞬间 modal 就跳到内容自然高度；手滑松手后更会卡死在视口外、无法再操作。
    modalEl.style.width = `${startWidth}px`;
    modalEl.style.height = `${startHeight}px`;
    modalEl.addClass("penseed-user-resized");
    document.body.classList.add("penseed-resizing");
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", stop);
  });

  return stop;
}

/**
 * Install a maximize / restore-size toggle button on the top-right corner of a
 * modal (next to the native close button). First click pins the modal to
 * near-viewport size and lifts the list height caps; second click restores the
 * previous size. Returns a cleanup function to call in onClose.
 */
export function installModalMaximize(modal: Modal): () => void {
  const modalEl = modal.modalEl;
  const btn = modalEl.createEl("button", {
    cls: "penseed-maximize-button",
    attr: { "aria-label": "Maximize", title: "Maximize" },
  });
  setIcon(btn, "maximize");

  let maximized = false;
  let savedWidth = "";
  let savedHeight = "";

  const onClick = (): void => {
    if (!maximized) {
      savedWidth = modalEl.style.width;
      savedHeight = modalEl.style.height;
      modalEl.setCssProps({ width: "calc(100vw - 24px)", height: "calc(100vh - 24px)" });
      modalEl.addClass("penseed-modal-maximized");
      setIcon(btn, "minimize");
      btn.setAttr("aria-label", "Restore size");
      btn.setAttr("title", "Restore size");
      maximized = true;
    } else {
      modalEl.setCssProps({ width: savedWidth, height: savedHeight });
      modalEl.removeClass("penseed-modal-maximized");
      setIcon(btn, "maximize");
      btn.setAttr("aria-label", "Maximize");
      btn.setAttr("title", "Maximize");
      maximized = false;
    }
  };

  btn.addEventListener("click", onClick);

  return () => {
    btn.remove();
  };
}

export class ReanalysisResultModal extends Modal {
  private summary: ReanalysisSummary;
  private resizeCleanup: (() => void) | null = null;
  private maximizeCleanup: (() => void) | null = null;

  constructor(app: App, summary: ReanalysisSummary) {
    super(app);
    this.summary = summary;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl.addClass("penseed-result-modal");
    contentEl.addClass("penseed-result");
    this.resizeCleanup = installModalResize(this);
    this.maximizeCleanup = installModalMaximize(this);

    contentEl.createEl("h2", {
      text: this.summary.isFirstAnalysis
        ? "Penseed Analysis"
        : "Penseed Reanalysis",
    });

    if (!this.summary.isFirstAnalysis) {
      const warn = contentEl.createDiv();
      warn.addClass("penseed-project-report-warning");
      const title = warn.createDiv({
        text: "Heads up — project reports are now manual",
      });
      title.addClass("penseed-warning-title");
      warn.createDiv({
        text: "This re-analysis refreshed this chapter's elements, foreshadowings, and resolutions only. The slower project-wide checks — element conflicts, World State, and rules — no longer run automatically, so re-analysis stays fast and doesn't burn extra AI credits. To keep those reports in sync, open the web app and run them yourself. Until then, they may be out of date.",
      });
    }

    if (this.summary.unchanged) {
      const wordingOnly =
        this.summary.noopReason === "semantic unchanged (wording-only)";
      const notice = contentEl.createDiv({
        text: wordingOnly
          ? "Only your wording changed — the meaning is unchanged, so Penseed skipped the full re-run. No downstream chapters are affected: your story is consistent, safe to continue."
          : "This chapter hasn't changed since your last analysis, so Penseed skipped the re-run. Your notes are already up to date — no credits were used, and no downstream chapters are affected.",
      });
      notice.addClass("penseed-unchanged-notice");
    }

    contentEl.createDiv({
      text: `${this.summary.entityCount} element${plural(
        this.summary.entityCount
      )}, ${this.summary.foreshadowingCount} foreshadowing${plural(
        this.summary.foreshadowingCount
      )}`,
    });

    if (
      !this.summary.isFirstAnalysis &&
      (this.summary.addedForeshadowings > 0 ||
        this.summary.deletedForeshadowings > 0)
    ) {
      contentEl.createDiv({
        text: `+${this.summary.addedForeshadowings} added / -${this.summary.deletedForeshadowings} removed`,
      });
    }

    if (this.summary.semanticChangedCount > 0) {
      contentEl.createDiv({
        text: `${this.summary.semanticChangedCount} foreshadowing${plural(
          this.summary.semanticChangedCount
        )} changed meaning`,
      });
    }

    const resolutionParts: string[] = [];
    if (this.summary.resolvedCount > 0) {
      resolutionParts.push(`${this.summary.resolvedCount} fully resolved`);
    }
    if (this.summary.partiallyResolved > 0) {
      resolutionParts.push(
        `${this.summary.partiallyResolved} partially resolved`
      );
    }
    if (this.summary.progressed > 0) {
      resolutionParts.push(`${this.summary.progressed} progressed`);
    }
    if (resolutionParts.length > 0) {
      contentEl.createDiv({ text: resolutionParts.join(" · ") });
    }

    // Read-only listing of what this chapter extracted. Editing/removal stays
    // on the web app, so we call that out prominently rather than offer controls.
    const hasItems =
      this.summary.foreshadowings.length > 0 || this.summary.entities.length > 0;
    if (hasItems) {
      const manageNotice = contentEl.createDiv({
        text: "These items are read-only here. Edit or remove foreshadowings and elements on the Penseed web app.",
      });
      manageNotice.addClass("penseed-manage-notice");
    }

    if (this.summary.foreshadowingsError) {
      const hint = contentEl.createDiv({
        text: "Couldn't load this chapter's foreshadowings. Open the web app to review them.",
      });
      hint.addClass("penseed-manage-notice");
    }

    if (this.summary.foreshadowings.length > 0) {
      contentEl.createEl("h3", { text: "Foreshadowings" });
      const fsList = contentEl.createEl("ul");
      fsList.addClass("penseed-item-list");
      fsList.addClass("penseed-grow");
      for (const f of this.summary.foreshadowings) {
        const li = fsList.createEl("li");
        li.addClass("penseed-item-row");
        li.createSpan({ text: f.text || "(untitled)" });
        if (f.status) {
          li.createSpan({ text: f.status, cls: "penseed-status-tag" });
        }
      }
    }

    if (this.summary.entitiesError) {
      const hint = contentEl.createDiv({
        text: "Couldn't load this chapter's elements. Open the web app to review them.",
      });
      hint.addClass("penseed-manage-notice");
    }

    if (this.summary.entities.length > 0) {
      contentEl.createEl("h3", { text: "Elements" });
      const entList = contentEl.createEl("ul");
      entList.addClass("penseed-item-list");
      entList.addClass("penseed-item-list-horizontal");
      for (const e of this.summary.entities) {
        const li = entList.createEl("li");
        li.addClass("penseed-item-pill");
        li.createSpan({ text: e.name });
        if (e.type) {
          li.createSpan({ text: e.type, cls: "penseed-status-tag" });
        }
      }
    }

    const affectedCount =
      this.summary.affectedCount ?? this.summary.affected.length;
    if (affectedCount > 0) {
      contentEl
        .createDiv({
          text: `${affectedCount} downstream chapter${plural(
            affectedCount
          )} affected`,
        })
        .addClass("penseed-cta-label");

      // Read-only list of affected chapters. Individual per-row "re-analyze" is
      // deliberately removed: re-analyzing a single stale chapter out of order
      // corrupts downstream state (cascade/butterfly effect). The only action is
      // one batch button that re-analyzes the whole set in chapter order.
      // When the chapter-number mapping couldn't be fetched, we degrade to a
      // count-only summary rather than showing misleading raw ids.
      if (!this.summary.affectedListUnavailable) {
        const list = contentEl.createEl("ul");
        list.addClass("penseed-item-list");
        list.addClass("penseed-grow");
        for (const item of this.summary.affected) {
          const li = list.createEl("li");
          li.addClass("penseed-item-row");
          const chapterLabel = chapterDualLabel(
            item.chapterNumber,
            item.volumeNumber,
            item.volumeInternalNumber
          );
          const label = item.noteTitle
            ? `${chapterLabel} — ${item.noteTitle}`
            : `${chapterLabel} — note not found`;
          li.createSpan({ text: label });
        }
      }

      if (this.summary.onBatchReplay) {
        this.renderBatchReplay(contentEl);
      }
    } else if (!this.summary.unchanged) {
      // Phase 0.22-11: a real re-analysis that found no downstream impact. Give
      // the author an explicit all-clear instead of a silent omission.
      contentEl
        .createDiv({
          text: "No downstream chapters are affected — your story is consistent, safe to continue.",
        })
        .addClass("penseed-unchanged-notice");
    }

    const button = contentEl.createEl("button", { text: "Open Penseed" });
    button.addClass("penseed-open-button");
    button.addEventListener("click", () => {
      window.open(`${WEB_BASE_URL}/projects/${this.summary.projectId}`, "_blank");
      this.close();
    });
  }

  private renderBatchReplay(parent: HTMLElement): void {
    const container = parent.createDiv({ cls: "penseed-batch" });

    const button = container.createEl("button", {
      text: "Batch re-analyze outdated chapters",
    });
    button.addClass("mod-cta");
    button.addClass("penseed-batch-button");

    button.addEventListener("click", () => {
      void (async () => {
        button.disabled = true;
        button.setText("Submitting…");
        try {
          await this.summary.onBatchReplay!();
          // The backend now runs the wave. Close this modal; progress moves to
          // the status bar, and clicking it re-opens a live progress view.
          this.close();
        } catch (e) {
          button.disabled = false;
          button.setText("Batch re-analyze failed — retry");
          notify(
            e instanceof ApiError
              ? e.userMessage
              : "Batch re-analysis failed. Check the Penseed web app for details."
          );
          console.error("[Penseed] Batch re-analysis failed", e);
        }
      })();
    });
  }

  onClose(): void {
    this.resizeCleanup?.();
    this.resizeCleanup = null;
    this.maximizeCleanup?.();
    this.maximizeCleanup = null;
    const { contentEl } = this;
    contentEl.empty();
  }
}

/**
 * Live progress / result view for a background batch-reanalysis task. Subscribes
 * to the plugin's task state via getState and refreshes on an interval, so the
 * author can close and reopen it without interrupting the backend task.
 */
export class BatchProgressModal extends Modal {
  private getState: () => ReanalysisBatchTaskState | null;
  private onCancel: (() => Promise<void>) | null;
  private onResume: (() => Promise<void>) | null;
  private onStop: (() => Promise<void>) | null;
  private interval: number | null = null;
  private resizeCleanup: (() => void) | null = null;

  constructor(
    app: App,
    getState: () => ReanalysisBatchTaskState | null,
    onCancel: (() => Promise<void>) | null = null,
    onResume: (() => Promise<void>) | null = null,
    onStop: (() => Promise<void>) | null = null
  ) {
    super(app);
    this.getState = getState;
    this.onCancel = onCancel;
    this.onResume = onResume;
    this.onStop = onStop;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl.addClass("penseed-result-modal");
    contentEl.addClass("penseed-result");
    this.resizeCleanup = installModalResize(this);
    this.render();
    this.interval = window.setInterval(() => this.render(), 1500);
  }

  onClose(): void {
    if (this.interval !== null) {
      window.clearInterval(this.interval);
      this.interval = null;
    }
    this.resizeCleanup?.();
    this.resizeCleanup = null;
    const { contentEl } = this;
    contentEl.empty();
  }

  private render(): void {
    const state = this.getState();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Batch Re-analysis" });

    if (!state) {
      contentEl.createDiv({ text: "No batch re-analysis task in progress." });
      return;
    }

    if (state.projectTitle) {
      contentEl.createDiv({
        cls: "penseed-batch-project",
        text: `Project: ${state.projectTitle}`,
      });
    }

    const body = contentEl.createDiv({ cls: "penseed-batch-body" });

    if (state.status === "running") {
      const total = state.total || 0;
      const completed = state.completed || 0;
      // 级联（第 2+ 波）时 completed 会累计跨波次超过 total，此时只显示波次，
      // 避免出现「18/16」这类令用户困惑的分数（用户只贴入了 total 章）。
      const runningText =
        state.currentWave != null && state.currentWave > 1
          ? `Re-analyzing wave ${state.currentWave}…`
          : `Re-analyzing ${completed}/${total}`;
      body.createDiv({
        cls: "penseed-batch-status",
        text: runningText,
      });

      const meta = body.createDiv({ cls: "penseed-batch-meta" });
      if (state.currentChapterNumber != null) {
        meta.createDiv({
          cls: "penseed-batch-tag",
          text: chapterDualLabel(
            state.currentChapterNumber,
            state.currentChapterVolumeNumber,
            state.currentChapterVolumeInternalNumber
          ),
        });
      }
      if (state.failed > 0) {
        meta.createDiv({ cls: "penseed-batch-tag", text: `${state.failed} failed` });
      }
    } else if (state.status === "completed") {
      const total = state.total || 0;
      const completed = state.completed || 0;
      // 级联跨波次时 completed 累计值（如 19）会超过用户实际提交的章数（如 16），
      // 这里回退到 total，避免「19 chapters」这类困惑；单波次仍用 completed 以保留失败统计。
      const didCascade = (state.totalWaves ?? 1) > 1;
      const analyzedCount = didCascade ? total : completed;
      body.createDiv({
        cls: "penseed-batch-status",
        text: `${analyzedCount} chapter${plural(analyzedCount)} analyzed`,
      });

      const meta = body.createDiv({ cls: "penseed-batch-meta" });
      if (state.skippedNoNote > 0) {
        meta.createDiv({
          cls: "penseed-batch-tag",
          text: `${state.skippedNoNote} skipped (no local note)`,
        });
      }
      if (state.failed > 0) {
        meta.createDiv({ cls: "penseed-batch-tag", text: `${state.failed} failed` });
      }

      if (state.stoppedReason === "limit") {
        body.createDiv({
          cls: "penseed-batch-detail",
          text: `Stopped at the safety limit after ${
            state.totalWaves ?? 1
          } wave${plural(state.totalWaves ?? 1)} — ${
            state.remainingStaleCount ?? 0
          } chapters still need review.`,
        });
      } else if (state.stoppedReason === "no_content") {
        body.createDiv({
          cls: "penseed-batch-detail",
          text: `Analysis done, but ${
            state.remainingStaleCount ?? 0
          } chapters are still outdated — re-paste their text to finish.`,
        });
      } else if (state.stoppedReason === "converged") {
        body.createDiv({
          cls: "penseed-batch-detail",
          text: `Converged after ${state.totalWaves ?? 1} wave${plural(
            state.totalWaves ?? 1
          )} — all chapters are up to date.`,
        });
      } else if (state.converged === false && state.newStaleChapterIds.length > 0) {
        body.createDiv({
          cls: "penseed-batch-detail",
          text: `${state.newStaleChapterIds.length} more chapter${plural(
            state.newStaleChapterIds.length
          )} are now out of date.`,
        });
      }
    } else if (state.status === "error") {
      body.createDiv({
        cls: "penseed-batch-detail",
        text: state.error || "Batch re-analysis failed.",
      });
    } else if (state.status === "paused") {
      const count =
        state.pendingFanout?.chapter_count ??
        state.pendingFanout?.chapter_ids?.length ??
        0;
      body.createDiv({
        cls: "penseed-batch-status",
        text: `Large re-analysis — ${count} downstream chapter${plural(count)}`,
      });
      body.createDiv({
        cls: "penseed-batch-detail",
        text: `This edit affects about ${count} downstream chapter${plural(
          count
        )}. Continue to re-analyze them all, or stop here?`,
      });

      if (this.onStop || this.onResume) {
        const footer = contentEl.createDiv({ cls: "penseed-batch-footer" });
        if (this.onStop) {
          const stop = footer.createEl("button", { text: "Stop here" });
          stop.addClass("penseed-batch-button");
          stop.addEventListener("click", () => {
            void this.onStop!();
          });
        }
        if (this.onResume) {
          const cont = footer.createEl("button", {
            text: `Continue (${count} chapters)`,
          });
          cont.addClass("penseed-batch-button");
          cont.addClass("penseed-batch-button-primary");
          cont.addEventListener("click", () => {
            void this.onResume!();
          });
        }
      }
    } else {
      body.createDiv({
        cls: "penseed-batch-detail",
        text: "Batch re-analysis cancelled.",
      });
    }

    if (state.status === "running" && this.onCancel) {
      const footer = contentEl.createDiv({ cls: "penseed-batch-footer" });
      const cancel = footer.createEl("button", { text: "Cancel" });
      cancel.addClass("penseed-batch-button");
      cancel.addEventListener("click", () => {
        void this.onCancel!();
      });
    }
  }
}

export type ReanalysisDecision = "overwrite" | "choose-other" | "cancel";

export interface ReanalysisTarget {
  projectTitle: string;
  chapterNumber: number | null;
  chapterTitle: string | null;
  // Phase 7.5: 卷内双标签（后端权威下发的卷内序号，仅格式化展示）。
  volumeNumber: number | null;
  volumeInternalNumber: number | null;
}

/**
 * Confirmation gate shown before an in-place reanalysis overwrites an existing
 * chapter. The plugin maps local notes to Penseed chapters by chapter_number,
 * so a note can silently collide with an existing chapter in the remembered
 * project. This makes the destructive overwrite explicit and offers an escape
 * hatch to re-pick the project.
 */
export class ConfirmReanalysisModal extends Modal {
  private target: ReanalysisTarget;
  private resolve: (decision: ReanalysisDecision) => void;
  private settled = false;

  constructor(
    app: App,
    target: ReanalysisTarget,
    resolve: (decision: ReanalysisDecision) => void
  ) {
    super(app);
    this.target = target;
    this.resolve = resolve;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("penseed-confirm");

    contentEl.createEl("h2", { text: "Chapter already exists" });

    const numberLabel =
      this.target.chapterNumber !== null
        ? chapterDualLabel(
            this.target.chapterNumber,
            this.target.volumeNumber ?? null,
            this.target.volumeInternalNumber ?? null
          )
        : "This chapter";
    const titleLabel = this.target.chapterTitle
      ? ` "${this.target.chapterTitle}"`
      : "";
    contentEl.createDiv({
      text: `Project "${this.target.projectTitle}" already has ${numberLabel}${titleLabel}. Re-analyzing this note will overwrite its existing elements, foreshadowing, and resolution analysis.`,
    });

    const actions = contentEl.createDiv({ cls: "penseed-confirm-actions" });

    const overwriteBtn = actions.createEl("button", {
      text: "Overwrite & Re-analyze",
      cls: "mod-cta",
    });
    overwriteBtn.addEventListener("click", () => this.settle("overwrite"));

    const chooseOtherBtn = actions.createEl("button", {
      text: "Choose Different Project",
    });
    chooseOtherBtn.addEventListener("click", () => this.settle("choose-other"));

    const cancelBtn = actions.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.settle("cancel"));
  }

  private settle(decision: ReanalysisDecision): void {
    if (this.settled) return;
    this.settled = true;
    this.resolve(decision);
    this.close();
  }

  onClose(): void {
    if (!this.settled) {
      this.settled = true;
      this.resolve("cancel");
    }
    this.contentEl.empty();
  }
}

export class OutdatedChaptersModal extends Modal {
  private items: StaleDisplayItem[];
  private onBatchReanalyze: () => Promise<void>;
  private resizeCleanup: (() => void) | null = null;

  constructor(
    app: App,
    items: StaleDisplayItem[],
    onBatchReanalyze: () => Promise<void>
  ) {
    super(app);
    this.items = items;
    this.onBatchReanalyze = onBatchReanalyze;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl.addClass("penseed-result-modal");
    contentEl.addClass("penseed-result");
    this.resizeCleanup = installModalResize(this);

    const count = this.items.length;
    contentEl.createEl("h2", {
      text: `${count} outdated chapter${count === 1 ? "" : "s"}`,
    });

    const hint = contentEl.createDiv({
      text: "These chapters are out of date because an earlier chapter changed. Re-analyze them in order to keep your story consistent.",
    });
    hint.addClass("penseed-unchanged-notice");

    const list = contentEl.createEl("ul");
    list.addClass("penseed-item-list");
    list.addClass("penseed-grow");
    for (const item of this.items) {
      const li = list.createEl("li");
      li.addClass("penseed-item-row");
      const label =
        item.chapterNumber !== null
          ? (() => {
              const chapterLabel = chapterDualLabel(
                item.chapterNumber,
                item.volumeNumber,
                item.volumeInternalNumber
              );
              return item.noteTitle
                ? `${chapterLabel} — ${item.noteTitle}`
                : `${chapterLabel} — note not found`;
            })()
          : "Chapter (unnumbered)";
      li.createSpan({ text: label });
    }

    const button = contentEl.createEl("button", {
      text: "Batch re-analyze outdated chapters",
    });
    button.addClass("mod-cta");
    button.addClass("penseed-batch-button");
    button.addEventListener("click", () => {
      void (async () => {
        button.disabled = true;
        button.setText("Submitting…");
        try {
          await this.onBatchReanalyze();
          this.close();
        } catch (e) {
          button.disabled = false;
          button.setText("Batch re-analyze failed — retry");
          notify(
            e instanceof ApiError
              ? e.userMessage
              : "Batch re-analysis failed. Check the Penseed web app for details."
          );
          console.error("[Penseed] Batch re-analysis from outdated badge failed", e);
        }
      })();
    });
  }

  onClose(): void {
    this.resizeCleanup?.();
    this.resizeCleanup = null;
    this.contentEl.empty();
  }
}

export interface ClassificationResult {
  includedPaths: Set<string>;
  persistExcludes: string[];
}

function classificationReason(f: ClassifiedFile): string {
  if (f.number !== null) return "numbered";
  if (f.defaultInclude) return "front matter";
  return "no number — likely a note";
}

const VERDICT_LABEL: Record<ManuscriptVerdict, string> = {
  chapter: "Chapter",
  reference: "Reference",
  "needs-confirm": "Review",
  excluded: "Excluded",
};

const VERDICT_ORDER: ManuscriptVerdict[] = [
  "chapter",
  "reference",
  "needs-confirm",
  "excluded",
];

/**
 * Phase 0.37 confirmation gate D: language-independent classification preview.
 * Chapters (auto) are pre-selected and editable; "needs-confirm" notes are
 * checkboxes preset to the classifier's defaultInclude; excluded notes default
 * unchecked but stay editable so the author can override the classifier.
 * A "remember excluded notes" checkbox persists the note-exclusion list
 * (scheme C) — chapters are never persisted as excluded.
 */
export class ClassificationModal extends Modal {
  private classified: ClassifiedFile[];
  private resolve: (result: ClassificationResult | null) => void;
  private settled = false;
  private verdicts = new Map<string, ManuscriptVerdict>();
  private checks = new Map<string, boolean>();
  private rememberChecked = false;
  private resizeCleanup: (() => void) | null = null;
  private maximizeCleanup: (() => void) | null = null;

  constructor(
    app: App,
    classified: ClassifiedFile[],
    resolve: (result: ClassificationResult | null) => void
  ) {
    super(app);
    this.classified = classified;
    this.resolve = resolve;
    for (const f of classified) {
      this.verdicts.set(f.path, f.verdict);
      this.checks.set(f.path, f.defaultInclude);
    }
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl.addClass("penseed-result-modal");
    this.modalEl.addClass("penseed-manuscript-modal");
    contentEl.addClass("penseed-result");
    this.resizeCleanup = installModalResize(this);
    this.maximizeCleanup = installModalMaximize(this);
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("penseed-result");

    contentEl.createEl("h2", { text: "Analyze your whole manuscript" });

    // 精炼定位：整本/批量 + 修改后重分析刷新结构化信息。始终可见。
    const tagline = contentEl.createDiv({ cls: "penseed-manuscript-tagline" });
    tagline.createDiv({
      text: "Analyze every chapter in this folder in one pass — or tick just the notes you want. Run it again after you revise chapters and Penseed re-analyzes only what changed (unchanged are skipped), keeping your foreshadowings, elements, and resolutions up to date.",
    });

    // 详细说明折叠进 <details>，点击 "How it works" 展开，节约首屏空间。
    const details = contentEl.createEl("details", { cls: "penseed-manuscript-details" });
    details.createEl("summary", { text: "How it works" });
    const detailBody = details.createEl("div", { cls: "penseed-manuscript-details-body" });

    const intro = detailBody.createDiv({ cls: "penseed-manuscript-intro" });
    intro.createDiv({
      text: "Penseed reads the notes in this project's folder and, for every chapter, extracts:",
    });
    const bullets = intro.createEl("ul");
    bullets.createEl("li", {
      text: "Foreshadowings — every plant and payoff, tracked across chapters.",
    });
    bullets.createEl("li", {
      text: "Elements — characters, objects, and places, checked book-wide for consistency.",
    });
    bullets.createEl("li", {
      text: "Resolutions — how each plot thread develops and resolves.",
    });

    // 省 token：未改章节（hash 命中且非 stale）零 token 跳过，配额只按 new + changed 计。
    const saving = detailBody.createDiv();
    saving.addClass("penseed-unchanged-notice");
    saving.createDiv({
      text: "Pay only for what changed",
      cls: "penseed-warning-title",
    });
    saving.createDiv({
      text: "Penseed compares each chapter against your last analysis and skips unchanged chapters automatically — you only spend AI credits on chapters that are new or have actually changed. The next screen shows the exact count and estimated credits before anything runs.",
    });

    // 哪些章会被分析 / 不会被分析 + 拖拽改判说明。
    const hint = detailBody.createDiv({
      text: `Chapters (auto) are pre-selected and will be analyzed — uncheck any to skip. "Reference documents" and "Excluded" notes are left out by default; tick any to analyze it as a chapter. Under "Review these notes", tick notes that are real chapters. Drag a note into another group (or use its dropdown) to reclassify it.`,
    });
    hint.addClass("penseed-unchanged-notice");

    // Phase 7.6: volume + within-volume rank come from the backend
    // (/manuscript/order), merged into each ClassifiedFile by
    // collectManuscriptFiles. Unnumbered notes get negative numbers
    // (prologue/epilogue) and thus rank first within a volume, matching the
    // backend's authoritative ordering — no local volumeMapping.ts copy. Files at
    // the project root (no volume) sort last; basename tiebreak is code-unit
    // order (< / >), not localeCompare, to stay locale-independent.
    const byVolumeThenNumber = (a: ClassifiedFile, b: ClassifiedFile) =>
      (a.volume_number ?? Number.MAX_SAFE_INTEGER) -
        (b.volume_number ?? Number.MAX_SAFE_INTEGER) ||
      (a.volume_internal_number ?? a.number ?? Number.MAX_SAFE_INTEGER) -
        (b.volume_internal_number ?? b.number ?? Number.MAX_SAFE_INTEGER) ||
      (a.basename < b.basename ? -1 : a.basename > b.basename ? 1 : 0);
    const groups: Record<ManuscriptVerdict, ClassifiedFile[]> = {
      chapter: [],
      reference: [],
      "needs-confirm": [],
      excluded: [],
    };
    for (const f of this.classified) {
      groups[this.verdicts.get(f.path) ?? f.verdict].push(f);
    }
    for (const v of VERDICT_ORDER) groups[v].sort(byVolumeThenNumber);

    // 有 reference 时解释：设定文档默认排除、不会被分析（勾选后才按章节分析）。
    if (groups.reference.length > 0) {
      const whyReference = contentEl.createDiv({ cls: "penseed-manuscript-excluded" });
      whyReference.createDiv({
        text: "Reference documents",
        cls: "penseed-warning-title",
      });
      whyReference.createDiv({
        text: "These notes look like setting material — story bibles, character sheets, world rules — not story chapters. Penseed won't analyze them. If one is actually a chapter, tick it or drag it to Chapters.",
      });
    }

    // 有 excluded 时才解释为何排除：防止剧透 + 非正文 + 历史排除。
    if (groups.excluded.length > 0) {
      const whyExcluded = contentEl.createDiv({ cls: "penseed-manuscript-excluded" });
      whyExcluded.createDiv({
        text: "Why notes are excluded",
        cls: "penseed-warning-title",
      });
      whyExcluded.createDiv({
        text: "These notes are left out of this analysis. Penseed remembers the notes you've excluded before — untick \"Remember excluded notes\" to forget that list. If one was wrongly excluded, tick it to include it anyway.",
      });
    }

    const groupsContainer = contentEl.createDiv({ cls: "penseed-manuscript-groups" });

    if (groups.chapter.length > 0) {
      this.renderChapterGroup(groupsContainer, groups.chapter);
    }
    if (groups.reference.length > 0) {
      this.renderGroup(groupsContainer, "Reference documents", "reference", groups.reference, false, false);
    }
    if (groups["needs-confirm"].length > 0) {
      this.renderGroup(groupsContainer, "Review these notes", "needs-confirm", groups["needs-confirm"], false, true);
    }
    if (groups.excluded.length > 0) {
      this.renderGroup(groupsContainer, "Excluded", "excluded", groups.excluded, true, false);
    }

    const rememberRow = contentEl.createDiv({ cls: "penseed-manuscript-remember" });
    const rememberLabel = rememberRow.createEl("label");
    const rememberBox = rememberLabel.createEl("input", { type: "checkbox" });
    rememberBox.checked = this.rememberChecked;
    rememberBox.addEventListener("change", () => {
      this.rememberChecked = rememberBox.checked;
    });
    rememberLabel.appendText(" Remember excluded notes for future analyses");

    const actions = contentEl.createDiv({ cls: "penseed-manuscript-actions" });
    const syncBtn = actions.createEl("button", { text: "Continue", cls: "mod-cta" });
    syncBtn.addEventListener("click", () => this.settle());
    const cancelBtn = actions.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.settleCancel());
  }

  private setVerdict(path: string, verdict: ManuscriptVerdict): void {
    if ((this.verdicts.get(path) ?? null) === verdict) return;
    this.verdicts.set(path, verdict);
    // 新 verdict 的自然默认勾选：仅 chapter 纳入，其余（reference/needs-confirm/excluded）默认排除。
    this.checks.set(path, verdict === "chapter");
    this.render();
  }

  private renderRow(
    list: HTMLElement,
    f: ClassifiedFile,
    verdict: ManuscriptVerdict,
    muted: boolean,
    showReason: boolean
  ): void {
    const li = list.createEl("li");
    li.addClass("penseed-item-row");
    if (muted) li.addClass("penseed-excluded-row");
    li.setAttr("draggable", "true");
    li.setAttr("data-path", f.path);

    const label = li.createEl("label");
    const box = label.createEl("input", { type: "checkbox" });
    box.checked = this.checks.get(f.path) ?? f.defaultInclude;
    box.addEventListener("change", () => this.checks.set(f.path, box.checked));

    const text = label.createSpan();
    text.setText(f.basename);
    if (showReason) {
      const reason = label.createSpan({ cls: "penseed-batch-tag" });
      reason.setText(` (${classificationReason(f)})`);
    }

    // 改判下拉（移动端兜底 + 无障碍）：切换 verdict。
    const select = li.createEl("select", { cls: "penseed-verdict-select" });
    for (const v of VERDICT_ORDER) {
      const opt = select.createEl("option", { value: v });
      opt.setText(VERDICT_LABEL[v]);
      if (v === verdict) opt.selected = true;
    }
    select.addEventListener("change", () => {
      this.setVerdict(f.path, select.value as ManuscriptVerdict);
    });

    // 拖拽改判（桌面）：把行拖进另一个分组即改判。
    li.addEventListener("dragstart", (e) => {
      e.dataTransfer?.setData("text/plain", f.path);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
    });
  }

  private attachDrop(group: HTMLElement, verdict: ManuscriptVerdict): void {
    group.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      group.addClass("penseed-drop-target");
    });
    group.addEventListener("dragleave", () => group.removeClass("penseed-drop-target"));
    group.addEventListener("drop", (e) => {
      e.preventDefault();
      group.removeClass("penseed-drop-target");
      const path = e.dataTransfer?.getData("text/plain");
      if (path) this.setVerdict(path, verdict);
    });
  }

  private renderGroup(
    container: HTMLElement,
    title: string,
    verdict: ManuscriptVerdict,
    files: ClassifiedFile[],
    muted: boolean,
    showReason: boolean
  ): void {
    const group = container.createDiv({ cls: "penseed-manuscript-group" });
    group.setAttr("data-verdict", verdict);

    const header = group.createDiv({ cls: "penseed-group-header" });
    header.createSpan({ text: title, cls: "penseed-batch-tag" });

    const list = group.createEl("ul");
    list.addClass("penseed-item-list");

    for (const f of files) {
      this.renderRow(list, f, verdict, muted, showReason);
    }

    this.attachDrop(group, verdict);
  }

  private renderChapterGroup(container: HTMLElement, files: ClassifiedFile[]): void {
    const group = container.createDiv({ cls: "penseed-manuscript-group" });
    group.setAttr("data-verdict", "chapter");

    const header = group.createDiv({ cls: "penseed-group-header" });
    header.createSpan({ text: "Chapters (auto)", cls: "penseed-batch-tag" });

    // 多卷时按卷分组：卷切换处插入子标题（文件夹名），卷内保持 sorted 顺序。
    // volume_folder 来自后端 /manuscript/order（collectManuscriptFiles 已合并）。
    const volumeFolders = new Set<string>();
    for (const f of files) {
      if (f.volume_folder != null) volumeFolders.add(f.volume_folder);
    }
    const grouped = volumeFolders.size > 1;
    const hasChapters = files.length > 0;

    // 下一步会弹出「Confirm … order」浮窗允许精确重排（单卷也弹）；此处的自动排序
    // 只是初排，提前安抚用户，避免看到错误顺序就焦虑。
    if (hasChapters) {
      group.createDiv({
        cls: "penseed-order-hint",
        text: grouped
          ? "Don't worry if the order below isn't right — you'll reorder chapters and volumes exactly as you want in the next step."
          : "Don't worry if the order below isn't right — you'll reorder chapters exactly as you want in the next step.",
      });
    }

    const list = group.createEl("ul");
    list.addClass("penseed-item-list");

    let lastVolume: string | null | undefined = undefined;
    for (const f of files) {
      const folder = f.volume_folder ?? null;
      if (grouped && folder !== lastVolume) {
        const sub = list.createEl("li");
        sub.addClass("penseed-volume-header");
        sub.setText(folder ?? "Project root");
        lastVolume = folder;
      }
      this.renderRow(list, f, "chapter", false, false);
    }

    this.attachDrop(group, "chapter");
  }

  private settle(): void {
    if (this.settled) return;
    this.settled = true;
    const includedPaths = new Set<string>();
    // 「记住排除」只针对 needs-confirm / excluded（reference 每轮自动重判、默认排除，
    // 不持久化为排除，避免下轮从「Reference documents」误迁移成「Excluded」）；
    // 用户临时取消勾选的章节只跳过本次同步，不永久排除。
    const excludedNotes: string[] = [];
    for (const f of this.classified) {
      const included = this.checks.get(f.path) ?? f.defaultInclude;
      const verdict = this.verdicts.get(f.path) ?? f.verdict;
      if (included) {
        includedPaths.add(f.path);
      } else if (verdict === "needs-confirm" || verdict === "excluded") {
        excludedNotes.push(f.path);
      }
    }
    const persistExcludes = this.rememberChecked ? excludedNotes : [];
    this.resolve({ includedPaths, persistExcludes });
    this.close();
  }

  private settleCancel(): void {
    if (this.settled) return;
    this.settled = true;
    this.resolve(null);
    this.close();
  }

  onClose(): void {
    this.resizeCleanup?.();
    this.resizeCleanup = null;
    this.maximizeCleanup?.();
    this.maximizeCleanup = null;
    if (!this.settled) {
      this.settled = true;
      this.resolve(null);
    }
    this.contentEl.empty();
  }
}

/**
 * Phase 0.37: pre-start preview of the bulk-sync diff (new/unchanged/changed +
 * estimated credits + drift note). Confirm to start, cancel to abort the job.
 */
function formatChangedChapter(ch: ChangedChapterDetail): string {
  const global = ch.chapter_number != null ? `#${ch.chapter_number}` : "unnumbered";
  const title = ch.title ? `"${ch.title}"` : "untitled";
  if (ch.volume_number != null && ch.volume_internal_number != null) {
    return `${global} · Vol ${ch.volume_number} · Ch ${ch.volume_internal_number} — ${title}`;
  }
  return `${global} — ${title}`;
}

export class SyncPreviewModal extends Modal {
  private preview: BatchSyncPreview;
  private resolve: (ok: boolean) => void;
  private settled = false;

  constructor(
    app: App,
    preview: BatchSyncPreview,
    resolve: (ok: boolean) => void
  ) {
    super(app);
    this.preview = preview;
    this.resolve = resolve;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("penseed-confirm");

    contentEl.createEl("h2", { text: "Start analysis?" });

    const p = this.preview;
    const summary = contentEl.createDiv({ cls: "penseed-batch-meta" });
    summary.createDiv({
      cls: "penseed-batch-tag",
      text: `${p.new} new`,
    });
    summary.createDiv({
      cls: "penseed-batch-tag",
      text: `${p.unchanged} unchanged`,
    });
    summary.createDiv({
      cls: "penseed-batch-tag",
      text: `${p.changed} changed`,
    });
    if (p.missing_in_project > 0) {
      summary.createDiv({
        cls: "penseed-batch-tag",
        text: `${p.missing_in_project} missing in project`,
      });
    }

    if (p.changed_chapters && p.changed_chapters.length > 0) {
      const changedList = contentEl.createDiv({ cls: "penseed-changed-list" });
      changedList.createDiv({
        cls: "penseed-changed-list-heading",
        text: "Changed chapters:",
      });
      for (const ch of p.changed_chapters) {
        changedList.createDiv({
          cls: "penseed-changed-item",
          text: formatChangedChapter(ch),
        });
      }
    }

    if (p.trivial_skipped_chapters && p.trivial_skipped_chapters.length > 0) {
      const skipList = contentEl.createDiv({ cls: "penseed-changed-list" });
      skipList.createDiv({
        cls: "penseed-changed-list-heading",
        text: "Minor edits (skipped, no charge):",
      });
      for (const ch of p.trivial_skipped_chapters) {
        skipList.createDiv({
          cls: "penseed-changed-item",
          text: formatChangedChapter(ch),
        });
      }
    }

    contentEl.createDiv({
      text: `Estimated cost: ${p.estimated_credits} credits.`,
    });

    if (p.drift_detected) {
      const drift = contentEl.createDiv({
        text: p.drift_note || "Chapter numbering may have drifted.",
      });
      drift.addClass("penseed-unchanged-notice");
    }

    const actions = contentEl.createDiv({ cls: "penseed-confirm-actions" });
    const startBtn = actions.createEl("button", {
      text: "Start analysis",
      cls: "mod-cta",
    });
    startBtn.addEventListener("click", () => this.settle(true));
    const cancelBtn = actions.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.settle(false));
  }

  private settle(ok: boolean): void {
    if (this.settled) return;
    this.settled = true;
    this.resolve(ok);
    this.close();
  }

  onClose(): void {
    if (!this.settled) {
      this.settled = true;
      this.resolve(false);
    }
    this.contentEl.empty();
  }
}

/**
 * Phase 7.5: cross-volume ordering gate. Lists the detected volumes (first-level
 * subfolders) with up/down buttons so the author can set their reading order
 * before sync. Resolves the final folder order, or null on cancel.
 */
export interface VolumeOrderChapter {
  path: string;
  basename: string;
}

export interface VolumeOrderGroup {
  folder: string;
  chapters: VolumeOrderChapter[];
}

export interface VolumeOrderResult {
  groups: VolumeOrderGroup[];
  volumeChanged: boolean;
}

export class VolumeOrderModal extends Modal {
  private resolve: (result: VolumeOrderResult | null) => void;
  private settled = false;
  private groups: VolumeOrderGroup[];
  private collapsed = new Set<string>();
  private listEl: HTMLElement | null = null;
  private maximizeCleanup: (() => void) | null = null;
  private volumeChanged = false;
  private dragSource: { gi: number; ci: number } | null = null;
  private dragOverEl: HTMLElement | null = null;

  constructor(app: App, groups: VolumeOrderGroup[], resolve: (result: VolumeOrderResult | null) => void) {
    super(app);
    this.groups = groups.map((g) => ({ folder: g.folder, chapters: [...g.chapters] }));
    this.resolve = resolve;
  }

  // 单卷（唯一 group）：无卷概念，标题/文案/双标签/卷头都做单卷适配。
  private get single(): boolean {
    return this.groups.length === 1;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl.addClass("penseed-result-modal");
    contentEl.addClass("penseed-result");
    this.maximizeCleanup = installModalMaximize(this);

    contentEl.createEl("h2", {
      text: this.single ? "Confirm chapter order" : "Confirm volume and chapter order",
    });
    contentEl.createDiv({
      text: this.single
        ? "Set the reading order of your chapters. Drag a chapter anywhere to reorder it, or type its Ch number to jump it straight to that spot. Chapters are numbered across the whole manuscript in this order."
        : "Set the reading order of your books/volumes. Click a book to see its chapters. Drag a chapter anywhere to reorder it — across books too — or type its Vol / Ch number to jump it straight to that spot. Chapters are numbered across the whole manuscript in this order.",
    });

    this.listEl = contentEl.createDiv({ cls: "penseed-volume-order-list" });
    this.renderList();

    const actions = contentEl.createDiv({ cls: "penseed-manuscript-actions" });
    const confirmBtn = actions.createEl("button", { text: "Confirm order", cls: "mod-cta" });
    confirmBtn.addEventListener("click", () => this.settle(this.groups));
    const cancelBtn = actions.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.settle(null));
  }

  private renderList(): void {
    if (!this.listEl) return;
    const list = this.listEl;
    list.empty();
    // 每个卷的全局起始章号（0-based 前置章数），用于 ch.x 展示与全局定位。
    const globalStart: number[] = [];
    let acc = 0;
    for (const g of this.groups) {
      globalStart.push(acc);
      acc += g.chapters.length;
    }
    this.groups.forEach((g, i) => {
      const isCollapsed = this.collapsed.has(g.folder);
      const item = list.createDiv({ cls: "penseed-volume-order-item" });
      // 整个卷（header + body）是「拖到该卷末尾」的落点；章行自身的 dragover/drop
      // 会 stopPropagation，精确落到章前时覆盖这里。
      item.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        this.setDragOver(item);
      });
      item.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const src = this.dragSource;
        if (src) this.moveChapterTo(src.gi, src.ci, i, this.groups[i].chapters.length);
      });

      // 单卷：没有卷 header（Book 1 — folder），直接渲染章节列表。
      if (this.single) {
        const body = item.createDiv({ cls: "penseed-volume-order-body" });
        g.chapters.forEach((ch, ci) => this.renderChapterRow(body, g, i, ch, ci, globalStart));
        return;
      }

      const header = item.createDiv({ cls: "penseed-volume-order-header" });

      const toggle = header.createSpan({ cls: "penseed-volume-order-toggle" });
      toggle.textContent = isCollapsed ? "▸" : "▾";

      const label = header.createSpan({ cls: "penseed-volume-order-label" });
      label.setText(`Book ${i + 1} — ${g.folder}`);

      const count = header.createSpan({ cls: "penseed-volume-order-count" });
      count.setText(`${g.chapters.length} chapter${g.chapters.length === 1 ? "" : "s"}`);

      const controls = header.createSpan({ cls: "penseed-volume-order-controls" });
      const up = controls.createEl("button", { text: "↑" });
      up.addClass("penseed-volume-order-btn");
      up.disabled = i === 0;
      up.addEventListener("click", (e) => {
        e.stopPropagation();
        this.move(i, i - 1);
      });
      const down = controls.createEl("button", { text: "↓" });
      down.addClass("penseed-volume-order-btn");
      down.disabled = i === this.groups.length - 1;
      down.addEventListener("click", (e) => {
        e.stopPropagation();
        this.move(i, i + 1);
      });

      header.addEventListener("click", (e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        this.toggle(g.folder);
      });

      if (!isCollapsed) {
        const body = item.createDiv({ cls: "penseed-volume-order-body" });
        g.chapters.forEach((ch, ci) => this.renderChapterRow(body, g, i, ch, ci, globalStart));
      }
    });
  }

  // 渲染单行章节（双标签 + ↑/↓ + 拖拽）。单卷时 vol/ch 冗余（vol 恒 1、ch.m 恒等于
  // 全局号），只显示可编辑的全局 ch.x。
  private renderChapterRow(
    body: HTMLElement,
    g: VolumeOrderGroup,
    gi: number,
    ch: VolumeOrderChapter,
    ci: number,
    globalStart: number[]
  ): void {
    const single = this.single;
    const row = body.createDiv({ cls: "penseed-volume-order-chapter" });
    row.draggable = true;
    // 双标签 ch.x (vol n, ch.m)：全局章号 + (卷号, 卷内章号)。三者都可直接
    // 编辑，把本章跳到目标位置（超长作品下比拖拽高效）。
    const dual = row.createSpan({ cls: "penseed-volume-order-dual" });
    dual.createSpan({ cls: "penseed-volume-order-dual-hint", text: "ch." });
    const globalInput = dual.createEl("input", {
      type: "number",
      attr: { min: "1", "aria-label": "Global chapter number", title: "Global chapter number" },
    });
    globalInput.value = String(globalStart[gi] + ci + 1);
    if (!single) {
      dual.createSpan({ cls: "penseed-volume-order-dual-hint", text: "(vol" });
      const volInput = dual.createEl("input", {
        type: "number",
        attr: { min: "1", "aria-label": "Volume number", title: "Volume number" },
      });
      volInput.value = String(gi + 1);
      dual.createSpan({ cls: "penseed-volume-order-dual-hint", text: ", ch." });
      const chInput = dual.createEl("input", {
        type: "number",
        attr: { min: "1", "aria-label": "Chapter number in volume", title: "Chapter number in volume" },
      });
      chInput.value = String(ci + 1);
      dual.createSpan({ cls: "penseed-volume-order-dual-hint", text: ")" });

      volInput.addEventListener("change", () => {
        const n = parsePosInt(volInput.value);
        if (n === null) {
          this.renderList();
          return;
        }
        const targetGi = Math.max(0, Math.min(n - 1, this.groups.length - 1));
        this.placeChapter(gi, ci, targetGi, ci);
      });
      chInput.addEventListener("change", () => {
        const m = parsePosInt(chInput.value);
        if (m === null) {
          this.renderList();
          return;
        }
        this.placeChapter(gi, ci, gi, m - 1);
      });
    }

    globalInput.addEventListener("change", () => {
      const x = parsePosInt(globalInput.value);
      if (x === null) {
        this.renderList();
        return;
      }
      this.placeGlobal(gi, ci, x - 1);
    });

    const label = row.createSpan({
      cls: "penseed-volume-order-chapter-label",
      text: ch.basename,
    });
    const up = row.createEl("button", { text: "↑" });
    up.addClass("penseed-volume-order-btn");
    up.disabled = gi === 0 && ci === 0;
    up.addEventListener("click", (e) => {
      e.stopPropagation();
      this.moveChapter(gi, ci, -1);
    });
    const down = row.createEl("button", { text: "↓" });
    down.addClass("penseed-volume-order-btn");
    down.disabled =
      gi === this.groups.length - 1 && ci === g.chapters.length - 1;
    down.addEventListener("click", (e) => {
      e.stopPropagation();
      this.moveChapter(gi, ci, 1);
    });

    // 拖拽：把本章拖到任意章前（落点章高亮）或任意卷末尾（卷高亮）。
    row.addEventListener("dragstart", (e) => {
      this.dragSource = { gi, ci };
      row.addClass("penseed-drag-source");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", ch.basename); // Firefox 需 setData 才启动拖拽
      }
    });
    row.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      this.setDragOver(row);
    });
    row.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const src = this.dragSource;
      if (src) this.moveChapterTo(src.gi, src.ci, gi, ci);
    });
    row.addEventListener("dragend", () => {
      row.removeClass("penseed-drag-source");
      this.clearDrag();
    });
  }

  // 章节级重排：dir=-1 上移、dir=1 下移。卷内交换；跨卷边界时把章挪进相邻卷
  // （上一卷末尾 / 下一卷开头），实现「卷内重排 + 跨卷挪章」一体。
  private moveChapter(gi: number, ci: number, dir: -1 | 1): void {
    const g = this.groups[gi];
    const ch = g.chapters[ci];
    if (!ch) return;
    if (dir === -1) {
      if (ci > 0) {
        [g.chapters[ci - 1], g.chapters[ci]] = [g.chapters[ci], g.chapters[ci - 1]];
      } else if (gi > 0) {
        g.chapters.splice(ci, 1);
        this.groups[gi - 1].chapters.push(ch);
      } else {
        return;
      }
    } else {
      if (ci < g.chapters.length - 1) {
        [g.chapters[ci], g.chapters[ci + 1]] = [g.chapters[ci + 1], g.chapters[ci]];
      } else if (gi < this.groups.length - 1) {
        g.chapters.splice(ci, 1);
        this.groups[gi + 1].chapters.unshift(ch);
      } else {
        return;
      }
    }
    this.renderList();
  }

  private toggle(folder: string): void {
    if (this.collapsed.has(folder)) this.collapsed.delete(folder);
    else this.collapsed.add(folder);
    this.renderList();
  }

  private move(from: number, to: number): void {
    const [item] = this.groups.splice(from, 1);
    this.groups.splice(to, 0, item);
    this.volumeChanged = true;
    this.renderList();
  }

  private setDragOver(el: HTMLElement | null): void {
    if (this.dragOverEl === el) return;
    if (this.dragOverEl) this.dragOverEl.removeClass("penseed-drag-over");
    this.dragOverEl = el;
    if (el) el.addClass("penseed-drag-over");
  }

  private clearDrag(): void {
    this.dragSource = null;
    if (this.dragOverEl) {
      this.dragOverEl.removeClass("penseed-drag-over");
      this.dragOverEl = null;
    }
  }

  // 把 (fromGi,fromCi) 的章挪到 (toGi,toCi) 之前。toCi 是目标章在删除前的索引；
  // 跨卷/追加到卷末时 toCi 传该卷章数。同卷内删除会使 toCi 左移一位，这里补偿。
  private moveChapterTo(fromGi: number, fromCi: number, toGi: number, toCi: number): void {
    if (fromGi === toGi && fromCi === toCi) {
      this.clearDrag();
      return;
    }
    const fromGroup = this.groups[fromGi];
    const ch = fromGroup?.chapters[fromCi];
    if (!ch) {
      this.clearDrag();
      return;
    }
    fromGroup.chapters.splice(fromCi, 1);
    let insertIndex = toCi;
    if (fromGi === toGi && fromCi < toCi) {
      insertIndex -= 1;
    }
    this.groups[toGi].chapters.splice(insertIndex, 0, ch);
    this.clearDrag();
    this.renderList();
  }

  // 数值定位（Vol n / Ch m 编辑）：把 (fromGi,fromCi) 的章放到 targetGi 卷的第
  // targetInternalRaw 位（0-based，越界钳制）。与 moveChapterTo 的「插到某章前」
  // 不同，这里按「最终落在第几位」解释，避免 off-by-one。
  private placeChapter(
    fromGi: number,
    fromCi: number,
    targetGiRaw: number,
    targetInternalRaw: number
  ): void {
    const targetGi = Math.max(0, Math.min(targetGiRaw, this.groups.length - 1));
    const fromGroup = this.groups[fromGi];
    const ch = fromGroup?.chapters[fromCi];
    if (!ch) return;
    fromGroup.chapters.splice(fromCi, 1);
    const targetGroup = this.groups[targetGi];
    // targetInternalRaw 是「最终落在第几位」(0-based)，非 moveChapterTo 的「插到某章前」。
    // 删除本章后再按原目标位插入即可，向前移动无需减一（减一会少算一位：ch3→ch6 落到 ch5）。
    const idx = Math.max(0, Math.min(targetInternalRaw, targetGroup.chapters.length));
    targetGroup.chapters.splice(idx, 0, ch);
    this.renderList();
  }

  // 全局号定位（Ch x 编辑）：把 (fromGi,fromCi) 的章挪成全书第 targetGlobal 章
  // （0-based）。locateGlobal 按「未删除前的原列表」算出目标位置；跨卷向前移动时，
  // 源章被删掉不会影响目标卷长度，但目标全局位会因源章移除而左移一位，故 +1 补偿。
  private placeGlobal(fromGi: number, fromCi: number, targetGlobal: number): void {
    const pos = this.locateGlobal(targetGlobal);
    const targetCi = fromGi < pos.gi ? pos.ci + 1 : pos.ci;
    this.placeChapter(fromGi, fromCi, pos.gi, targetCi);
  }

  // 把 0-based 全局章号映射到 (卷索引, 卷内 0-based 位置)。越界钳制到末尾。
  private locateGlobal(target: number): { gi: number; ci: number } {
    let rem = Math.max(0, target);
    for (let gi = 0; gi < this.groups.length; gi++) {
      const len = this.groups[gi].chapters.length;
      if (rem < len) return { gi, ci: rem };
      rem -= len;
    }
    const last = this.groups.length - 1;
    return { gi: last, ci: this.groups[last].chapters.length };
  }

  private settle(groups: VolumeOrderGroup[] | null): void {
    if (this.settled) return;
    this.settled = true;
    if (groups === null) {
      this.resolve(null);
    } else {
      this.resolve({
        groups,
        volumeChanged: this.volumeChanged,
      });
    }
    this.close();
  }

  onClose(): void {
    this.maximizeCleanup?.();
    this.maximizeCleanup = null;
    if (!this.settled) {
      this.settled = true;
      this.resolve(null);
    }
    this.contentEl.empty();
  }
}
