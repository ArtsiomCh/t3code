import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  CheckpointRef,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type AssetResource,
  type ClientSettings,
  type OrchestrationGetTurnDiffResult,
  type ReviewBranchCommitsResult,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type ScopedThreadRef,
  type VcsListRefsResult,
  type VcsStatusResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import { makeThreadFixture } from "~/test-fixtures";
import { useEnvironmentQuery } from "~/state/query";

type ResultAtom<A> = Atom.Atom<AsyncResult.AsyncResult<A, Error>>;

const state = vi.hoisted(() => ({
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  threadRef: null as ScopedThreadRef | null,
  previews: new Map<string | null, ResultAtom<ReviewDiffPreviewResult>>(),
  patch: null as unknown as ResultAtom<ReviewDiffPreviewSource>,
  diffFilesCollapsed: false,
  project: { workspaceRoot: "/project", repositoryIdentity: null } as {
    workspaceRoot: string;
    repositoryIdentity: { rootPath: string } | null;
    trackedFolders?: ReadonlyArray<unknown>;
  },
  toolCallItem: null as unknown,
  items: new Map<string, unknown>(),
  detailQueries: new Map<string, Atom.Atom<AsyncResult.AsyncResult<{ item: unknown }, unknown>>>(),
  session: null as ResultAtom<unknown> | null,
  detailTarget: null as unknown,
  config: null as unknown as Atom.Atom<{ scratchWorkspaceRoot: string | null }>,
  status: null as unknown as ResultAtom<VcsStatusResult>,
  statusByCwd: new Map<string, ResultAtom<VcsStatusResult>>(),
  taskFolder: null as ResultAtom<unknown> | null,
  localRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  remoteRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  commits: null as unknown as ResultAtom<ReviewBranchCommitsResult>,
  checkpoints: [] as unknown[],
  checkpointDiff: null as Partial<OrchestrationGetTurnDiffResult> | null,
  checkpointDiffReads: 0,
  turnItemDetailReads: 0,
  editorOpens: [] as string[],
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: { configValueAtom: () => state.config },
}));
vi.mock("~/state/orchestration", () => ({
  orchestrationEnvironment: { sessionEdits: () => state.session },
}));
vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: ({ input }: { input: { baseRef?: string } }) =>
      state.previews.get(input.baseRef ?? null)!,
    branchCommits: () => state.commits,
    diffFilePatch: () => state.patch,
    diffFileContents: {},
  },
}));
vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: ({ input }: { input: { cwd: string } }) =>
      state.statusByCwd.get(input.cwd) ?? state.status,
    listRefs: ({ input }: { input: { refKind: "local" | "remote" } }) =>
      input.refKind === "local" ? state.localRefs : state.remoteRefs,
  },
}));
vi.mock("~/state/entities", () => ({
  useThreadWorkspace: () =>
    state.thread === null
      ? null
      : { projectId: state.thread.projectId, worktreePath: state.thread.worktreePath },
  useProject: () => state.project,
  useThreadCheckpointSummaries: () => state.checkpoints,
  useQuietThreadVisibleTurnItems: () => [],
  useQuietThreadProjection: () => null,
  useEnvironmentSupportsReviewFileGroups: () => true,
}));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  filesystemEnvironment: { taskFolder: () => state.taskFolder },
}));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select: (settings: ClientSettings) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: state.diffFilesCollapsed }),
  updateClientSettings: async () => {},
}));
vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "dark",
  getRenderedAppearance: () => "dark",
  subscribeRenderedAppearance: () => () => {},
}));
vi.mock("~/state/queries", () => ({
  useCheckpointDiff: (_input: unknown, options?: { readonly enabled?: boolean }) => {
    if (options?.enabled) state.checkpointDiffReads += 1;
    return { data: state.checkpointDiff, error: null, isPending: false };
  },
  useTurnItemDetail: (target: { itemId: string } | null) => {
    state.detailTarget = target;
    if (target !== null) state.turnItemDetailReads += 1;
    const query = target && state.detailQueries.get(target.itemId);
    const result = useEnvironmentQuery(query ?? null);
    if (query) return result;
    const item = (target && state.items.get(target.itemId)) ?? state.toolCallItem;
    return {
      data: item ? { item } : null,
      error: item instanceof Error ? item.message : null,
      isPending: false,
    };
  },
  useDebouncedValue: <A,>(value: A) => value,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => async () => {} }));
