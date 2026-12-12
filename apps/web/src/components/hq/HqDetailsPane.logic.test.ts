import { describe, expect, it } from "vite-plus/test";
import type { HqTask } from "../../hq/registry";
import { hqArchiveHitPreview, hqArchiveMatches, hqTaskDependencyTree } from "./HqDetailsPane.logic";

const task = (partial: Partial<HqTask> & Pick<HqTask, "id" | "title">): HqTask => ({
  roomId: "room-1",
  status: "running",
  ...partial,
});

describe("hqTaskDependencyTree", () => {
  it("returns roots and child depth from dependsOn edges", () => {
    const tree = hqTaskDependencyTree([
      task({ id: "root", title: "Root" }),
      task({ id: "leaf", title: "Leaf", dependsOn: ["root"] }),
    ]);
    expect(tree.map((node) => `${node.task.id}@${node.depth}`)).toEqual(["root@0", "leaf@1"]);
  });

  it("sorts a root before tasks that depend on it", () => {
    const tree = hqTaskDependencyTree([
      task({ id: "leaf", title: "Leaf", dependsOn: ["root"] }),
      task({ id: "root", title: "Root" }),
    ]);
    expect(tree[0]?.task.id).toBe("root");
  });

  it("falls back to input order for independent tasks", () => {
    const tree = hqTaskDependencyTree([
      task({ id: "b", title: "B" }),
      task({ id: "a", title: "A" }),
    ]);
    expect(tree.map((node) => node.task.id)).toEqual(["b", "a"]);
  });

  it("renders a child right after its dependency, roots in input order", () => {
    const tree = hqTaskDependencyTree([
      task({ id: "late", title: "Late" }),
      task({ id: "first", title: "First", dependsOn: ["base"] }),
      task({ id: "base", title: "Base" }),
    ]);
    expect(tree.map((node) => `${node.task.id}@${node.depth}`)).toEqual([
      "late@0",
      "base@0",
      "first@1",
    ]);
  });

  it("drops dependsOn references to unknown tasks instead of dropping the task", () => {
    const tree = hqTaskDependencyTree([
      task({ id: "orphan", title: "Orphan", dependsOn: ["ghost"] }),
    ]);
    expect(tree.map((node) => node.task.id)).toEqual(["orphan"]);
  });

  it("survives a dependency cycle by resurfacing every member as a root", () => {
    const tree = hqTaskDependencyTree([
      task({ id: "one", title: "One", dependsOn: ["two"] }),
      task({ id: "two", title: "Two", dependsOn: ["one"] }),
    ]);
    expect(tree.map((node) => node.task.id)).toEqual(["one", "two"]);
  });

  it("keeps a dependent task when its dependency sits in a cycle elsewhere", () => {
    const tree = hqTaskDependencyTree([
      task({ id: "after", title: "After", dependsOn: ["one"] }),
      task({ id: "one", title: "One", dependsOn: ["two"] }),
      task({ id: "two", title: "Two", dependsOn: ["one"] }),
    ]);
    expect(tree.map((node) => `${node.task.id}@${node.depth}`)).toEqual([
      "after@0",
      "one@0",
      "two@1",
    ]);
  });

  it("does not treat retryOf as a dependency edge", () => {
    const tree = hqTaskDependencyTree([
      task({ id: "retry", title: "Retry", retryOf: "first" }),
      task({ id: "first", title: "First" }),
    ]);
    expect(tree.map((node) => `${node.task.id}@${node.depth}`)).toEqual(["retry@0", "first@0"]);
  });
});

describe("hqArchiveMatches", () => {
  const rows = [
    { id: "m1", body: "Fix the login retry loop" },
    { id: "m2", body: "Ship the release notes" },
  ] as unknown as Parameters<typeof hqArchiveMatches>[0];

  it("matches rows case-insensitively by substring", () => {
    expect(hqArchiveMatches(rows, "RETRY").map((row) => row.id)).toEqual(["m1"]);
  });

  it("returns nothing for a blank query and for misses", () => {
    expect(hqArchiveMatches(rows, "   ")).toEqual([]);
    expect(hqArchiveMatches(rows, "merge conflict")).toEqual([]);
  });
});

describe("hqArchiveHitPreview", () => {
  it("flattens whitespace and clips long bodies", () => {
    expect(hqArchiveHitPreview("a\n  b\tc")).toBe("a b c");
    expect(hqArchiveHitPreview("x".repeat(200)).length).toBeLessThanOrEqual(141);
    expect(hqArchiveHitPreview("x".repeat(200)).endsWith("…")).toBe(true);
  });
});
