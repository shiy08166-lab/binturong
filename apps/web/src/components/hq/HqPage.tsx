import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  hqAgentEnvironmentId,
  hqMessagesForRoom,
  hqRoomModeratorKey,
  type HqJoinPolicy,
  type HqMessageSetting,
  type HqRegistryIntent,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { resubscribeEnvironmentThread } from "@t3tools/client-runtime/state/threads";
import { wasBootstrapThreadDeleted } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react";
import { ArrowLeft, Info, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import {
  buildUserMessage,
  groupRoomMembers,
  mergeRoomStream,
  nextReadMark,
  offlineDeliveryHint,
  onlineAgentKeys,
  retractableRecords,
  typingAgentKeys,
  unreadAttention,
} from "../../hq/chat";
import { isElectron } from "../../env";
import {
  buildQuestionAnswerRow,
  hqQuestionAnswerTarget,
  hqQuestionAnswerText,
} from "../../hq/question";
import {
  hqDirectAgent,
  hqRegistryCreateGroup,
  hqRegistryOpenDirectRoom,
  hqRegistryRemoveRoom,
  hqTasksForRoom,
  resolveHqRegistry,
  type HqAgent,
  type HqRegistryView,
  type HqRoom,
  type HqTask,
} from "../../hq/registry";
import { useHqRegistryWrite } from "../../hooks/useHqRegistryWrite";
import { useHqRoomLaunchTarget } from "../../hooks/useHqRoomLaunchTarget";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useNowSecond } from "../../hooks/useNowSecond";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useEnvironments } from "../../state/environments";
import { useSeatThreadStates } from "../../state/threads";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { HqDetailsPane, type HqDetailsTab } from "./HqDetailsPane";
import { HqManageSection } from "./HqManageSection";
import type { HqComposerSubmitOptions } from "./HqComposer";
import { HqRoomListPane } from "./HqRoomListPane";
import type { HqTaskCardAction, HqTaskCardActionHandler, HqTaskCardTask } from "./HqMessageRow";
import { useHqRoomSession } from "./HqRoomSession";
import { HqStreamPane } from "./HqStreamPane";

const OFFLINE_COMPOSER_PLACEHOLDER = msg(
  "Connection interrupted. Sending is paused until the room is live again.",
);
const WRITE_FAILED_LABEL = msg("A contact or room change failed to save");
const HQ_UNBOUND_PLACEHOLDER = msg(
  "This contact is not connected yet, so messages cannot be sent here.",
);
const HQ_LAUNCH_UNCONFIGURED = msg(
  "This room has no session and cannot start one: add a project and configure a model first.",
);
const PINNED_ROOMS_STORAGE_KEY = "binturong.hq.pinnedRooms";

/** Event-handler timestamp source; kept out of the component so the React Compiler
 * never treats a render-time Date.now() as impure. */
const taskActionTimestamp = () => Date.now();