vi.mock("~/editorPreferences", () => ({
  useOpenInPreferredEditor: () => async (target: string) => {
    state.editorOpens.push(target);
    return { _tag: "Success" };
  },
}));
vi.mock("~/fileContextMenu", () => ({ useFileContextMenuHandler: () => () => {} }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => {} }));
vi.mock("./diffs/DiffCommentAnnotation", () => ({
  DiffCommentAnnotation: ({
    kind,
    text,
    onTextChange,
  }: {
    kind: "draft" | "comment";
    text: string;
    onTextChange?: (text: string) => void;
  }) =>
    kind === "draft" ? (
      <textarea
        aria-label="Draft review comment"
        value={text}
        onChange={(event) => onTextChange?.(event.target.value)}
      />
    ) : null,
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (
    environmentId: EnvironmentId | null,
    resource: AssetResource | null,
    revision?: string | null,
  ) => {
    const valid =
      environmentId === EnvironmentId.make("environment") &&
      resource !== null &&
      (resource._tag === "draft-workspace-file"
        ? resource.cwd === cwd && resource.path.startsWith(`${cwd}/`)
        : (resource._tag === "workspace-file" || resource._tag === "media-file") &&
          state.thread !== null &&
          resource.threadId === state.thread.id &&
          resource.path.startsWith(`${cwd}/`));
    if (!valid) {
      return { _tag: "Failure" as const };
    }
    return {
      _tag: "Success" as const,
      url: `data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==#${revision ?? ""}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
  },
}));
vi.mock("./diffs/DiffFileTree", () => ({ DiffFileTree: () => null }));
vi.mock("./DiffFilePathCopyButton", () => ({ DiffFilePathCopyButton: () => null }));

import DiffPanel from "./DiffPanel";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useDiffPanelSessionStore, useDiffPanelStore } from "~/diffPanelStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

const cwd = "/project-worktree";
const errorMessage = "Could not find a common commit between 'origin/orphan' and HEAD.";

function preview(): ReviewDiffPreviewResult {
  return {
    cwd,
    generatedAt: DateTime.makeUnsafe("2026-10-30T00:00:00Z"),
    sources: [
      {
        id: "branch",
        kind: "branch-range",
        title: "Changes",
        baseRef: "main",
        headRef: "dev",
        diff: "",
        diffHash: "empty",
        truncated: false,
        patchesDeferred: true,
        files: [],
      },
    ],
  };
}

function setup(failedBaseRef: string | null) {
  const reset = () => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({
      ignoreWhitespace: null,
      collapsedFileKeysByScopeKey: {},
      knownFileKeysByScopeKey: {},
    });
    useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
  };
  reset();
  state.diffFilesCollapsed = false;
  state.project = { workspaceRoot: "/project", repositoryIdentity: null };
  state.statusByCwd.clear();
  state.taskFolder = null;
  state.toolCallItem = null;
  state.items.clear();
  state.detailQueries.clear();
  state.checkpoints = [];
  state.checkpointDiff = null;
  state.checkpointDiffReads = 0;
  state.turnItemDetailReads = 0;
  state.editorOpens = [];
  const patch = Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(
    AsyncResult.initial(),
  );
  state.patch = patch;
  state.threadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  state.thread = makeThreadFixture({
    ...state.threadRef,
    id: state.threadRef.threadId,
    projectId: ProjectId.make("project"),
    branch: "dev",
    worktreePath: cwd,
  });
  state.previews.clear();
  state.previews.set(null, Atom.make(AsyncResult.success(preview())));
  state.previews.set("main", Atom.make(AsyncResult.success(preview())));
  state.previews.set(failedBaseRef, Atom.make(AsyncResult.fail(new Error(errorMessage))));
  state.config = Atom.make({ scratchWorkspaceRoot: null });
  state.status = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: false,
      workingTree: { rootPath: cwd, files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    }),
  );
  const refs = (names: string[], isRemote: boolean): VcsListRefsResult => ({
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: names.length,
    refs: names.map((name) => ({
      name,
      isRemote,
      ...(isRemote ? { remoteName: "origin" } : {}),
      current: name === "dev",
      isDefault: name === "main",
      worktreePath: null,
    })),
  });
  state.localRefs = Atom.make(AsyncResult.success(refs(["dev", "main"], false)));
  state.remoteRefs = Atom.make(AsyncResult.success(refs(["origin/orphan"], true)));
  state.commits = Atom.make(AsyncResult.success({ commits: [], truncated: false }));
  useDiffPanelStore.getState().selectBranchBaseRef(state.threadRef, failedBaseRef);
  const registry = AtomRegistry.make();
  return {
    registry,
    patch,
    threadRef: state.threadRef,
    [Symbol.dispose]() {
      registry.dispose();
      reset();
    },
  };
}

// The file panel reads below the thread's folder; anything else goes to the editor.
it.each([
  { repository: `${cwd}/api`, surface: "file:api/notes.txt" },
  { repository: "/elsewhere/api", surface: null },
])("opens a selected repository's changed file at $repository", async ({ repository, surface }) => {
  using context = setup(null);
  const path = "notes.txt";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    kind: "working-tree" as const,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  state.previews.set(null, Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  const threadFolderStatus = AsyncResult.getOrThrow(context.registry.get(state.status));
  state.status = Atom.make(AsyncResult.success({ ...threadFolderStatus, isRepo: false }));
  state.project = { ...state.project, trackedFolders: [{}] };
  state.taskFolder = Atom.make(
    AsyncResult.success({
      taskFolder: {
        root: cwd,
        repositories: [{ repositoryPath: repository, name: "api", worktreePath: repository }],
      },
    }),
  );
  useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByText(path, { exact: true }));
  const { activeSurfaceId } = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    context.threadRef,
  );
  expect(activeSurfaceId?.startsWith("file:") ? activeSurfaceId : null).toBe(surface);
  expect(state.editorOpens).toEqual(surface === null ? [`${repository}/${path}`] : []);
});

// A repository the picker selects in a plain task folder has a status of its own.
it.each([{ checkout: "the thread folder", repository: null }])(
  "rereads the Uncommitted list after the Git menu commits $checkout",
  async ({ repository }) => {
    using context = setup(null);
    const path = "committed.txt";
    const metadata = preview();
    const source = {
      ...metadata.sources[0]!,
      kind: "working-tree" as const,
      files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
    };
    let reads = 0;
    state.previews.set(
      null,
      Atom.readable(() => {
        reads += 1;
        return AsyncResult.success({ ...metadata, sources: [source] });
      }),
    );
    const dirty = (insertions: number) =>
      AsyncResult.success({
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: "dev",
        hasWorkingTreeChanges: insertions > 0,
        workingTree: { rootPath: cwd, files: [], insertions, deletions: 0 },
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      });
    const status = Atom.make(dirty(1));
    if (repository === null) {
      state.status = status;
    } else {
      state.status = Atom.make(
        AsyncResult.success({
          ...AsyncResult.getOrThrow(dirty(0)),
          isRepo: false,
          refName: null,
          workingTree: { files: [], insertions: 0, deletions: 0 },
        }),
      );
      state.statusByCwd.set(repository, status);
      state.project = { ...state.project, trackedFolders: [{}] };
      state.taskFolder = Atom.make(
        AsyncResult.success({
          taskFolder: {
            root: cwd,
            repositories: [{ repositoryPath: repository, name: "api", worktreePath: repository }],
          },
        }),
      );
    }
    useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
    const readsBeforeCommit = reads;
    // The commit leaves nothing uncommitted, and status says so.
    context.registry.set(status, dirty(0));
    await vi.waitFor(() => expect(reads).toBeGreaterThan(readsBeforeCommit));
  },
);

it.each([false])(
  "expands an unloaded file on the first click with default collapse %s",
  async (collapsed) => {
    using context = setup("origin/orphan");
    state.diffFilesCollapsed = collapsed;
    const path = `pending-${collapsed}.txt`;
    const metadata = preview();
    const source = {
      ...metadata.sources[0]!,
      files: [{ path, previousPath: null, additions: 1, deletions: 1 }],
    };
    state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
    useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RegistryContext.Provider>,
    );
    const toggle = screen.getByRole("button", { name: `Expand ${path}`, exact: true });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    await act(() =>
      context.registry.set(
        context.patch,
        AsyncResult.success({
          ...source,
          diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`,
        }),
      ),
    );
    const loadedToggle = screen.getByRole("button", { name: `Collapse ${path}`, exact: true });
    await expect.element(loadedToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("after", { exact: true })).toBeVisible();
    await userEvent.click(loadedToggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  },
);

