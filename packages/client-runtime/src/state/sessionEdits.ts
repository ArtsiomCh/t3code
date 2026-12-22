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
import type { ThreadStructure } from "./models.ts";
import type { ThreadHistoryMeta } from "./threadHistoryMerge.ts";
import { fetchEnvironmentThreadHistoryPage } from "./threadHistoryHttp.ts";

type SessionThread = Pick<OrchestrationV2ThreadShell, "id" | "lineage">;

function sessionPath(path: string) {
  const absolute = path.replace(/^\/\/(?=[^/])/, "\\\\").replace(/^\/(?=[A-Za-z]:[/\\])/, "");
  return resolveProjectPathForDispatch(absolute, null, "win32");
}

export interface SessionEdit {
  readonly stat?: { additions: number; deletions: number };
  readonly sessionCwd: string;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
  readonly agent: string;
  readonly ordinal: number;
}

export interface FileEdits {
  readonly path: string;
  readonly outside: boolean;
  readonly edits: SessionEdit[];
}

type Child = { threadId: ThreadId; completion: string };
export interface SessionEditCount {
  paths: ReadonlySet<string>;
  partial: boolean;
  rollback: string | null;
  generation: number;
  uncoveredRevision: number;
  omissions: ReadonlySet<string>;
  excluded: ReadonlySet<ThreadId>;
  children: ReadonlyMap<ThreadId, string | null>;
  pending: readonly Child[];
  reconciled: boolean;
}

export const emptySessionEditCount: SessionEditCount = {
  paths: new Set(),
  partial: true,
  rollback: null,
  generation: 0,
  uncoveredRevision: 0,
  omissions: new Set(),
  excluded: new Set(),
  children: new Map(),
  pending: [],
  reconciled: false,
};

export function pathKey(path: string, cwd: string) {
  return normalizeProjectPathForComparison(
    sessionPath(resolveWorkspaceFilePath(path, sessionPath(cwd))),
  );
}

