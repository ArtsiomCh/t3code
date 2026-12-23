import type { FileDiffMetadata } from "@pierre/diffs/types";
import { PREFERRED_HIGHLIGHTER } from "../lib/syntaxHighlighting";
import { FileDiff } from "@pierre/diffs/react";
import { ChevronRightIcon } from "lucide-react";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  buildFileDiffEntries,
  getDiffLineStat,
  getRenderablePatch,
  resolveFileDiffPath,
  useDiffThemeName,
} from "~/lib/diffRendering";
import { bareNullHeaderPaths, barePairedPath, toolCallDiff } from "~/lib/toolCallDiff";
import { useTurnItemDetail } from "~/state/queries";
import { DiffStatLabel } from "./chat/DiffStatLabel";
import { PierreEntryIcon } from "./chat/PierreEntryIcon";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  type SessionEdit,
  type FileEdits,
  sessionPathKey,
  reconcileSessionEdits,
  sessionEditCountAtom,
} from "@t3tools/client-runtime/state/orchestration";
import { useEffect, useRef, useState } from "react";
import type { DiffLayout, TimestampFormat } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";

import { orchestrationEnvironment } from "../state/orchestration";
import { useEnvironmentQuery } from "../state/query";
import { formatShortTimestamp } from "../timestampFormat";
import { Button } from "./ui/button";

type SessionEditsProps = {
  threadRef: ScopedThreadRef;
  cwd: string | undefined;
  timestampFormat: TimestampFormat;
  ignoreWhitespace: boolean;
  layout: DiffLayout;
  wordWrap: boolean;
};

export function SessionEdits(props: SessionEditsProps) {
  return (
    <SessionEditsSnapshot
      key={JSON.stringify([props.threadRef.environmentId, props.threadRef.threadId, props.cwd])}
      {...props}
    />
  );
}

function SessionEditsSnapshot(props: SessionEditsProps) {
  const { threadRef, cwd } = props;
  const [folded, setFolded] = useState(new Set<boolean>());
  const [expanded, setExpanded] = useState(new Set<string>());
  const panel = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(new Set<string>());
  const [details, setDetails] = useState(new Map<string, Detail>());
  const [active, setActive] = useState(
    new Map<string, { edit: SessionEdit; background: boolean }>(),
  );
  const loaded = useStableCallback((key: string, detail: Detail) => {
    setActive((current) => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    setDetails((current) => new Map(current).set(key, detail));
  });
  const gt = useGT();
  const atom = sessionEditCountAtom(threadRef, cwd);
  const snapshot = useAtomValue(atom);
  const baseline = useRef(snapshot);
  const setCount = useAtomSet(atom);
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    cwd
      ? orchestrationEnvironment.sessionEdits({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, cwd },
        })
      : null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish only the visible diff's summary to independent sidebar readers.
  useEffect(() => {
    if (!cwd || isPending || (!data && !error)) return;
    const start = baseline.current;
    setCount((current) => reconcileSessionEdits(current, start, cwd, error ? null : data));
  }, [data, error, isPending, setCount, cwd]);
  const visible = data?.files ?? [];
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track file headers inside the scrolling panel, including after a fold changes layout.
  useEffect(() => {
    const root = panel.current;
    if (!root || !data?.files.some((file) => !folded.has(file.outside))) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setInView((current) => {
          let next = current;
          for (const entry of entries) {
            const path = entry.target.getAttribute("data-session-path");
            if (!path) continue;
            const intersects = entry.isIntersecting && entry.intersectionRatio > 0;
            if (next.has(path) === intersects) continue;
            if (next === current) next = new Set(current);
            if (intersects) next.add(path);
            else next.delete(path);
          }
          return next;
        });
      },
      { root, threshold: Number.EPSILON },
    );
    for (const header of root.querySelectorAll("[data-session-path]")) observer.observe(header);
    return () => {
      observer.disconnect();
      setInView((current) => (current.size ? new Set() : current));
    };
  }, [data?.files, folded]);
  // Unmounting a loader leaves its cached query running. Reserve the slot until it settles.
  const pending = new Map(active);
  for (const background of [false, true]) {
    for (const file of visible) {
      if (pending.size === 3) break;
      if (folded.has(file.outside)) continue;
      if (background ? !inView.has(file.path) : !expanded.has(file.path)) continue;
      for (const edit of file.edits) {
        const key = editKey(edit);
        if (!details.has(key) || (!background && details.get(key) === "retry")) {
          if (!pending.has(key)) pending.set(key, { edit, background });
        }
        if (pending.size === 3) break;
      }
    }
  }
  if (pending.size > active.size) setActive(pending);
  return (
    <div ref={panel} className="min-h-0 flex-1 overflow-auto px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2 text-muted-foreground">
        <span role="status">
          {isPending
            ? gt`Loading session edits…`
            : error || data?.unavailable || !data
              ? gt`Session edits unavailable.`
              : data.partial
                ? gt`Some history could not be loaded.`
                : visible.length === 0
                  ? gt`No recorded edits.`
                  : gt`Recorded file edits`}
        </span>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => {
            baseline.current = snapshot;
            setDetails(new Map());
            refresh();
          }}
          disabled={isPending || !cwd}
        >{gt`Refresh`}</Button>
      </div>
      {Array.from(pending, ([key, { edit, background }]) => (
        <DetailLoader
          key={key}
          edit={edit}
          background={background}
          retry={details.get(key) === "retry"}
          threadRef={threadRef}
          loaded={loaded}
        />
      ))}
      {[true, false].map((outside) => {
        const files = visible.filter((file) => file.outside === outside);
        if (!files.length) return null;
        const open = !folded.has(outside);
        return (
          <section key={String(outside)} className="mt-4">
            <h3 className="mb-1 font-medium">
              <button
                type="button"
                className={rowClass}
                aria-expanded={open}
                onClick={() =>
                  setFolded((current) => {
                    const next = new Set(current);
                    if (!next.delete(outside)) next.add(outside);
                    return next;
                  })
                }
              >
                {chevron(open)}
                {outside ? gt`Outside project` : gt`In project`}
              </button>
            </h3>
            {files.map((file) => (
              <SessionFile
                key={JSON.stringify([
                  file.path,
                  ...Array.from(new Set(file.edits.map((edit) => edit.threadId))).sort(),
                ])}
                {...props}
                file={file}
                hidden={!open}
                inView={inView.has(file.path)}
                expanded={expanded.has(file.path)}
                details={details}
                toggle={() =>
                  setExpanded((current) => {
                    const next = new Set(current);
                    if (!next.delete(file.path)) next.add(file.path);
                    return next;
                  })
                }
              />
            ))}
          </section>
        );
      })}
    </div>
  );
}