it("says a turn diff cut off at the server's size limit is incomplete", async () => {
  using context = setup("origin/orphan");
  state.checkpoints = [
    {
      runId: "run",
      checkpointTurnCount: 1,
      checkpointRef: "ref",
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  state.checkpointDiff = {
    diff: "diff --git a/first.txt b/first.txt\n--- a/first.txt\n+++ b/first.txt\n@@ -0,0 +1 @@\n+visible\n\n[truncated]",
  };
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run"));
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("first.txt", { exact: true }).first()).toBeVisible();
  await expect
    .element(screen.getByText("This preview exceeds the size limit. Changes shown are incomplete."))
    .toBeVisible();
});

it("falls back to session edits when a direct open resolves outside Git without changing the saved scope", async () => {
  using context = setup("main");
  const repo = AsyncResult.getOrThrow(context.registry.get(state.status));
  const status = Atom.make<AsyncResult.AsyncResult<VcsStatusResult, Error>>(AsyncResult.initial());
  state.status = status;
  state.session = Atom.make(AsyncResult.success({ files: [] }));
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );
  const changes = screen.getByRole("button", { name: "Diff scope: Changes" });
  await expect.element(changes).toBeVisible();
  context.registry.set(status, AsyncResult.success({ ...repo, isRepo: false }));
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: Session edits" }))
    .toBeVisible();
  context.registry.set(status, AsyncResult.success(repo));
  await expect.element(changes).toBeVisible();
});