function readPinnedRooms(): ReadonlySet<string> {
  if (typeof localStorage === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(PINNED_ROOMS_STORAGE_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

function writePinnedRooms(pinned: ReadonlySet<string>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(PINNED_ROOMS_STORAGE_KEY, JSON.stringify([...pinned]));
  } catch {
    // Storage can be unavailable (private mode, quota); pinning then lasts for the session only.
  }
}

function usePinnedRooms(): [ReadonlySet<string>, (roomId: string) => void] {
  const [pinned, setPinned] = useState<ReadonlySet<string>>(readPinnedRooms);
  const toggle = (roomId: string) =>
    setPinned((current) => {
      const next = new Set(current);
      if (next.has(roomId)) next.delete(roomId);
      else next.add(roomId);
      writePinnedRooms(next);
      return next;
    });
  return [pinned, toggle];
}

function authorShortName(row: HqMessageSetting, agents: readonly HqAgent[]): string {
  if (row.authorKey === "user") return m(msg("You"));
  if (row.authorKey === "host" || row.authorKey === "system") return m(msg("Binturong"));
  return agents.find((agent) => agent.key === row.authorKey)?.shortName ?? row.authorKey;
}

/**
 * One room's live session: the seat thread, the merged stream and the composer. It is
 * keyed by room + resync epoch so a resync remounts it and takes a fresh snapshot.
 */
function HqRoomSessionPane({
  room,
  agent,
  environmentId,
  registry,
  onlineKeys,
  seatStates,
  draft,
  onDraftChange,
  onResync,
  onIntent,
  onMarkRead,
  onRestartRoomSession,
  onOpenTask,
  onTaskAction,
  detailsToggle,
  backToggle,
  streamVisible,
  now,
  onOpenPanorama,
}: {
  room: HqRoom;
  agent: HqAgent | undefined;
  environmentId: EnvironmentId | null;
  registry: HqRegistryView;
  onlineKeys: ReadonlySet<string>;
  seatStates: Parameters<typeof typingAgentKeys>[1];
  draft: string;
  onDraftChange: (next: string) => void;
  onResync: () => void;
  /** Step 5: every registry write is one queued intent (see useHqRegistryWrite). */
  onIntent: (intent: HqRegistryIntent) => void;
  onMarkRead: (roomId: string, messageId: string) => void;
  onRestartRoomSession: (roomId: string) => void;
  onOpenTask: (task: HqTask | undefined) => void;
  /** Card-level task actions (cancel/approve/reassign/add) filed as registry intents. */
  onTaskAction: HqTaskCardActionHandler;
  detailsToggle: ReactNode;
  backToggle: ReactNode;
  streamVisible: boolean;
  now: number;
  onOpenPanorama: () => void;
}) {
  // Keyed by thread id rather than kept as a flag: "Start a new session" mints a new id, and
  // the loss has to end with it without an effect that resets it.
  const [lostThreadId, setLostThreadId] = useState<string | null>(null);
  const sessionLost = lostThreadId === room.threadId;
  const { connection, timeline, health, recoverySnapshot } = useHqRoomSession(
    environmentId,
    room,
    registry.agents,
    sessionLost,
    now,
  );
  const dispatch = useOrchestrationCommand(orchestrationEnvironment.v2.dispatchCommand);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const launchTarget = useHqRoomLaunchTarget(room, environmentId, now);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [followLatest, setFollowLatest] = useState(true);
  const [replyTo, setReplyTo] = useState<HqMessageSetting | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const rows = hqMessagesForRoom(registry.messages, room.id);
  const stream = mergeRoomStream(rows, timeline);
  const retractableIds = new Set(retractableRecords(rows, rows).map((row) => row.id));
  const typingInRoom = new Set(
    [...typingAgentKeys(registry.agents, seatStates)].filter(
      (key) => key === agent?.key || (room.kind === "group" && room.memberKeys.includes(key)),
    ),
  );
  const members = groupRoomMembers(room, registry.agents);
  const moderatorKey = hqRoomModeratorKey(registry, room);
  const moderatorName =
    moderatorKey === "host"
      ? m(msg("Binturong"))
      : (registry.agents.find((a) => a.key === moderatorKey)?.name ?? moderatorKey);
  // Only group rooms expose the explicit dispatch button; a direct room's every message
  // auto-triggers its seat, so plain send is already the trigger there (AC-24/25).
  const dispatchLabel = room.kind === "group" ? m(msg("Dispatch")) : undefined;
  // The newest unread moderator escalation stays pinned above the stream until it is read.
  const attentionBanner = unreadAttention(rows, registry.readMarks, room.id).at(-1);
  const lastItem = stream.at(-1);
  // The server's "not found" is the only proof that the room's thread is missing; a projection
  // that has merely not arrived does not count. Only a group room creates its own thread: a
  // direct room's thread is its contact's seat, which the contact provides.
  const needsLaunch = room.kind === "group" && connection.status === "deleted" && !sessionLost;
  // Only a lost connection closes the composer. A failed seat run is not one: its failure
  // stays on screen as health, and the room recovers through the next message, which needs
  // the composer open.
  const sendBlocked =
    recoverySnapshot.phase === "offline" ||
    recoverySnapshot.phase === "unavailable" ||
    recoverySnapshot.phase === "unbound";
  const blockedPlaceholder = m(
    recoverySnapshot.phase === "unbound" ? HQ_UNBOUND_PLACEHOLDER : OFFLINE_COMPOSER_PLACEHOLDER,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize the DOM viewport with the newest message.
  useEffect(() => {
    if (!followLatest || !lastItem) return;
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [lastItem, followLatest]);

  // Mark the room read once the new rows have been rendered (never for a hidden stream).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The read mark trails the rendered rows by design.
  useEffect(() => {
    if (!streamVisible) return;
    const mark = nextReadMark(rows, registry.readMarks, room.id);
    if (mark === null) return;
    onMarkRead(room.id, mark);
  }, [streamVisible, rows, registry.readMarks, room.id, onMarkRead]);

  const dispatchText = (text: string, rowId: string | undefined) => {
    if (!environmentId) return Promise.resolve();
    return Promise.resolve()
      .then(() => {
        if (needsLaunch) {
          const target = launchTarget;
          if (target === undefined) throw new Error(m(HQ_LAUNCH_UNCONFIGURED));
          const createdAt = new Date().toISOString();
          return startTurn({
            environmentId,
            input: {
              threadId: ThreadId.make(room.threadId),
              message: {
                messageId: MessageId.make(randomUUID()),
                role: "user",
                text,
                attachments: [],
              },
              titleSeed: room.name,
              modelSelection: target.modelSelection,
              runtimeMode: target.runtimeMode,
              interactionMode: DEFAULT_INTERACTION_MODE,
              // The room's own id becomes the thread id, so the registry needs no second source.
              bootstrap: {
                createThread: {
                  projectId: target.projectId,
                  title: room.name,
                  modelSelection: target.modelSelection,
                  runtimeMode: target.runtimeMode,
                  interactionMode: DEFAULT_INTERACTION_MODE,
                  branch: null,
                  worktreePath: null,
                  createdAt,
                },
              },
            },
          });
        }
        return dispatch({
          environmentId,
          input: {
            type: "message.dispatch",
            threadId: ThreadId.make(room.threadId),
            commandId: CommandId.make(randomUUID()),
            messageId: MessageId.make(randomUUID()),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          },
        });
      })
      .then((result) => {
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        // The launch created the thread while the room's subscription waited on "not created
        // yet"; ask it to resubscribe now instead of on its next backoff.
        if (needsLaunch) {
          resubscribeEnvironmentThread(environmentId, ThreadId.make(room.threadId));
        }
        if (rowId !== undefined)
          onIntent({ type: "setMessageDelivery", messageId: rowId, delivery: "sent" });
      })
      .catch((error: unknown) => {
        // A deleted bootstrap thread means this id will never exist again; the room then offers
        // a new session. Any other failure leaves the room as it is, so a retry is possible.
        if (wasBootstrapThreadDeleted(error)) setLostThreadId(room.threadId);
        if (rowId !== undefined)
          onIntent({ type: "setMessageDelivery", messageId: rowId, delivery: "failed" });
        setSendError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setSending(false));
  };

  // React Compiler skips a component that uses try/finally, so the outcome is settled on the
  // promise chain. Promise.resolve() turns a synchronous throw into a rejection like try did.
  const sendMessage = (
    text: string,
    mentions: readonly string[],
    options?: HqComposerSubmitOptions,
  ) => {
    if (!environmentId || sending || sendBlocked) return;
    if (needsLaunch && launchTarget === undefined) {
      setSendError(m(HQ_LAUNCH_UNCONFIGURED));
      return;
    }
    setSending(true);
    setSendError(null);
    // A group dispatch names the moderator and files the row as kind "task" so the
    // reactor sees a trigger without an @; casual chat stays kind "text" and wakes
    // nobody. Replying to a row queues steering along with the message (AC-09).
    const triggerMentions =
      options?.dispatch === true && !mentions.includes(moderatorKey)
        ? [...mentions, moderatorKey]
        : mentions;
    const row = buildUserMessage({
      roomId: room.id,
      body: text,
      mentions: triggerMentions,
      now: Date.now(),
      id: randomUUID(),
      ...(replyTo === null ? {} : { replyToId: replyTo.id }),
      ...(options?.dispatch === true ? { dispatch: true } : {}),
    });
    onIntent({ type: "postUserMessage", message: row });
    onDraftChange("");
    setFollowLatest(true);
    setReplyTo(null);
    return dispatchText(text, row.id);
  };

  const resend = (row: HqMessageSetting) => {
    if (!environmentId || sending) return;
    setSending(true);
    setSendError(null);
    onIntent({ type: "setMessageDelivery", messageId: row.id, delivery: "pending" });
    return dispatchText(row.body, row.id);
  };

  // Answers already filed for the cards in this room, keyed by the question row id.
  const questionAnswers = new Map<string, HqMessageSetting>();
  for (const row of rows) {
    const answered = row.questionAnswer;
    if (answered !== undefined && !questionAnswers.has(answered.questionId)) {
      questionAnswers.set(answered.questionId, row);
    }
  }

  // A card's pick becomes a user row in the room log (the card then shows it as answered) and
  // an answer text dispatched to the thread that asked: the room's own thread for the host,
  // the asking seat's thread otherwise, queued after it instead of dropped when it is mid-run.
  const answerQuestion = (questionRow: HqMessageSetting, optionIds: readonly string[]) => {
    if (!environmentId || sending) return;
    const question = questionRow.question;
    if (question === undefined || optionIds.length === 0) return;
    const target = hqQuestionAnswerTarget({
      questionRow,
      room,
      agents: registry.agents,
      environmentId,
      roomNeedsLaunch: needsLaunch,
    });
    if (target === undefined) {
      setSendError(m(HQ_LAUNCH_UNCONFIGURED));
      return;
    }
    const answerRow = buildQuestionAnswerRow({
      roomId: room.id,
      question: questionRow,
      optionIds,
      now: Date.now(),
    });
    const text = hqQuestionAnswerText(questionRow, optionIds);
    if (target.threadId === room.threadId && target.environmentId === environmentId) {
      onIntent({ type: "postUserMessage", message: answerRow });
      setSendError(null);
      return dispatchText(text, answerRow.id);
    }
    setSending(true);
    setSendError(null);
    onIntent({ type: "postUserMessage", message: answerRow });
    return Promise.resolve()
      .then(() =>
        dispatch({
          environmentId: target.environmentId,
          input: {
            type: "message.dispatch",
            threadId: target.threadId,
            commandId: CommandId.make(randomUUID()),
            messageId: MessageId.make(randomUUID()),
            text,
            attachments: [],
            dispatchMode: target.dispatchMode,
            createdBy: "user",
            creationSource: "web",
          },
        }),
      )
      .then((result) => {
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        onIntent({ type: "setMessageDelivery", messageId: answerRow.id, delivery: "sent" });
      })
      .catch((error: unknown) => {
        onIntent({ type: "setMessageDelivery", messageId: answerRow.id, delivery: "failed" });
        setSendError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setSending(false));
  };

  const tasks = hqTasksForRoom(registry.tasks, room.id);
  const offlineHint = offlineDeliveryHint(room, onlineKeys);
  // Reassign picks among the room's contacts; "add" offers contacts not in the room yet,
  // which files a setRoomMembership intent before the new contact can take work (AC-06).
  const addCandidates =
    room.kind === "group"
      ? registry.agents.filter(
          (candidate) =>
            !room.memberKeys.includes(candidate.key) && !room.observerKeys?.includes(candidate.key),
        )
      : [];

  const replyPreviewFor = (row: HqMessageSetting): string | undefined => {
    if (row.replyToId === undefined) return undefined;
    const parent = rows.find((candidate) => candidate.id === row.replyToId);
    return parent === undefined
      ? undefined
      : `${authorShortName(parent, registry.agents)}: ${parent.body.slice(0, 80)}`;
  };

  return (
    <HqStreamPane
      room={room}
      agent={agent}
      memberCount={members.contacts.length}
      moderatorName={moderatorName}
      health={health}
      recovery={recoverySnapshot}
      onResync={onResync}
      onRestartSession={() => onRestartRoomSession(room.id)}
      offlineHint={offlineHint}
      typingKeys={typingInRoom}
      items={stream}
      agents={registry.agents}
      attentionBanner={attentionBanner}
      retractableIds={retractableIds}
      tasks={tasks}
      onTaskAction={onTaskAction}
      reassignCandidates={room.kind === "group" ? members.contacts : undefined}
      addCandidates={addCandidates}
      replyPreviewFor={replyPreviewFor}
      onReply={(row) => setReplyTo(row)}
      replyTo={replyTo ?? undefined}
      onCancelReply={() => setReplyTo(null)}
      onMarkAttentionRead={(row) => onMarkRead(room.id, row.id)}
      onRetract={(row) => onIntent({ type: "retractAction", recordId: row.id, at: Date.now() })}
      onResend={resend}
      questionAnswers={questionAnswers}
      onAnswerQuestion={answerQuestion}
      onOpenTask={onOpenTask}
      draft={draft}
      onDraftChange={onDraftChange}
      onSend={sendMessage}
      dispatchLabel={dispatchLabel}
      sending={sending}
      sendError={sendError ?? undefined}
      sendBlocked={sendBlocked}
      blockedPlaceholder={blockedPlaceholder}
      detailsToggle={detailsToggle}
      backToggle={backToggle}
      streamRef={scrollRef}
      onStreamScroll={() => {
        const element = scrollRef.current;
        if (element)
          setFollowLatest(element.scrollHeight - element.scrollTop - element.clientHeight < 90);
      }}
      onOpenPanorama={onOpenPanorama}
      locale={typeof navigator === "undefined" ? "en-US" : navigator.language}
      now={now}
    />
  );
}

export function HqPage({ roomId }: { roomId: string }) {
  const environmentId = usePrimaryEnvironmentId();
  const navigate = useNavigate();
  const now = useNowSecond();
  const isDesktop = useMediaQuery("xl");
  const isTablet = useMediaQuery("md");
  // Step 5: writes queue as intents (optimistic view + ordered send + streamChanges
  // reconcile); the legacy whole-registry commit is only the explicit rollback mode.
  const {
    editable,
    error: writeError,
    submitIntent,
    submitMarkRead,
    submitRestartRoomSession,
  } = useHqRegistryWrite(environmentId, { materializeBuiltIn: true });
  const registry = resolveHqRegistry(editable);
  const room = registry.rooms.find((item) => item.id === roomId) ?? registry.rooms[0]!;
  const agent = hqDirectAgent(registry.agents, room);
  // A direct room's seat thread lives on the agent's bound machine; a group room's session is
  // hosted on the primary environment. Resolve the session/dispatch environment per room so a
  // linked-machine contact is reachable, not silently addressed on the primary host.
  const sessionEnvironmentId =
    environmentId === null
      ? null
      : room.kind === "direct" && agent !== undefined
        ? EnvironmentId.make(hqAgentEnvironmentId(agent, environmentId))
        : environmentId;
  const [draft, setDraft] = useState("");
  const [resyncEpoch, setResyncEpoch] = useState(0);
  const [detailsTab, setDetailsTab] = useState<HqDetailsTab>("members");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [mobileStream, setMobileStream] = useState(false);
  const [pinnedRoomIds, togglePin] = usePinnedRooms();

  const resync = () => setResyncEpoch((current) => current + 1);
  const seatStates = useSeatThreadStates(
    registry.agents.map((item) => ({
      environmentId:
        environmentId === null
          ? null
          : EnvironmentId.make(hqAgentEnvironmentId(item, environmentId)),
      threadId: item.seatThreadId,
    })),
  );
  const onlineKeys = onlineAgentKeys(registry.agents, seatStates, now);
  const { environments } = useEnvironments();
  const machineLabels = new Map(environments.map((item) => [item.environmentId, item.label]));

  const selectRoom = (next: HqRoom) => {
    setMobileStream(true);
    void navigate({ to: "/hq/$roomId", params: { roomId: next.id } });
  };
  const openDirectRoom = (agentKey: string) => {
    const contact = registry.agents.find((item) => item.key === agentKey);
    if (contact === undefined) return;
    // Mint the direct room row locally, then queue it as one createRoom intent.
    const next = hqRegistryOpenDirectRoom(editable, contact);
    const created = next.rooms.find((item) => item.id === contact.key) ?? next.rooms.at(-1)!;
    submitIntent({ type: "createRoom", room: created });
    setMobileStream(true);
    void navigate({ to: "/hq/$roomId", params: { roomId: contact.key } });
  };
  const createGroup = (memberKeys: readonly string[]) => {
    const next = hqRegistryCreateGroup(editable, memberKeys, "");
    const created = next.rooms.at(-1)!;
    submitIntent({ type: "createRoom", room: created });
    setMobileStream(true);
    void navigate({ to: "/hq/$roomId", params: { roomId: created.id } });
  };
  const openTask = (task: HqTask | undefined) => {
    if (task === undefined) return;
    if (environmentId && task.providerRef) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: ThreadId.make(task.providerRef) },
      });
      return;
    }
    setDraft(`${m(msg("[Task] {title}"), { title: task.title })}\n#${task.id}\n`);
    setMobileStream(true);
  };
  const leaveRoom = () => {
    submitIntent({ type: "removeRoom", roomId: room.id });
    const next = hqRegistryRemoveRoom(editable, room.id);
    const fallback = next.rooms[0];
    if (fallback) void navigate({ to: "/hq/$roomId", params: { roomId: fallback.id } });
  };
  const setModerator = (agentKey: string | undefined) => {
    submitIntent({ type: "setModerator", agentKey: agentKey ?? null });
  };

  // Card-level task actions (AC-06/AC-23). Cancel and resume are plain taskAction intents;
  // a reassign swaps the assignee in place unless the branch is running — a running branch
  // is cancelled and retried as a new task so the old thread is never silently orphaned.
  const handleTaskAction: (
    task: HqTaskCardTask,
    action: HqTaskCardAction | "retry",
    agentKey?: string,
  ) => void = (task, action, agentKey) => {
    if (action === "retry") {
      const source = registry.tasks.find((candidate) => candidate.id === task.id);
      if (source !== undefined) retryTask(source);
      return;
    }
    const at = taskActionTimestamp();
    if (action === "cancel") {
      submitIntent({ type: "taskAction", taskId: task.id, status: "cancelled", at });
      return;
    }
    if (action === "approve") {
      submitIntent({
        type: "taskAction",
        taskId: task.id,
        status: "running",
        ...(task.providerRef === undefined ? {} : { providerRef: task.providerRef }),
        at,
      });
      return;
    }
    if (action === "add") {
      if (room.kind !== "group" || agentKey === undefined || room.memberKeys.includes(agentKey)) {
        return;
      }
      submitIntent({
        type: "setRoomMembership",
        roomId: room.id,
        memberKeys: [...room.memberKeys, agentKey],
      });
      return;
    }
    if (agentKey === undefined || agentKey === task.agentKey) return;
    const source = registry.tasks.find((candidate) => candidate.id === task.id);
    if (source === undefined) return;
    if (task.status !== "running") {
      submitIntent({ type: "upsertTask", task: { ...source, agentKey } });
      return;
    }
    submitIntent({ type: "taskAction", taskId: task.id, status: "cancelled", at });
    const {
      providerRef: _providerRef,
      resultRef: _resultRef,
      worktreePath: _worktreePath,
      branch: _branch,
      ...rest
    } = source;
    submitIntent({
      type: "upsertTask",
      task: {
        ...rest,
        id: randomUUID(),
        agentKey,
        status: "proposed",
        statusAt: at,
        attempt: (source.attempt ?? 1) + 1,
        retryOf: task.id,
        dispatchOrigin: "user",
      },
    });
  };

  // Details-pane actions (AC-06/AC-19). Retry re-commissions a failed task with the same
  // agent; escalate is visibility only — failed is terminal, so the row asks the user.
  const retryTask = (task: HqTask) => {
    const source = registry.tasks.find((candidate) => candidate.id === task.id);
    if (source === undefined) return;
    const {
      providerRef: _providerRef,
      resultRef: _resultRef,
      worktreePath: _worktreePath,
      branch: _branch,
      ...rest
    } = source;
    const now = Date.now();
    const nextTask: HqTask = {
      ...rest,
      id: randomUUID(),
      status: "proposed",
      statusAt: now,
      attempt: (source.attempt ?? 1) + 1,
      retryOf: task.id,
      dispatchOrigin: "user",
    };
    submitIntent({
      type: "upsertTask",
      task: nextTask,
    });
    // The new proposed task alone does not wake a group moderator: file a dispatch row
    // referencing it so the moderator round re-runs after a failed round (t34).
    submitIntent({
      type: "postUserMessage",
      message: buildUserMessage({
        roomId: task.roomId,
        body: `${m(msg("[Task] {title}"), { title: nextTask.title })}\n#${nextTask.id}\n${m(msg("Retry"))}`,
        mentions: [],
        dispatch: true,
        now,
      }),
    });
  };
  const escalateTask = (task: HqTask) => {
    submitIntent({
      type: "postUserMessage",
      message: {
        id: randomUUID(),
        roomId: room.id,
        authorKey: "user",
        kind: "system",
        body: m(msg("[Escalated] {title} needs your decision"), { title: task.title }),
        mentions: [],
        createdAt: Date.now(),
        delivery: "sent",
        attention: true,
        action: "escalate",
        ...(task.agentKey === undefined ? {} : { targetKey: task.agentKey }),
      },
    });
  };

  const detailsToggle = (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className={cn("size-7", isDesktop && "hidden")}
      aria-label={m(msg("Room details"))}
      aria-pressed={detailsOpen}
      onClick={() => setDetailsOpen((current) => !current)}
      data-hq-details-toggle
    >
      <Info className="size-4" />
    </Button>
  );
  const backToggle = (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className={cn("size-7", isTablet && "hidden")}
      aria-label={m(msg("Back to rooms"))}
      onClick={() => setMobileStream(false)}
      data-hq-back
    >
      <ArrowLeft className="size-4" />
    </Button>
  );

  const detailsPane = (
    <HqDetailsPane
      key={room.id}
      registry={registry}
      room={room}
      onlineKeys={onlineKeys}
      tab={detailsTab}
      onTabChange={setDetailsTab}
      onPickTask={(task) => {
        setDraft(`${m(msg("[Task] {title}"), { title: task.title })}\n#${task.id}\n`);
        setMobileStream(true);
      }}
      onOpenBranch={openTask}
      onRetryTask={(task) => handleTaskAction(task, "retry")}
      onReassignTask={(task, agentKey) => handleTaskAction(task, "reassign", agentKey)}
      onEscalateTask={escalateTask}
      onCancelTask={(task) => handleTaskAction(task, "cancel", undefined)}
      onRetract={(record) =>
        submitIntent({ type: "retractAction", recordId: record.id, at: Date.now() })
      }
      onRenameRoom={(name) => submitIntent({ type: "renameRoom", roomId: room.id, name })}
      onSetRoomOwner={(agentKey) => {
        if (room.kind !== "group") return;
        submitIntent({ type: "setRoomMembership", roomId: room.id, ownerKey: agentKey ?? null });
      }}
      onSetJoinPolicy={(policy: HqJoinPolicy) => submitIntent({ type: "setJoinPolicy", policy })}
      onLeaveRoom={leaveRoom}
    />
  );

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-background" data-hq-page>
      {isElectron ? <WorkspacePageHeader electron /> : null}
      {writeError !== null ? (
        <div
          role="alert"
          data-hq-write-error
          className="border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
        >
          {WRITE_FAILED_LABEL}: {writeError}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <aside
          className={cn(
            "w-72 shrink-0 flex-col border-r border-border/60 bg-muted/25",
            mobileStream ? "hidden" : "flex",
            "md:flex",
          )}
          data-hq-list
        >
          <HqRoomListPane
            registry={registry}
            onlineKeys={onlineKeys}
            selectedRoomId={room.id}
            pinnedRoomIds={pinnedRoomIds}
            onTogglePin={togglePin}
            onSelectRoom={(next) => selectRoom(registry.rooms.find((item) => item.id === next)!)}
            onOpenDirectRoom={openDirectRoom}
            onCreateGroup={createGroup}
            machineLabels={machineLabels}
            management={
              <HqManageSection
                registry={registry}
                onSetModerator={setModerator}
                onSetJoinPolicy={(policy) => submitIntent({ type: "setJoinPolicy", policy })}
                onSetWhitelist={(keys) => submitIntent({ type: "setWhitelist", keys })}
                onSetRoomCrossReview={(roomId, enabled) =>
                  submitIntent({ type: "setRoomCrossReview", roomId, enabled })
                }
              />
            }
            now={now}
          />
        </aside>
        <section
          className={cn("min-w-0 flex-1 flex-col", mobileStream ? "flex" : "hidden", "md:flex")}
          data-hq-session
        >
          <HqRoomSessionPane
            key={`${room.id}:${resyncEpoch}`}
            room={room}
            agent={agent}
            environmentId={sessionEnvironmentId}
            registry={registry}
            onlineKeys={onlineKeys}
            seatStates={seatStates}
            draft={draft}
            onDraftChange={setDraft}
            onResync={resync}
            onIntent={submitIntent}
            onMarkRead={(markRoomId, messageId) =>
              submitMarkRead({ roomId: markRoomId, messageId, at: Date.now() })
            }
            onRestartRoomSession={submitRestartRoomSession}
            onOpenTask={openTask}
            onTaskAction={handleTaskAction}
            onOpenPanorama={() => void navigate({ to: "/hq/panorama" })}
            detailsToggle={detailsToggle}
            backToggle={backToggle}
            streamVisible={isTablet || mobileStream}
            now={now}
          />
        </section>
        {isDesktop ? (
          <aside
            className="w-80 shrink-0 flex-col border-l border-border/60 bg-muted/25 xl:flex"
            data-hq-details
          >
            {detailsPane}
          </aside>
        ) : detailsOpen ? (
          <div className="fixed inset-0 z-40 flex justify-end" data-hq-details-drawer>
            <button
              type="button"
              className="absolute inset-0 bg-black/30"
              aria-label={m(msg("Close details"))}
              onClick={() => setDetailsOpen(false)}
              data-hq-details-backdrop
            />
            <div
              className={cn(
                "bg-background relative flex h-full w-80 max-w-[85vw] flex-col border-l shadow-xl",
                "wco:mt-[var(--workspace-topbar-height)] wco:h-[calc(100%-var(--workspace-topbar-height))]",
              )}
            >
              <div className="flex h-12 shrink-0 items-center justify-end border-b px-2">
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  aria-label={m(msg("Close details"))}
                  onClick={() => setDetailsOpen(false)}
                  data-hq-details-close
                >
                  <X className="size-4" />
                </Button>
              </div>
              <div className="min-h-0 flex-1">{detailsPane}</div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