type Detail = ReturnType<typeof sessionDetail> | "retry" | null;

function sessionDetail(
  item: Parameters<typeof toolCallDiff>[0],
  cwd: string,
  messages: ReturnType<typeof useMessages>,
) {
  const missing =
    item.status === "completed" &&
    !item.diffStr?.trim() &&
    item.oldStr === undefined &&
    item.newStr === undefined;
  let preview: ReturnType<typeof indexDetail> | undefined;
  return {
    missingFor: (target: string) =>
      missing &&
      (item.changes?.length
        ? item.changes.some((change) => sessionPathKey(change.path, cwd) === target)
        : sessionPathKey(item.fileName, cwd) === target),
    preview(needed: boolean) {
      if (needed && !missing && !preview) preview = indexDetail(item, cwd, messages);
      return preview;
    },
  };
}

function indexDetail(
  item: Parameters<typeof toolCallDiff>[0],
  cwd: string,
  messages: ReturnType<typeof useMessages>,
) {
  const { patch, content, truncated } = toolCallDiff(item, cwd, messages);
  const paths = new Set<string>();
  const operations = { add: new Set<string>(), delete: new Set<string>() };
  for (const change of item.changes ?? []) {
    const key = sessionPathKey(change.path, cwd);
    paths.add(key);
    if (change.operation === "add" || change.operation === "added") operations.add.add(key);
    if (change.operation === "delete" || change.operation === "deleted") operations.delete.add(key);
  }
  if (!paths.size) paths.add(sessionPathKey(item.fileName, cwd));
  const indexes = new Map<boolean, Map<string, FileDiffMetadata[]>>();
  const stats = new WeakMap<FileDiffMetadata[], ReturnType<typeof getDiffLineStat>>();
  const raw = new Set<boolean>();
  const nullHeaders = bareNullHeaderPaths(patch, (path, operation) => {
    const candidates = operations[operation];
    return (candidates.size ? candidates : paths).has(sessionPathKey(path, cwd));
  });
  return {
    truncated,
    isRaw: (target: string, ignoreWhitespace: boolean) =>
      paths.size === 1 && paths.has(target) && raw.has(ignoreWhitespace),
    contentFor: (target: string) => (paths.size === 1 && paths.has(target) ? content : []),
    filesFor(target: string, ignoreWhitespace: boolean, needed: boolean) {
      let index = indexes.get(ignoreWhitespace);
      if (!index && !needed) return [];
      if (!index) {
        index = new Map<string, FileDiffMetadata[]>();
        const parsed = getRenderablePatch(patch, "session-edits", { ignoreWhitespace }, messages);
        if (parsed?.kind === "raw") raw.add(ignoreWhitespace);
        if (parsed?.kind === "files") {
          for (const file of parsed.files) {
            const name = resolveFileDiffPath(file);
            const resolved = file.prevName ? undefined : nullHeaders.get(name);
            if (resolved === null) continue;
            const paired = barePairedPath(patch, name, file.prevName);
            const pairedKey = paired && sessionPathKey(paired, cwd);
            const key =
              pairedKey && paths.has(pairedKey) ? pairedKey : sessionPathKey(resolved ?? name, cwd);
            if (!paths.has(key)) continue;
            const entries = index.get(key) ?? [];
            entries.push(file);
            index.set(key, entries);
          }
        }
        indexes.set(ignoreWhitespace, index);
      }
      return index.get(target) ?? [];
    },
    statFor(files: FileDiffMetadata[], needed: boolean) {
      const cached = stats.get(files);
      if (cached || !needed || truncated || !files.some((file) => file.hunks.length)) return cached;
      const stat = getDiffLineStat(files);
      stats.set(files, stat);
      return stat;
    },
  };
}