it.each([
  ["foo.ts", "--- /dev/null\n+++ b/foo.ts\n@@ -0,0 +1 @@\n+created\n", "created", "add"],
  ["foo.ts", "--- a/foo.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed\n", "removed", "delete"],
  ["b/foo.ts", "--- /dev/null\n+++ b/b/foo.ts\n@@ -0,0 +1 @@\n+nested\n", "nested", undefined],
  ["foo.ts", "unsupported patch", "Couldn't load this diff.", undefined],
  [
    "foo.ts",
    "--- /dev/null\n+++ b/foo.ts\n@@ -0,0 +1 @@\n+created\n--- /dev/null\n+++ b/b/foo.ts\n@@ -0,0 +1,2 @@\n+nested\n+second\n",
    "created",
    "add",
    "b/foo.ts",
  ],
  [
    "foo.ts",
    "--- a/foo.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed\n--- a/a/foo.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-nested\n-second\n",
    "removed",
    "delete",
    "a/foo.ts",
  ],
  [
    "foo.ts",
    "--- a/b/foo.ts\n+++ b/b/foo.ts\n@@ -1 +1 @@\n-old\n+nested\n--- /dev/null\n+++ b/foo.ts\n@@ -0,0 +1 @@\n+created\n",
    "created",
    "add",
    "b/foo.ts",
    "modify",
  ],
  [
    "foo.ts",
    "--- a/a/foo.ts\n+++ b/a/foo.ts\n@@ -1 +1 @@\n-old\n+nested\n--- a/foo.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed\n",
    "removed",
    "delete",
    "a/foo.ts",
    "modify",
  ],
  [
    "foo.ts",
    "--- /dev/null\n+++ b/foo.ts\n@@ -0,0 +1 @@\n+created\n--- a/b/foo.ts\n+++ b/b/foo.ts\n@@ -1 +1 @@\n-old\n+nested\n",
    "created",
    "add",
    "b/foo.ts",
    "modify",
    true,
  ],
  [
    "foo.ts",
    "--- a/foo.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed\n--- a/a/foo.ts\n+++ b/a/foo.ts\n@@ -1 +1 @@\n-old\n+nested\n",
    "removed",
    "delete",
    "a/foo.ts",
    "modify",
    true,
  ],
] as const)(
  "renders a recorded edit for %s (%s)",
  async (...[path, diffStr, expected, operation, sibling, siblingOperation, primaryFirst]) => {
    using context = setup("origin/orphan");
    const changes = [
      { path, operation },
      ...(sibling ? [{ path: sibling, operation: siblingOperation ?? operation }] : []),
    ];
    if (siblingOperation && !primaryFirst) changes.reverse();
    state.toolCallItem = {
      type: "file_change",
      fileName: path,
      diffStr,
      ...(operation && { changes }),
    };
    const edit = {
      sessionCwd: cwd,
      threadId: context.threadRef.threadId,
      itemId: TurnItemId.make("edit"),
      revision: "2026-06-20T00:00:00.000Z",
    };
    state.session = Atom.make(
      AsyncResult.success({
        files: [path, ...(sibling ? [sibling] : [])].map((path) => ({
          path,
          outside: false,
          edits: [edit],
        })),
      }),
    );
    useDiffPanelStore.getState().selectSession(context.threadRef);
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </RegistryContext.Provider>,
    );
    const file = screen.getByRole("button", { name: new RegExp("^" + path) });
    await userEvent.click(file);
    await expect.element(screen.getByText(expected, { exact: true })).toBeVisible();
    if (operation) {
      await expect
        .element(file.getByRole("group"))
        .toHaveTextContent(operation === "add" ? "+1-0" : "+0-1");
      await expect.element(screen.getByText(/\/dev\/null/)).not.toBeInTheDocument();
      if (sibling) {
        await expect.element(screen.getByText("nested", { exact: true })).not.toBeInTheDocument();
        await userEvent.click(file);
        const nested = screen.getByRole("button", { name: new RegExp(sibling) });
        await userEvent.click(nested);
        await expect
          .element(nested.getByRole("group"))
          .toHaveTextContent(
            siblingOperation === "modify" ? "+1-1" : operation === "add" ? "+2-0" : "+0-2",
          );
        await expect.element(screen.getByText("nested", { exact: true })).toBeVisible();
        await expect.element(screen.getByText(expected, { exact: true })).not.toBeInTheDocument();
      }
    }
  },
);

