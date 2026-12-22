import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  normalizeProjectPathForComparison,
  resolveWorkspaceFilePath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { turnItemDetailRevision } from "../work-log/itemDetail.ts";
import { fetchEnvironmentBoundedThreadSnapshot } from "./boundedThreadSnapshotHttp.ts";
import { resolveProjectPathForDispatch } from "./projects.ts";
import { fetchEnvironmentThreadHistoryPage } from "./threadHistoryHttp.ts";

type SessionThread = Pick<OrchestrationV2ThreadShell, "id" | "lineage">;

function sessionPath(path: string) {
  const absolute = path.replace(/^\/\/(?=[^/])/, "\\\\").replace(/^\/(?=[A-Za-z]:[/\\])/, "");
  return resolveProjectPathForDispatch(absolute, null, "win32");
}

interface Edit {
  readonly sessionCwd: string;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
  readonly agent: string;
  readonly ordinal: number;
}

interface FileEdits {
  readonly path: string;
  readonly outside: boolean;
  readonly edits: Edit[];
}

export const loadSessionEdits = Effect.fn("loadSessionEdits")(function* (
  input: Pick<
    Parameters<typeof fetchEnvironmentBoundedThreadSnapshot>[0],
    "prepared" | "signer" | "remoteAuthorization" | "threadId"
  > & {
    readonly threads: readonly SessionThread[] | null;
    readonly cwd: string;
  },
) {
  const files = new Map<string, FileEdits>();
  const children = new Map<ThreadId, ThreadId[]>();
  const cwd = sessionPath(input.cwd);
  const family = new Map(input.threads?.map(({ id, lineage }) => [id, lineage]));
  for (const [id, lineage] of family) {
    const parent = lineage.parentThreadId;
    if (!parent || lineage.relationshipToParent !== "subagent") continue;
    const ids = children.get(parent) ?? [];
    ids.push(id);
    children.set(parent, ids);
  }

  let partial = input.threads === null;
  let loaded = 0;
  const read = Effect.fn("loadSessionEdits.read")(function* (threadId: ThreadId) {
    // Work cursors expand a specific fold. Ordinary history without folding covers all edits.
    const options = { ...input, threadId, deferWork: false, timeoutMs: 60_000 };
    const snapshot = yield* fetchEnvironmentBoundedThreadSnapshot(options).pipe(Effect.option);
    if (Option.isNone(snapshot)) {
      partial = true;
      return children.get(threadId) ?? [];
    }
    loaded++;
    const { projection, historyCursor, hasMoreHistory } = snapshot.value;
    const rolledBack = new Set(
      projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
    );
    const excluded = new Set<ThreadId>();
    const descendants = new Set(children.get(threadId));
    const recordChild = (
      agent: Pick<OrchestrationV2Subagent, "threadId" | "runId" | "childThreadId" | "remoteChild">,
    ) => {
      const id = agent.childThreadId;
      if (agent.threadId !== threadId || !id || agent.remoteChild) return;
      const lineage = family.get(id);
      if (
        lineage &&
        (lineage.parentThreadId !== threadId || lineage.relationshipToParent !== "subagent")
      )
        return;
      if (agent.runId && rolledBack.has(agent.runId)) excluded.add(id);
      else descendants.add(id);
    };
    const base = projection.thread.worktreePath ? sessionPath(projection.thread.worktreePath) : cwd;
    const seen = new Set<TurnItemId>();
    const collect = (
      rows: readonly OrchestrationV2ProjectedTurnItem[],
      agents: readonly OrchestrationV2Subagent[],
    ) => {
      for (const agent of agents) recordChild(agent);
      for (const { sourceThreadId, sourceItemId, item } of rows) {
        if (sourceThreadId !== threadId) continue;
        if (item.type === "subagent") recordChild(item);
        if (
          item.type !== "file_change" ||
          item.status !== "completed" ||
          (item.runId && rolledBack.has(item.runId)) ||
          seen.has(sourceItemId)
        )
          continue;
        seen.add(sourceItemId);
        const paths = item.changes?.length ? item.changes.map(({ path }) => path) : [item.fileName];
        const edit = {
          sessionCwd: projection.thread.worktreePath || input.cwd,
          threadId: sourceThreadId,
          itemId: sourceItemId,
          revision: turnItemDetailRevision(item),
          agent: projection.thread.title || threadId,
          ordinal: item.ordinal,
        };
        for (const path of paths) {
          const absolute = sessionPath(resolveWorkspaceFilePath(path, base));
          const relative = workspaceRelativeFilePath(absolute, cwd);
          const key = normalizeProjectPathForComparison(absolute);
          const file: FileEdits = files.get(key) ?? {
            path: relative ?? absolute,
            outside: relative === null,
            edits: [],
          };
          if (file.edits.at(-1) !== edit) file.edits.push(edit);
          files.set(key, file);
        }
      }
    };
    collect(projection.visibleTurnItems, projection.subagents);
    let cursor = historyCursor;
    let more = hasMoreHistory;
    const cursors = new Set<string>();
    while (more) {
      if (!cursor || cursors.has(cursor)) {
        partial = true;
        break;
      }
      cursors.add(cursor);
      const page = yield* fetchEnvironmentThreadHistoryPage({ ...options, cursor }).pipe(
        Effect.option,
      );
      if (Option.isNone(page)) {
        partial = true;
        break;
      }
      if (page.value.detached) partial = true;
      collect(page.value.items, page.value.subagents ?? []);
      cursor = page.value.nextCursor;
      more = page.value.hasMoreHistory;
    }
    return [...descendants].filter((id) => !excluded.has(id));
  });

  const visited = new Set<ThreadId>([input.threadId]);
  let batch = [input.threadId];
  while (batch.length > 0) {
    const next = yield* Effect.forEach(batch, read, { concurrency: 3 });
    batch = next.flat().filter((id) => {
      if (visited.has(id)) return false;
      visited.add(id);
      return true;
    });
  }
  for (const file of files.values()) {
    file.edits.sort((a, b) => a.revision.localeCompare(b.revision) || a.ordinal - b.ordinal);
  }
  return {
    partial,
    unavailable: loaded === 0,
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
});
