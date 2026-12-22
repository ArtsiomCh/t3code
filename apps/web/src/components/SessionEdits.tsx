import type { ScopedThreadRef } from "@t3tools/contracts";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  reconcileSessionEdits,
  sessionEditCountAtom,
} from "@t3tools/client-runtime/state/orchestration";
import { useEffect, useRef } from "react";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { useDiffPanelStore } from "../diffPanelStore";
import { orchestrationEnvironment } from "../state/orchestration";
import { useEnvironmentQuery } from "../state/query";
import { formatShortTimestamp } from "../timestampFormat";
import { Button } from "./ui/button";

type SessionEditsProps = {
  threadRef: ScopedThreadRef;
  cwd: string | undefined;
  timestampFormat: TimestampFormat;
};

export function SessionEdits(props: SessionEditsProps) {
  return (
    <SessionEditsSnapshot
      key={JSON.stringify([props.threadRef.environmentId, props.threadRef.threadId, props.cwd])}
      {...props}
    />
  );
}

function SessionEditsSnapshot({ threadRef, cwd, timestampFormat }: SessionEditsProps) {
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
  return (
    <div className="min-h-0 flex-1 overflow-auto px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2 text-muted-foreground">
        <span role="status">
          {isPending
            ? gt`Loading session edits…`
            : error || data?.unavailable || !data
              ? gt`Session edits unavailable.`
              : data.partial
                ? gt`Some history could not be loaded.`
                : data.files.length === 0
                  ? gt`No recorded edits.`
                  : gt`Recorded file edits`}
        </span>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => {
            baseline.current = snapshot;
            refresh();
          }}
          disabled={isPending || !cwd}
        >{gt`Refresh`}</Button>
      </div>
      {[false, true].map((outside) => {
        const files = data?.files.filter((file) => file.outside === outside);
        if (!files?.length) return null;
        return (
          <section key={String(outside)} className="mt-4">
            <h3 className="mb-1 font-medium">{outside ? gt`Outside project` : gt`In project`}</h3>
            {files.map((file) => (
              <div key={file.path} className="border-t border-border/60 py-2">
                <div className="font-mono break-all" dir="ltr">
                  {file.path}
                </div>
                {file.edits.map(({ threadId, itemId, revision, agent, sessionCwd }, index) => (
                  <button
                    key={JSON.stringify([threadId, itemId])}
                    type="button"
                    className="flex w-full items-center gap-2 rounded px-1 py-1 text-left text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() =>
                      useDiffPanelStore
                        .getState()
                        .selectToolCall(threadRef, { threadId, itemId, revision, sessionCwd })
                    }
                  >
                    <span className="tabular-nums">{index + 1}</span>
                    <span className="min-w-0 flex-1 truncate">
                      {threadId === threadRef.threadId ? gt`This thread` : agent}
                    </span>
                    <time dateTime={revision}>
                      {formatShortTimestamp(revision, timestampFormat)}
                    </time>
                  </button>
                ))}
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}