it("checks visible edits before expansion and prioritizes opened files over background reads", async () => {
  using context = setup("origin/orphan");
  useDiffPanelSessionStore.getState().setIgnoreWhitespace(true);
  const edit = (id: string) => ({
    ...(id === "48" ? { stat: { additions: 1, deletions: 1 } } : {}),
    sessionCwd: cwd,
    threadId: context.threadRef.threadId,
    itemId: TurnItemId.make(id),
    revision: "2026-06-20T00:00:00.000Z",
  });
  const paths = ["first", ...Array.from({ length: 50 }, (_, index) => String(index)), "last"];
  state.session = Atom.make(
    AsyncResult.success({
      files: paths.map((path) => ({
        path,
        outside: path === "first",
        edits: path === "last" ? [edit("49"), edit("patch")] : [edit(path)],
      })),
    }),
  );
  for (const path of paths) {
    state.items.set(path, {
      type: "file_change",
      status: "completed",
      fileName: path,
      diffStr: " ",
    });
  }
  state.items.set("3", new Error("Persistent failure"));
  state.items.set("4", new Error("Background request failed"));
  state.items.set("48", {
    type: "file_change",
    fileName: "48",
    diffStr: "--- a/48\n+++ b/48\n@@ -1 +1 @@\n-before\n+  before\n",
  });
  state.items.set("49", {
    type: "file_change",
    status: "completed",
    changes: [{ path: "49" }, { path: "last" }],
  });
  state.items.set("patch", {
    type: "file_change",
    fileName: "last",
    diffStr: "--- a/last\n+++ b/last\n@@ -1 +1 @@\n-before\n+after\n",
  });
  const gates = new Map(["0", "1", "2", "patch"].map((id) => [id, Promise.withResolvers<void>()]));
  const requests: string[] = [];
  let outstanding = 0;
  let peak = 0;
  for (const id of state.items.keys()) {
    state.detailQueries.set(
      id,
      Atom.make(
        Effect.tryPromise({
          try: async () => {
            requests.push(id);
            peak = Math.max(peak, ++outstanding);
            await gates.get(id)?.promise;
            outstanding--;
            const item = state.items.get(id);
            if (item instanceof Error) throw item;
            return { item };
          },
          catch: (cause) => ({ _tag: "DetailFailed", cause }),
        }),
      ).pipe(Atom.keepAlive),
    );
  }
  useDiffPanelStore.getState().selectSession(context.threadRef);
  await using screen = await render(
    <StrictMode>
      <RegistryContext.Provider value={context.registry}>
        <div className="flex h-[480px] flex-col">
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RegistryContext.Provider>
    </StrictMode>,
  );
  const first = screen.getByRole("button", { name: /first No diff recorded/ });
  await expect.element(first).toHaveAttribute("aria-expanded", "false");
  const outside = screen.getByRole("button", { name: "Outside project" });
  const inside = screen.getByRole("button", { name: "In project" });
  await expect.element(outside).toHaveAttribute("aria-expanded", "true");
  await expect.element(inside).toHaveAttribute("aria-expanded", "true");
  expect(outside.element().compareDocumentPosition(inside.element())).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expect(requests).toEqual(["first", "0", "1", "2"]);
  for (const name of ["24", "40", "3"]) {
    const header = screen.getByRole("button", { name, exact: true });
    header.element().scrollIntoView();
    await expect.element(header).toBeInViewport();
  }
  await userEvent.click(screen.getByRole("button", { name: "7", exact: true }));
  expect(outstanding).toBe(3);
  await userEvent.click(inside);
  await expect.element(inside).toHaveAttribute("aria-expanded", "false");
  await expect.element(first).toBeVisible();
  gates.get("0")!.resolve();
  await vi.waitFor(() => expect(outstanding).toBe(2));
  await userEvent.click(outside);
  await expect.element(first).not.toBeInTheDocument();
  expect(requests).toEqual(["first", "0", "1", "2"]);
  await userEvent.click(inside);
  await expect.element(outside).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(screen.getByText("This file change was recorded without a diff."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /This thread.*No diff recorded/ }))
    .toBeVisible();
  expect(requests[4]).toBe("7");
  await userEvent.click(screen.getByRole("button", { name: /^7 No diff recorded/ }));
  await expect.element(screen.getByRole("button", { name: /^5 No diff recorded/ })).toBeVisible();
  gates.set("3", Promise.withResolvers<void>());
  gates.set("4", Promise.withResolvers<void>());
  state.items.set("4", { type: "file_change", fileName: "4", newStr: "recovered" });
  await userEvent.click(screen.getByRole("button", { name: "4", exact: true }));
  await expect.element(screen.getByText("Loading diff…")).toBeVisible();
  await vi.waitFor(() => expect(requests.filter((id) => id === "4")).toHaveLength(2));
  await userEvent.click(screen.getByRole("button", { name: "3", exact: true }));
  expect(requests.filter((id) => id === "3")).toHaveLength(1);
  gates.get("4")!.resolve();
  await expect.element(screen.getByText("recovered")).toBeVisible();
  await vi.waitFor(() => expect(requests.filter((id) => id === "3")).toHaveLength(2));
  await expect.element(screen.getByText("Loading diff…")).toBeVisible();
  gates.get("3")!.resolve();
  await expect.element(screen.getByText("Couldn't load this diff.")).toBeVisible();
  expect(requests.filter((id) => id === "3")).toHaveLength(2);
  expect(requests.filter((id) => id === "4")).toHaveLength(2);
  gates.get("1")!.resolve();
  gates.get("2")!.resolve();
  expect(requests).not.toContain("patch");
  screen.getByText("last", { exact: true }).element().scrollIntoView();
  await expect.element(screen.getByRole("button", { name: /^49 No diff recorded/ })).toBeVisible();
  expect(requests.filter((id) => id === "49")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "last", exact: true }).element()).toBeVisible();
  gates.get("patch")!.resolve();
  const last = screen.getByRole("button", { name: /last Some edits have no diff/ });
  await expect.element(last).toHaveAttribute("aria-expanded", "false");
  await expect.element(last.getByRole("group")).toHaveTextContent("+1-1");
  await userEvent.click(last);
  await expect.element(screen.getByText("after", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /This thread.*Some edits have no diff/ }))
    .toBeVisible();
  await userEvent.click(last);
  await expect.element(last).toHaveAttribute("aria-expanded", "false");
  const whitespace = screen.getByRole("button", { name: /^48 / });
  const counts = whitespace.getByRole("group");
  await expect.element(whitespace).toHaveAttribute("aria-expanded", "false");
  await expect.element(counts).toHaveTextContent("+0-0");
  await userEvent.click(whitespace);
  await expect.element(whitespace).toHaveAttribute("aria-expanded", "true");
  await expect.element(counts).toHaveTextContent("+0-0");
  await userEvent.click(screen.getByRole("button", { name: "Show whitespace changes" }));
  await expect.element(counts).toHaveTextContent("+1-1");
  expect(requests.filter((id) => id === "48")).toHaveLength(1);
  expect(peak).toBe(3);
});

