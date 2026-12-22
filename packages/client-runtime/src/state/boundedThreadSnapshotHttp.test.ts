import { OrchestrationV2ThreadBoundedSnapshot, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { PrimaryConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import * as RpcHttp from "../rpc/http.ts";
import * as BoundedThreadSnapshotHttp from "./boundedThreadSnapshotHttp.ts";
import { loadSessionEdits } from "./sessionEdits.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: "environment-bounded" as never,
  label: "Bounded",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

const THREAD_ID = ThreadId.make("thread-bounded");
const NOW = "2026-06-20T00:00:00.000Z";

const FULL_SNAPSHOT_BODY = {
  snapshotSequence: 9,
  projection: {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: String(THREAD_ID),
      projectId: "project-1",
      title: "Full fallback thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: String(THREAD_ID),
      },
      forkedFrom: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: NOW,
  },
};

const AT = "2026-06-20T00:00:00.000Z";
const command = (id: string, ordinal: number) => ({
  id,
  type: "command_execution",
  threadId: String(THREAD_ID),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed",
  title: null,
  input: id,
  exitCode: 0,
  startedAt: AT,
  completedAt: AT,
  updatedAt: AT,
});
const LOCAL_ITEMS = [command("local-1", 1), command("local-2", 2)];
const DEPENDENCY = command("older-dependency", 0);
const VISIBLE = LOCAL_ITEMS.map((item, position) => ({
  position,
  visibility: "local",
  sourceThreadId: String(THREAD_ID),
  sourceItemId: item.id,
  item,
}));
const boundedBody = (compact: boolean) => ({
  snapshotSequence: 12,
  projection: {
    ...FULL_SNAPSHOT_BODY.projection,
    turnItems: compact ? [DEPENDENCY] : [...LOCAL_ITEMS, DEPENDENCY],
    visibleTurnItems: VISIBLE,
  },
  historyCursor: "bounded-cursor",
  hasMoreHistory: true,
  latestLocalTurnOrdinal: 2,
  ...(compact ? { turnItemsOmitLocalVisible: true } : {}),
});
const BoundedJson = Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot);
const idTableBody = () => {
  const decodeBoundedJson = Schema.decodeSync(BoundedJson);

  const snapshot = decodeBoundedJson(boundedBody(true));
  const encodeBoundedJson = Schema.encodeSync(BoundedJson);

  return encodeBoundedJson({ ...snapshot, idTable: true });
};