export function observeSessionEdits(
  previous: SessionEditCount,
  projection: ThreadStructure,
  history: ThreadHistoryMeta,
  cwd: string,
  shells: readonly OrchestrationV2ThreadShell[],
  openedAt: number,
): SessionEditCount {
  const rolledBack = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const rollback = JSON.stringify([...rolledBack].sort());
  const rollbackChanged = previous.rollback !== null && rollback !== previous.rollback;
  const excluded = new Set(rollbackChanged ? [] : previous.excluded);
  const omissions = new Set<string>();
  if (history.hasMoreHistory) omissions.add("history");
  if (history.error) omissions.add("error");
  for (const gap of history.gaps ?? []) omissions.add(JSON.stringify(gap));
  let newChild = false;
  type Agent = Pick<
    OrchestrationV2Subagent,
    | "threadId"
    | "childThreadId"
    | "remoteChild"
    | "runId"
    | "startedAt"
    | "completedAt"
    | "status"
    | "updatedAt"
  >;
  const latest = new Map<ThreadId, Agent>();
  const record = (agent: Agent) => {
    if (agent.threadId !== projection.thread.id) return;
    const id = agent.childThreadId;
    if (!id) return;
    if (agent.remoteChild || (agent.runId && rolledBack.has(agent.runId))) {
      excluded.add(id);
      return;
    }
    const prior = latest.get(id);
    if (!prior || prior.updatedAt.epochMilliseconds <= agent.updatedAt.epochMilliseconds)
      latest.set(id, agent);
  };
  for (const { item, sourceThreadId } of projection.visibleTurnItems) {
    if (sourceThreadId === projection.thread.id && item.type === "subagent") record(item);
  }
  for (const agent of projection.subagents) record(agent);
  const descendants = new Map<ThreadId, ThreadId[]>();
  for (const { id, lineage } of shells) {
    const parent = lineage.parentThreadId;
    if (!parent) continue;
    const ids = descendants.get(parent) ?? [];
    ids.push(id);
    descendants.set(parent, ids);
  }
  for (const id of excluded) {
    for (const descendant of descendants.get(id) ?? []) excluded.add(descendant);
  }
  // Aggregated paths have no owner, so a newly excluded contributor requires a fresh index.
  const reset = rollbackChanged || [...excluded].some((id) => previous.children.has(id));
  const current = reset ? emptySessionEditCount : previous;
  const paths = new Set(current.paths);
  const children = new Map(previous.children);
  if (reset) for (const id of excluded) children.delete(id);
  const pending = previous.pending.filter((child) => !excluded.has(child.threadId));
  for (const row of projection.visibleTurnItems) {
    if (row.sourceThreadId !== projection.thread.id) continue;
    const item = row.item;
    if (item.deferredWork) omissions.add(JSON.stringify([row.sourceItemId, item.deferredWork]));
    if (
      item.type !== "file_change" ||
      item.status !== "completed" ||
      (item.runId && rolledBack.has(item.runId))
    )
      continue;
    for (const path of item.changes?.length
      ? item.changes.map((change) => change.path)
      : [item.fileName]) {
      paths.add(pathKey(path, cwd));
    }
  }
  const addedOmission = [...omissions].some((key) => !current.omissions.has(key));
  let uncovered = current.rollback !== null && addedOmission;
  let incomplete = omissions.size > 0 || children.size > 0;
  const observeChild = (id: ThreadId, finished: Agent["completedAt"]) => {
    incomplete = true;
    const completion = finished ? String(finished.epochMilliseconds) : null;
    const prior = children.get(id);
    if (prior === completion) return;
    if (prior && completion && Number(prior) > Number(completion)) return;
    children.set(id, completion);
    newChild = true;
    // A cached session can miss children while unmounted. Only the initial observation seeds history.
    if (prior === undefined && completion && Number(completion) < openedAt) {
      if (current.rollback !== null) uncovered = true;
      return;
    }
    if (current.rollback === null && !completion) return;
    uncovered = true;
    if (completion) pending.push({ threadId: id, completion });
  };
  for (const [id, agent] of latest) {
    if (excluded.has(id)) continue;
    const terminal = ["completed", "failed", "cancelled", "interrupted"].includes(agent.status);
    // Terminal metadata may be edited long after completion.
    const prior = children.get(id);
    if (
      terminal &&
      !agent.completedAt &&
      prior &&
      (agent.startedAt?.epochMilliseconds ?? 0) <= Number(prior)
    ) {
      incomplete = true;
      continue;
    }
    observeChild(id, agent.completedAt ?? (terminal ? agent.updatedAt : null));
  }
  for (const shell of shells) {
    if (!latest.has(shell.id) && !excluded.has(shell.id) && !shell.deletedAt) {
      observeChild(shell.id, shell.activeRunId ? null : (shell.latestRunCompletedAt ?? null));
    }
  }
  const reconciled = current.reconciled && !uncovered;
  const partial = !reconciled && incomplete;
  if (
    current.rollback === rollback &&
    excluded.size === current.excluded.size &&
    !addedOmission &&
    omissions.size === current.omissions.size &&
    paths.size === current.paths.size &&
    !newChild &&
    partial === current.partial
  )
    return current;
  return {
    paths,
    partial,
    rollback,
    generation: previous.generation + Number(reset),
    uncoveredRevision: current.uncoveredRevision + Number(uncovered),
    omissions,
    excluded,
    children: newChild || reset ? children : current.children,
    pending,
    reconciled,
  };
}

export function reconcileSessionEdits(
  current: SessionEditCount,
  baseline: SessionEditCount,
  cwd: string,
  result: { files: readonly { path: string }[]; partial: boolean; unavailable: boolean } | null,
  child?: Child,
): SessionEditCount {
  if (current.generation !== baseline.generation) return current;
  if (baseline.rollback !== null && current.rollback !== baseline.rollback) return current;
  if (child && !current.pending.includes(child)) return current;
  const partial = !!child || !result || result.partial || result.unavailable;
  const paths = new Set(partial ? current.paths : []);
  for (const file of result?.files ?? []) paths.add(pathKey(file.path, cwd));
  for (const path of current.paths) if (!baseline.paths.has(path)) paths.add(path);
  const pending = current.pending.filter((entry) =>
    child ? entry !== child : partial || !baseline.pending.includes(entry),
  );
  const reconciled =
    !partial && pending.length === 0 && current.uncoveredRevision === baseline.uncoveredRevision;
  return { ...current, paths, pending, reconciled, partial: !reconciled };
}

export const loadSessionEdits = Effect.fn("loadSessionEdits")(function* (
  input: Pick<
    Parameters<typeof fetchEnvironmentBoundedThreadSnapshot>[0],
    "prepared" | "signer" | "remoteAuthorization" | "threadId"
  > & {
    readonly threads: readonly SessionThread[] | null;
    readonly cwd: string;
    readonly boundedChild?: boolean;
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
      if (agent.threadId !== threadId || !id) return;
      if (agent.remoteChild) {
        excluded.add(id);
        return;
      }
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
          ...(paths.length === 1 && item.additions !== undefined && item.deletions !== undefined
            ? { stat: { additions: item.additions, deletions: item.deletions } }
            : {}),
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
    if (input.boundedChild) {
      partial = true;
      return [];
    }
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