it.each(["/repo/apps/web", "/child"])(
  "opens an unopened child's session edit in %s",
  async (sessionCwd) => {
    using context = setup("origin/orphan");
    state.diffFilesCollapsed = true;
    // A local thread in a project that is the repository's apps/web folder.
    state.thread = { ...state.thread!, worktreePath: null };
    state.project = { workspaceRoot: "/repo/apps/web", repositoryIdentity: { rootPath: "/repo" } };
    const status = AsyncResult.getOrThrow(context.registry.get(state.status));
    state.status = Atom.make(
      AsyncResult.success({ ...status, workingTree: { ...status.workingTree, rootPath: "/repo" } }),
    );
    // Claude's Edit can record a path relative to the workspace, unlike the repository's diffs.
    const path = sessionCwd === "/child" ? "/child/src/a.ts" : "src/a.ts";
    state.toolCallItem = {
      type: "file_change",
      fileName: "src/a.ts",
      changes: [{ path: "src/a.ts" }, { path: "src/b.ts" }],
      diffStr:
        "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-before\n+after\ndiff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1,2 @@\n-other\n+hidden\n+secret\n",
    };
    const target = {
      threadId: ThreadId.make("unopened-child"),
      itemId: TurnItemId.make("older-edit"),
      revision: "2026-06-20T00:00:00.000Z",
    };
    const session = Atom.make<AsyncResult.AsyncResult<unknown, Error>>(
      AsyncResult.success({
        files: [
          {
            path,
            outside: sessionCwd === "/child",
            edits: [
              { ...target, sessionCwd, agent: "Idle child" },
              { ...target, sessionCwd, agent: "Idle child", itemId: TurnItemId.make("later-edit") },
              {
                ...target,
                sessionCwd,
                agent: "Other child",
                threadId: ThreadId.make("other-child"),
              },
            ],
          },
        ],
      }),
    );
    state.session = session;
    useDiffPanelStore.getState().selectSession(context.threadRef);
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div className="flex h-[600px] flex-col">
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RegistryContext.Provider>,
    );
    const file = screen.getByRole("button", { name: new RegExp(path) });
    await expect.element(file.getByRole("group")).toHaveTextContent("+3-3");
    await userEvent.click(file);
    const child = screen.getByRole("button", { name: /Idle child/ });
    await expect.element(child).toHaveAttribute("aria-expanded", "true");
    await expect.element(child.getByRole("group")).toHaveTextContent("+2-2");
    await expect.element(file.getByRole("group")).toHaveTextContent("+3-3");
    const other = screen.getByRole("button", { name: /Other child/ });
    await expect.element(other).toHaveAttribute("aria-expanded", "true");
    await expect.element(other.getByRole("group")).toHaveTextContent("+1-1");
    await expect.element(screen.getByText("secret")).not.toBeInTheDocument();
    await userEvent.click(child);
    await expect.element(child).toHaveAttribute("aria-expanded", "false");
    await expect.element(other).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("after", { exact: true })).toBeVisible();
    await userEvent.click(other);
    await expect.element(other).toHaveAttribute("aria-expanded", "false");
    await expect.element(child).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("after", { exact: true })).not.toBeInTheDocument();
    await userEvent.click(other);
    await expect.element(other).toHaveAttribute("aria-expanded", "true");
    await expect.element(child).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("after", { exact: true })).toBeVisible();
    await userEvent.click(other);
    await userEvent.click(file);
    await expect.element(file.getByRole("group")).toHaveTextContent("+3-3");
    await expect.element(file).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(file);
    await expect.element(child).toHaveAttribute("aria-expanded", "true");
    await expect.element(other).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(child);
    await act(() =>
      context.registry.set(
        session,
        AsyncResult.success({
          files: [
            {
              path,
              outside: sessionCwd === "/child",
              edits: [{ ...target, sessionCwd, agent: "Idle child" }],
            },
          ],
        }),
      ),
    );
    await expect.element(child).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(child);
    await expect.element(child).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(child);
    await expect.element(child).toHaveAttribute("aria-expanded", "true");
  },
);

