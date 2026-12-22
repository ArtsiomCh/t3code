import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  observeSessionEdits,
  reconcileSessionEdits,
  sessionEditCountAtom,
} from "@t3tools/client-runtime/state/orchestration";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import {
  useDescendantSubagentShells,
  useQuietThreadProjection,
  useThreadHistory,
} from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";
import { useEnvironmentQuery } from "../state/query";

export function SessionEditTracker({
  threadRef,
  cwd,
}: {
  threadRef: ScopedThreadRef;
  cwd: string;
}) {
  const [openedAt] = useState(Date.now);
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const history = useThreadHistory(threadRef);
  const children = useDescendantSubagentShells(threadRef);
  const atom = sessionEditCountAtom(threadRef, cwd);
  const snapshot = useAtomValue(atom);
  const update = useAtomSet(atom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the shared path index current even when the details panel is closed.
  useEffect(() => {
    if (projection)
      update((previous) =>
        observeSessionEdits(previous, projection, history, cwd, children, openedAt),
      );
  }, [projection, history, cwd, children, openedAt, update]);

  const child = snapshot.pending[0];
  const { data, error, isPending } = useEnvironmentQuery(
    child
      ? orchestrationEnvironment.sessionEdits({
          environmentId: threadRef.environmentId,
          input: { ...child, cwd, boundedChild: true },
        })
      : null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Drain one finished child's bounded snapshot at a time.
  useEffect(() => {
    if (child && !isPending && (data || error)) {
      update((current) => reconcileSessionEdits(current, snapshot, cwd, data, child));
    }
  }, [child, data, error, isPending, snapshot, cwd, update]);
  return null;
}
