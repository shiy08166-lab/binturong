import type { HqMessageSetting, HqTaskSetting } from "@t3tools/contracts";

/** One row of the dependency-ordered task tree: the task plus its indentation depth. */
export interface HqTaskTreeNode {
  readonly task: HqTaskSetting;
  readonly depth: number;
}

/**
 * Tasks ordered as a dependency forest: a task renders under every id it names in
 * `dependsOn`. Edges to ids outside the list are dropped, retryOf is lineage (a
 * label) not an edge, and cycle members resurface as roots, so every task renders
 * exactly once.
 */
export function hqTaskDependencyTree(tasks: readonly HqTaskSetting[]): readonly HqTaskTreeNode[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const dependents = new Map<string, HqTaskSetting[]>();
  const nested = new Set<string>();
  for (const task of tasks) {
    for (const depId of task.dependsOn ?? []) {
      if (depId === task.id || !byId.has(depId)) continue;
      const bucket = dependents.get(depId);
      if (bucket) bucket.push(task);
      else dependents.set(depId, [task]);
      nested.add(task.id);
    }
  }
  const nodes: HqTaskTreeNode[] = [];
  const visited = new Set<string>();
  const walk = (task: HqTaskSetting, depth: number) => {
    if (visited.has(task.id)) return;
    visited.add(task.id);
    nodes.push({ task, depth });
    for (const child of dependents.get(task.id) ?? []) walk(child, depth + 1);
  };
  for (const task of tasks) if (!nested.has(task.id)) walk(task, 0);
  for (const task of tasks) walk(task, 0);
  return nodes;
}

/**
 * Archive retrieval (AC-21): the room-log rows whose body contains the query,
 * case-insensitively. An empty or blank query matches nothing, so the entry stays
 * quiet until the user asks for something.
 */
export function hqArchiveMatches(
  rows: readonly HqMessageSetting[],
  query: string,
): readonly HqMessageSetting[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [];
  return rows.filter((row) => row.body.toLowerCase().includes(needle));
}

/** A hit's body clipped for the results list: the pane previews, it never dumps. */
export function hqArchiveHitPreview(body: string, max = 140): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