it("selects the first matching base ref on Enter after searching", async () => {
  using context = setup("origin/orphan");
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("combobox", { name: /Change comparison target/ }));
  const searchInput = page.getByPlaceholder("Search refs...");
  await userEvent.type(searchInput, "orphan");
  await expect.element(page.getByRole("option", { name: /origin\/orphan/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(searchInput).not.toBeInTheDocument();
  const key = scopedThreadKey(context.threadRef);
  await vi.waitFor(() => {
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({
      kind: "branch",
      baseRef: "origin/orphan",
    });
    expect(useDiffPanelStore.getState().branchBaseRefByThreadKey[key]).toBe("origin/orphan");
  });
});
it("skips diff, patch, status, checkpoint, and ref queries while hidden and loads them on show", async () => {
  using context = setup("origin/orphan");
  state.config = Atom.make({ scratchWorkspaceRoot: state.project.workspaceRoot });
  state.taskFolder = Atom.make(AsyncResult.initial());
  const path = "changed.ts";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  let previewReads = 0;
  let patchReads = 0;
  let statusReads = 0;
  let localRefReads = 0;
  let remoteRefReads = 0;
  let commitReads = 0;
  const statusValue = context.registry.get(state.status);
  const localRefsValue = context.registry.get(state.localRefs);
  const remoteRefsValue = context.registry.get(state.remoteRefs);
  const commitsValue = context.registry.get(state.commits);

  state.previews.set(
    "main",
    Atom.readable(() => {
      previewReads += 1;
      return AsyncResult.success({ ...metadata, sources: [source] });
    }),
  );
  state.patch = Atom.readable(() => {
    patchReads += 1;
    return AsyncResult.success({
      ...source,
      diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`,
    });
  });
  state.status = Atom.readable(() => {
    statusReads += 1;
    return statusValue;
  });
  state.localRefs = Atom.readable(() => {
    localRefReads += 1;
    return localRefsValue;
  });
  state.remoteRefs = Atom.readable(() => {
    remoteRefReads += 1;
    return remoteRefsValue;
  });
  state.commits = Atom.readable(() => {
    commitReads += 1;
    return commitsValue;
  });
  state.checkpoints = [
    {
      runId: RunId.make("run-1"),
      checkpointTurnCount: 1,
      checkpointRef: CheckpointRef.make("refs/t3/root-1"),
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");

  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-1"
          visible={false}
        />
      </div>
    </RegistryContext.Provider>,
  );

  // Mutations and selection changes while hidden must fire zero diff/VCS/checkpoint/ref queries.
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-2"
          visible={false}
        />
      </div>
    </RegistryContext.Provider>,
  );
  await act(() => {
    useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run-1"));
  });
  await act(() => {
    useDiffPanelStore.getState().selectToolCall(context.threadRef, {
      threadId: context.threadRef.threadId,
      itemId: TurnItemId.make("edit"),
      revision: "1",
    });
  });
  expect({
    previewReads,
    patchReads,
    statusReads,
    localRefReads,
    remoteRefReads,
    commitReads,
    checkpointDiffReads: state.checkpointDiffReads,
    turnItemDetailReads: state.turnItemDetailReads,
  }).toEqual({
    previewReads: 0,
    patchReads: 0,
    statusReads: 0,
    localRefReads: 0,
    remoteRefReads: 0,
    commitReads: 0,
    checkpointDiffReads: 0,
    turnItemDetailReads: 0,
  });

  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-2"
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  expect(state.turnItemDetailReads).toBeGreaterThan(0);

  await act(() => {
    useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  });

  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
  expect(previewReads).toBeGreaterThan(0);
  expect(patchReads).toBeGreaterThan(0);
  expect(statusReads).toBeGreaterThan(0);
  expect(localRefReads).toBe(0);
  expect(remoteRefReads).toBe(0);
  expect(commitReads).toBe(0);

  await userEvent.click(screen.getByRole("button", { name: /^Diff scope:/ }));
  await vi.waitFor(() => expect(commitReads).toBeGreaterThan(0));
});

it("defers listRefs queries until the base-ref picker is opened", async () => {
  using context = setup("origin/orphan");
  let localRefReads = 0;
  let remoteRefReads = 0;
  const localRefsValue = context.registry.get(state.localRefs);
  const remoteRefsValue = context.registry.get(state.remoteRefs);
  state.localRefs = Atom.readable(() => {
    localRefReads += 1;
    return localRefsValue;
  });
  state.remoteRefs = Atom.readable(() => {
    remoteRefReads += 1;
    return remoteRefsValue;
  });
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");

  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );

  const combobox = screen.getByRole("combobox", { name: /Change comparison target/ });
  await expect.element(combobox).toBeVisible();
  expect(localRefReads).toBe(0);
  expect(remoteRefReads).toBe(0);

  await userEvent.click(combobox);
  await expect.element(page.getByRole("option", { name: "main", exact: true })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /origin\/orphan/ })).toBeVisible();
  expect(localRefReads).toBeGreaterThan(0);
  expect(remoteRefReads).toBeGreaterThan(0);
});

it("preserves unsaved annotation drafts across hide and reopen without reading while hidden", async () => {
  using context = setup("origin/orphan");
  const path = "annotated.ts";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 1, deletions: 1 }],
  };
  let previewReads = 0;
  let patchReads = 0;
  state.previews.set(
    "main",
    Atom.readable(() => {
      previewReads += 1;
      return AsyncResult.success({ ...metadata, sources: [source] });
    }),
  );
  state.patch = Atom.readable(() => {
    patchReads += 1;
    return AsyncResult.success({
      ...source,
      diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`,
    });
  });
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");

  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-1"
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );

  const addedLine = screen.getByText("after", { exact: true });
  await expect.element(addedLine).toBeVisible();
  await userEvent.hover(addedLine);
  const gutterButton = await vi.waitFor(() => {
    const button = screen.container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector<HTMLButtonElement>("[data-utility-button]");
    expect(button).not.toBeNull();
    return button!;
  });
  await userEvent.click(gutterButton);

  const draftBox = screen.getByRole("textbox", { name: "Draft review comment", exact: true });
  await expect.element(draftBox).toBeVisible();
  await userEvent.fill(draftBox, "Keep this unsaved comment");
  await expect.element(draftBox).toHaveValue("Keep this unsaved comment");

  const previewReadsBeforeHide = previewReads;
  const patchReadsBeforeHide = patchReads;

  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-1"
          visible={false}
        />
      </div>
    </RegistryContext.Provider>,
  );
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-2"
          visible={false}
        />
      </div>
    </RegistryContext.Provider>,
  );

  expect(previewReads).toBe(previewReadsBeforeHide);
  expect(patchReads).toBe(patchReadsBeforeHide);

  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-2"
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );

  await expect.element(draftBox).toBeVisible();
  await expect.element(draftBox).toHaveValue("Keep this unsaved comment");

  // Changing scope while hidden must drop the previous scope's retained preview instead of reusing it.
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-2"
          visible={false}
        />
      </div>
    </RegistryContext.Provider>,
  );
  await act(() => {
    useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
  });
  await expect.element(draftBox).not.toBeInTheDocument();
});

