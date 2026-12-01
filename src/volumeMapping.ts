/**
 * volumeMapping.ts — folder → volume inference (Phase 7.0).
 *
 * A project's top-level folder maps to a project; first-level subfolders within
 * that folder map to volumes (Book 1, Book 2, ...). Files sitting directly in the
 * project folder are "unassigned" (no volume). Volume numbers are assigned by the
 * order the subfolders first appear across the chapter files, 1..N.
 *
 * Language-independent on purpose: it keys purely off folder structure, never off
 * words like "Book"/"Volume"/"卷", so it works for any author (memory
 * `language_agnostic_algorithms`).
 */

// Relative path of `filePath` inside `projectFolder`, or null when outside it.
function relativeTo(filePath: string, projectFolder: string): string | null {
  const prefix =
    projectFolder === "" ? "" : projectFolder.replace(/\/+$/, "") + "/";
  if (projectFolder !== "" && !filePath.startsWith(prefix)) return null;
  return filePath.slice(prefix.length);
}

// First-level subfolder name for a file inside the project folder, or null when the
// file sits directly at the project root (unassigned).
export function inferVolumeFolder(
  projectFolder: string,
  filePath: string
): string | null {
  const rel = relativeTo(filePath, projectFolder);
  if (rel === null) return null;
  const segments = rel.split("/");
  return segments.length > 1 ? segments[0] : null;
}

// Build folder → volumeNumber map (1..N) ordered by folder-name code-unit sort.
// Stable on purpose: first-appearance order depends on getMarkdownFiles()'s
// iteration order (unstable), which could put "Volume 2" ahead of "Volume 1".
export function buildVolumeNumberMap(
  projectFolder: string,
  paths: string[]
): Map<string, number> {
  const folders = new Set<string>();
  for (const p of paths) {
    const folder = inferVolumeFolder(projectFolder, p);
    if (folder !== null) folders.add(folder);
  }
  const sorted = [...folders].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const map = new Map<string, number>();
  sorted.forEach((folder, i) => map.set(folder, i + 1));
  return map;
}

export interface FileVolumeInfo {
  volumeFolder: string | null;
  volumeNumber: number | null;
}

// Full volume info for a single file.
export function inferFileVolume(
  projectFolder: string,
  filePath: string,
  volumeNumberMap: Map<string, number>
): FileVolumeInfo {
  const volumeFolder = inferVolumeFolder(projectFolder, filePath);
  const volumeNumber =
    volumeFolder !== null ? volumeNumberMap.get(volumeFolder) ?? null : null;
  return { volumeFolder, volumeNumber };
}

// Build folder → volumeNumber (1..N) honoring a persisted order. Persisted
// folders keep their position; folders that appeared since (or were never
// ordered) are appended in first-appearance order. Without a persisted order
// this is exactly buildVolumeNumberMap.
export function buildVolumeNumberMapWithOrder(
  projectFolder: string,
  paths: string[],
  persistedOrder?: string[] | null
): Map<string, number> {
  const base = buildVolumeNumberMap(projectFolder, paths);
  if (!persistedOrder || persistedOrder.length === 0) return base;

  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const folder of persistedOrder) {
    if (base.has(folder) && !seen.has(folder)) {
      seen.add(folder);
      ordered.push(folder);
    }
  }
  for (const folder of base.keys()) {
    if (!seen.has(folder)) {
      seen.add(folder);
      ordered.push(folder);
    }
  }

  const map = new Map<string, number>();
  ordered.forEach((folder, i) => map.set(folder, i + 1));
  return map;
}