function editKey(edit: SessionEdit) {
  return JSON.stringify([edit.threadId, edit.itemId, edit.revision]);
}

function DetailLoader({
  edit,
  background,
  retry,
  threadRef,
  loaded,
}: {
  edit: SessionEdit;
  background: boolean;
  retry: boolean;
  threadRef: ScopedThreadRef;
  loaded: (key: string, detail: Detail) => void;
}) {
  const messages = useMessages();
  const refreshStarted = useRef(false);
  const [retried, setRetried] = useState(false);
  const { data, error, isPending, refresh } = useTurnItemDetail({
    environmentId: threadRef.environmentId,
    threadId: edit.threadId,
    itemId: edit.itemId,
    revision: edit.revision,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release a query slot once the remote item settles and retain its result across folds.
  useEffect(() => {
    if (isPending || (!data && !error)) return;
    if (retry && (error || data?.item?.type !== "file_change") && !retried) {
      // StrictMode replays this render's cached error. Only a later render can settle the retry.
      if (!refreshStarted.current) {
        refreshStarted.current = true;
        refresh();
        setRetried(true);
      }
      return;
    }
    loaded(
      editKey(edit),
      !error && data?.item?.type === "file_change"
        ? sessionDetail(data.item, edit.sessionCwd, messages)
        : background
          ? "retry"
          : null,
    );
  }, [data, error, isPending, edit, loaded, messages, background, retry, retried, refresh]);
  return null;
}

const rowClass =
  "flex w-full items-center gap-2 rounded px-2 py-2 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring";
const chevron = (open: boolean) => (
  <ChevronRightIcon
    aria-hidden
    className={open ? "size-3.5 shrink-0 rotate-90" : "size-3.5 shrink-0 rtl:rotate-180"}
  />
);

function SessionFile({
  threadRef,
  file,
  cwd,
  expanded,
  hidden,
  inView,
  toggle,
  timestampFormat,
  details,
  ignoreWhitespace,
  layout,
  wordWrap,
}: SessionEditsProps & {
  file: FileEdits;
  expanded: boolean;
  hidden: boolean;
  inView: boolean;
  toggle: () => void;
  details: ReadonlyMap<string, Detail>;
}) {
  const gt = useGT();
  const theme = useRenderedAppearance();
  const diffTheme = useDiffThemeName(theme);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  if (hidden) return null;
  const target = sessionPathKey(file.path, cwd ?? "");
  const rows = file.edits.map((edit) => {
    const key = editKey(edit);
    const detail = details.get(key);
    const pending = detail === undefined || detail === "retry";
    const needed = expanded || (inView && (ignoreWhitespace || !edit.stat));
    const preview = pending ? undefined : detail?.preview(needed);
    const files =
      preview && (expanded || !preview.truncated)
        ? preview.filesFor(target, ignoreWhitespace, needed)
        : [];
    const stat = preview?.statFor(files, needed) ?? edit.stat;
    return {
      key,
      edit,
      files,
      raw: preview?.isRaw(target, ignoreWhitespace),
      content: preview?.contentFor(target) ?? [],
      stat,
      pending,
      failed: detail === null,
      missing: !pending && detail?.missingFor(target),
      truncated: preview?.truncated,
    };
  });
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = groups.get(row.edit.threadId);
    if (group) group.push(row);
    else groups.set(row.edit.threadId, [row]);
  }
  const stats = (entries: typeof rows, allowPartial: boolean) => {
    let additions = 0;
    let deletions = 0;
    let known = false;
    for (const row of entries) {
      if (!row.stat && row.missing && allowPartial) continue;
      if (!row.stat)
        return expanded && entries.some((entry) => !entry.stat && entry.pending) ? (
          <span className="text-muted-foreground">…</span>
        ) : null;
      known = true;
      additions += row.stat.additions;
      deletions += row.stat.deletions;
    }
    return known ? (
      <DiffStatLabel className="shrink-0" additions={additions} deletions={deletions} />
    ) : null;
  };
  const summary = (entries: typeof rows) => {
    const missing = entries.some((entry) => entry.missing);
    const mixed = entries.some((entry) => !entry.pending && !entry.failed && !entry.missing);
    const label = !missing
      ? null
      : mixed
        ? gt`Some edits have no diff`
        : entries.every((entry) => entry.missing)
          ? gt`No diff recorded`
          : null;
    const totals = stats(entries, missing && mixed);
    if (!label && !totals) return null;
    return (
      <span className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
        {label && <span className="text-end wrap-anywhere text-muted-foreground">{label}</span>}
        {totals}
      </span>
    );
  };
  return (
    <div className="border-t border-border/60">
      <button
        type="button"
        aria-expanded={expanded}
        data-session-path={file.path}
        className={rowClass}
        onClick={() => {
          setCollapsed(new Set());
          toggle();
        }}
      >
        {chevron(expanded)}
        <PierreEntryIcon pathValue={file.path} kind="file" theme={theme} className="shrink-0" />
        <span className="min-w-0 font-mono break-all" dir="ltr">
          {file.path}
        </span>
        {summary(rows)}
      </button>
      {expanded &&
        Array.from(groups, ([id, entries]) => {
          const open = !collapsed.has(id);
          const last = entries[entries.length - 1]!.edit;
          return (
            <div key={id}>
              <button
                type="button"
                aria-expanded={open}
                className={rowClass + " ps-6 text-muted-foreground"}
                onClick={() =>
                  setCollapsed((current) => {
                    const next = new Set(current);
                    if (!next.delete(id)) next.add(id);
                    return next;
                  })
                }
              >
                {chevron(open)}
                <span className="min-w-0 truncate">
                  {id === threadRef.threadId ? gt`This thread` : last.agent}
                </span>
                <time dateTime={last.revision}>
                  {formatShortTimestamp(last.revision, timestampFormat)}
                </time>
                {summary(entries)}
              </button>
              {open &&
                entries.map(({ key, files, content, truncated, pending, raw, failed, missing }) => (
                  <div key={key} className="overflow-auto">
                    {truncated && (
                      <p role="status">{gt`This preview exceeds the size limit. Changes shown are incomplete.`}</p>
                    )}
                    {files.length ? (
                      buildFileDiffEntries(files).map(({ fileDiff, fileKey }) => (
                        <FileDiff
                          key={fileKey}
                          fileDiff={fileDiff}
                          options={{
                            disableFileHeader: true,
                            diffStyle: layout === "split" ? "split" : "unified",
                            lineDiffType: "none",
                            overflow: wordWrap ? "wrap" : "scroll",
                            preferredHighlighter: PREFERRED_HIGHLIGHTER,
                            theme: diffTheme,
                            themeType: theme,
                          }}
                        />
                      ))
                    ) : content?.length ? (
                      content.map((entry) => (
                        <div key={entry.label} className="px-3 py-2">
                          <p className="text-muted-foreground">{entry.label}</p>
                          <pre
                            dir="ltr"
                            className={
                              wordWrap ? "whitespace-pre-wrap wrap-break-word" : "overflow-auto"
                            }
                          >
                            {entry.text}
                          </pre>
                        </div>
                      ))
                    ) : (
                      <p role="status" className="px-3 py-2 text-muted-foreground">
                        {pending
                          ? gt`Loading diff…`
                          : missing
                            ? gt`This file change was recorded without a diff.`
                            : raw || failed
                              ? gt`Couldn't load this diff.`
                              : gt`No patch available for this selection.`}
                      </p>
                    )}
                  </div>
                ))}
            </div>
          );
        })}
    </div>
  );
}