it("hides Latest turn in the diff scope menu until a turn completes", async () => {
  using context = setup("origin/orphan");
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );

  const scopeButton = screen.getByRole("button", { name: "Diff scope: Changes" });
  await userEvent.click(scopeButton);
  await expect
    .element(page.getByRole("menuitemradio", { name: "Changes", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Latest turn", exact: true }))
    .not.toBeInTheDocument();

  await userEvent.keyboard("{Escape}");
  state.checkpoints = [
    {
      runId: RunId.make("run-1"),
      checkpointTurnCount: 1,
      checkpointRef: CheckpointRef.make("refs/t3/root-1"),
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );

  await userEvent.click(scopeButton);
  const latestTurnItem = page.getByRole("menuitemradio", { name: "Latest turn", exact: true });
  await expect.element(latestTurnItem).toBeVisible();
  await userEvent.click(latestTurnItem);
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: Latest turn" }))
    .toBeVisible();
});
it("keeps session files and previews independent of the selected Git base", async () => {
  using context = setup("unused");
  const nested = cwd + "/api";
  state.project = { ...state.project, trackedFolders: [{}] };
  const status = AsyncResult.getOrThrow(context.registry.get(state.status));
  state.statusByCwd.set(
    nested,
    Atom.make(
      AsyncResult.success({
        ...status,
        workingTree: { ...status.workingTree, rootPath: nested },
      }),
    ),
  );
  state.taskFolder = Atom.make(
    AsyncResult.success({
      taskFolder: {
        root: cwd,
        projectIsWorktree: false,
        repositories: [
          { repositoryPath: "/other", name: "other", worktreePath: cwd + "/other" },
          { repositoryPath: "/api", name: "api", worktreePath: nested },
        ],
      },
    }),
  );
  const metadata = preview();
  state.previews.set(
    "main",
    Atom.make(
      AsyncResult.success({
        ...metadata,
        cwd: nested,
        sources: metadata.sources.map((source) => ({
          ...source,
          files: [
            { path: "covered.ts", previousPath: null, additions: 1, deletions: 0 },
            { path: "git-only.ts", previousPath: null, additions: 1, deletions: 0 },
          ],
        })),
      }),
    ),
  );
  const store = useDiffPanelStore.getState();
  store.selectGitRepository(context.threadRef, "/api");
  store.selectBranchBaseRef(context.threadRef, "main");
  store.selectSession(context.threadRef);
  const edit = {
    threadId: context.threadRef.threadId,
    sessionCwd: cwd,
    revision: "2026-06-20T00:00:00.000Z",
  };
  state.session = Atom.make(
    AsyncResult.success({
      files: ["api/covered.ts", "src/foo", "notes", "b/src/foo"].map((path) => ({
        path,
        outside: false,
        edits: [{ ...edit, itemId: TurnItemId.make(path) }],
      })),
    }),
  );
  state.items.set("notes", { type: "file_change", fileName: "notes", newStr: "recorded notes" });
  state.items.set("b/src/foo", {
    type: "file_change",
    fileName: "b/src/foo",
    changes: [{ path: "b/src/foo" }, { path: "src/foo" }],
    newStr: "ambiguous",
  });
  state.toolCallItem = {
    type: "file_change",
    fileName: "src/foo",
    changes: [{ path: "src/foo" }, { path: "b/src/foo" }],
    diffStr:
      "--- a/src/foo\n+++ b/src/foo\n@@ -1 +1 @@\n-before\n+after\n--- a/b/src/foo\n+++ b/b/src/foo\n@@ -1 +1 @@\n-old\n+unrelated\n",
  };
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId="rev"
        visible
      />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("api/covered.ts")).toBeVisible();
  await expect.element(screen.getByText(/git-only\.ts/)).not.toBeInTheDocument();
  await act(() => store.selectBranchBaseRef(context.threadRef, null));
  await expect.element(screen.getByText("api/covered.ts")).not.toBeInTheDocument();
  await act(() => store.selectSession(context.threadRef));
  await expect.element(screen.getByText("api/covered.ts")).toBeVisible();
  await expect.element(screen.getByText(/git-only\.ts/)).not.toBeInTheDocument();
  const file = screen.getByText("src/foo", { exact: true });
  await userEvent.click(file);
  await expect.element(screen.getByText("after", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("unrelated", { exact: true })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /This thread/ }));
  await expect.element(screen.getByText("after", { exact: true })).not.toBeInTheDocument();
  await userEvent.click(file);
  await userEvent.click(screen.getByText("notes", { exact: true }));
  await expect.element(screen.getByText("recorded notes")).toBeVisible();
  await userEvent.click(screen.getByText("b/src/foo", { exact: true }));
  await expect.element(screen.getByText("No patch available for this selection.")).toBeVisible();
  await expect.element(screen.getByText("ambiguous")).not.toBeInTheDocument();
});