describe("boundedThreadSnapshotLoader", () => {
  const loadEdits = (
    fetchFn: typeof fetch,
    threads: Parameters<typeof loadSessionEdits>[0]["threads"],
    cwd = "/repo",
  ) =>
    loadSessionEdits({
      threadId: THREAD_ID,
      cwd,
      prepared: PREPARED,
      signer: Option.none(),
      threads,
    }).pipe(Effect.provide(RpcHttp.layerRemoteHttpClient(fetchFn)));

  const editSnapshot = (threadId: ThreadId, paths: string[]) => ({
    ...boundedBody(false),
    historyCursor: null,
    hasMoreHistory: false,
    projection: {
      ...FULL_SNAPSHOT_BODY.projection,
      thread: { ...FULL_SNAPSHOT_BODY.projection.thread, id: threadId },
      visibleTurnItems: paths.map((fileName, position) => ({
        position,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: String(position),
        item: { ...command(String(position), position), threadId, type: "file_change", fileName },
      })),
    },
  });

  it.effect.each([
    ["/repo", "./dir/../file", "/repo/file", "../outside", "/outside"],
    ["D:/repo", ".\\dir\\..\\file", "d:/REPO/file", "../outside", "D:\\outside"],
    [
      "\\\\host\\share\\repo",
      "dir/../file",
      "//HOST/share/repo/file",
      "../../outside",
      "\\\\host\\share\\outside",
    ],
  ] as const)(
    "groups normalized paths and respects the filesystem root at %s",
    ([cwd, first, second, escape, outside]) =>
      Effect.gen(function* () {
        const result = yield* loadEdits(
          () => Promise.resolve(Response.json(editSnapshot(THREAD_ID, [first, second, escape]))),
          [],
          cwd,
        );
        expect(result.files).toHaveLength(2);
        expect(result.files).toContainEqual(
          expect.objectContaining({ path: outside, outside: true }),
        );
        expect(result.files.find((file) => !file.outside)).toMatchObject({
          path: "file",
          edits: [{ itemId: "0" }, { itemId: "1" }],
        });
      }),
  );

  it.effect("continues from a failed child snapshot to its known grandchild", () =>
    Effect.gen(function* () {
      const child = ThreadId.make("failed");
      const grandchild = ThreadId.make("readable");
      const result = yield* loadEdits(
        (input) => {
          const url = String(input);
          if (url.includes(child)) return Promise.resolve(new Response(null, { status: 404 }));
          return Promise.resolve(
            Response.json(
              url.includes(grandchild)
                ? editSnapshot(grandchild, ["nested"])
                : editSnapshot(THREAD_ID, []),
            ),
          );
        },
        [child, grandchild].map((id) => ({
          id,
          lineage: {
            rootThreadId: THREAD_ID,
            parentThreadId: id === child ? THREAD_ID : child,
            relationshipToParent: "subagent",
          },
        })),
      );
      expect(result).toMatchObject({
        partial: true,
        unavailable: false,
        files: [{ path: "nested" }],
      });
    }),
  );

  it.effect(
    "finds archived children without family support and excludes later rollback records and remote tasks",
    () =>
      Effect.gen(function* () {
        const child = ThreadId.make("archived");
        const agent = (childThreadId: string, runId: string | null = null) => ({
          id: childThreadId,
          threadId: THREAD_ID,
          runId,
          parentNodeId: "parent",
          origin: "app_owned",
          createdBy: "agent",
          driver: "codex",
          providerInstanceId: "codex",
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "",
          title: null,
          model: null,
          status: "completed",
          result: null,
          startedAt: NOW,
          completedAt: NOW,
          updatedAt: NOW,
        });
        const root = editSnapshot(THREAD_ID, []);
        const requests: string[] = [];
        const result = yield* loadEdits((input) => {
          const url = new URL(String(input));
          requests.push(url.pathname);
          if (url.pathname.endsWith("/history"))
            return Promise.resolve(
              Response.json({
                snapshotSequence: 12,
                items: [],
                nextCursor: null,
                hasMoreHistory: false,
                subagents: [agent(child), agent("excluded", "rollback"), agent(THREAD_ID)],
              }),
            );
          if (url.pathname.includes(child))
            return Promise.resolve(Response.json(editSnapshot(child, ["archived.txt"])));
          return Promise.resolve(
            Response.json({
              ...root,
              hasMoreHistory: true,
              historyCursor: "older",
              projection: {
                ...root.projection,
                subagents: [
                  agent("excluded"),
                  {
                    ...agent("remote"),
                    remoteChild: {
                      environmentId: "elsewhere",
                      threadId: "remote",
                      label: "remote",
                    },
                  },
                ],
                runs: [
                  {
                    id: "rollback",
                    threadId: THREAD_ID,
                    ordinal: 1,
                    providerInstanceId: "codex",
                    modelSelection: root.projection.thread.modelSelection,
                    providerThreadId: null,
                    userMessageId: "msg",
                    rootNodeId: null,
                    activeAttemptId: null,
                    status: "rolled_back",
                    requestedAt: NOW,
                    startedAt: NOW,
                    completedAt: NOW,
                    checkpointId: null,
                    contextHandoffId: null,
                  },
                ],
              },
            }),
          );
        }, []);
        expect(result).toMatchObject({ partial: false, files: [{ path: "archived.txt" }] });
        expect(requests).toHaveLength(3);
      }),
  );

  it.effect(
    "recovers an unopened child's earlier edits without deferring work or following forks",
    () => {
      const child = ThreadId.make("idle-child");
      const fork = ThreadId.make("fork");
      const requests: URL[] = [];
      const edit = (id: string, ordinal: number) => ({
        position: ordinal,
        visibility: "local",
        sourceThreadId: child,
        sourceItemId: id,
        item: {
          ...command(id, ordinal),
          threadId: child,
          type: "file_change",
          fileName: "D:/config/settings.json",
        },
      });
      const fetchFn = ((input: RequestInfo | URL) => {
        const url = new URL(String(input));
        requests.push(url);
        const isChild = url.pathname.includes(child);
        const snapshot = boundedBody(false);
        return Promise.resolve(
          Response.json(
            url.pathname.endsWith("/history")
              ? {
                  snapshotSequence: 12,
                  items: [edit("old", 0), edit("new", 1)],
                  nextCursor: null,
                  hasMoreHistory: false,
                }
              : {
                  ...snapshot,
                  hasMoreHistory: isChild,
                  historyCursor: isChild ? "older" : null,
                  projection: {
                    ...snapshot.projection,
                    thread: { ...snapshot.projection.thread, id: isChild ? child : THREAD_ID },
                    visibleTurnItems: isChild ? [edit("new", 1)] : VISIBLE,
                  },
                },
          ),
        );
      }) satisfies typeof fetch;
      return Effect.gen(function* () {
        const lineage = { rootThreadId: THREAD_ID, parentThreadId: THREAD_ID };
        const result = yield* loadSessionEdits({
          threadId: THREAD_ID,
          cwd: "D:/project",
          prepared: PREPARED,
          signer: Option.none(),
          threads: [
            {
              id: THREAD_ID,
              lineage: { ...lineage, parentThreadId: null, relationshipToParent: null },
            },
            {
              id: child,
              lineage: { ...lineage, relationshipToParent: "subagent" },
            },
            {
              id: fork,
              lineage: { ...lineage, relationshipToParent: "fork" },
            },
          ],
        });
        expect(requests).toHaveLength(3);
        expect(
          requests.every(
            (url) => !url.searchParams.has("deferWork") && !url.searchParams.has("view"),
          ),
        ).toBe(true);
        expect(requests[2]?.searchParams.get("cursor")).toBe("older");
        expect(result).toMatchObject({
          partial: false,
          files: [
            {
              outside: true,
              edits: [
                { threadId: child, itemId: "old", revision: NOW },
                { threadId: child, itemId: "new" },
              ],
            },
          ],
        });
      }).pipe(Effect.provide(RpcHttp.layerRemoteHttpClient(fetchFn)));
    },
  );

  it.effect.each([
    ["an older server that ignores the opt-in", () => boundedBody(false)],
    ["a server that sends compact turnItems", () => boundedBody(true)],
    ["a server that also sends an ID table", idTableBody],
  ] as const)("requests compact turnItems and loads %s", ([, body]) => {
    const urls: string[] = [];
    const fetchFn = ((input: RequestInfo | URL) => {
      urls.push(String(input));
      return Promise.resolve(Response.json(body()));
    }) satisfies typeof fetch;

    return Effect.gen(function* () {
      const loader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader;
      const result = yield* loader.load(PREPARED, THREAD_ID);
      expect(new URL(urls[0]!).searchParams.get("compactTurnItems")).toBe("1");
      expect(new URL(urls[0]!).searchParams.get("compactIds")).toBe("1");
      expect(new URL(urls[0]!).searchParams.get("compactItemBodies")).toBe("1");
      expect(new URL(urls[0]!).searchParams.get("pruneOffWindowMessages")).toBe("1");
      expect(new URL(urls[0]!).searchParams.get("deferWork")).toBe("1");
      expect(new URL(urls[0]!).searchParams.get("deferTurns")).toBe("1");
      expect(result._tag).toBe("present");
      if (result._tag !== "present") return;
      expect(result.snapshot.projection.turnItems.map((item) => String(item.id))).toEqual([
        "local-1",
        "local-2",
        "older-dependency",
      ]);
      expect("turnItemsOmitLocalVisible" in result.snapshot).toBe(false);
      expect(result.history).toEqual({
        historyCursor: "bounded-cursor",
        hasMoreHistory: true,
        latestLocalTurnOrdinal: 2,
      });
    }).pipe(
      Effect.provide(
        Layer.provide(BoundedThreadSnapshotHttp.layer, RpcHttp.layerRemoteHttpClient(fetchFn)),
      ),
    );
  });

  it.effect("treats structured EnvironmentResourceNotFoundError from bounded as missing", () => {
    const fetchFn = ((input: RequestInfo | URL) => {
      const url = String(input);
      expect(url).toContain(`/api/orchestration/threads/${THREAD_ID}/bounded`);
      return Promise.resolve(
        Response.json(
          {
            _tag: "EnvironmentResourceNotFoundError",
            code: "not_found",
            reason: "thread_not_found",
            traceId: "trace-bounded-missing",
          },
          { status: 404 },
        ),
      );
    }) satisfies typeof fetch;

    return Effect.gen(function* () {
      const loader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader;
      const result = yield* loader.load(PREPARED, THREAD_ID);
      expect(result).toEqual({ _tag: "missing" });
    }).pipe(
      Effect.provide(
        Layer.provide(BoundedThreadSnapshotHttp.layer, RpcHttp.layerRemoteHttpClient(fetchFn)),
      ),
    );
  });

  it.effect(
    "uses socket fallback directly when the bounded endpoint has a transient failure",
    () => {
      const fetchFn = ((input: RequestInfo | URL) => {
        expect(String(input)).toContain("/bounded");
        return Promise.resolve(new Response("Service Unavailable", { status: 503 }));
      }) satisfies typeof fetch;

      return Effect.gen(function* () {
        const loader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader;
        const result = yield* loader.load(PREPARED, THREAD_ID);
        expect(result).toEqual({ _tag: "unavailable" });
      }).pipe(
        Effect.provide(
          Layer.provide(BoundedThreadSnapshotHttp.layer, RpcHttp.layerRemoteHttpClient(fetchFn)),
        ),
      );
    },
  );
});
