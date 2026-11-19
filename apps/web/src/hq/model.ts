import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { HQ_AGENTS, hqAgentByThread, type HqRoom } from "./registry";

export type HqMessage = Omit<
  Pick<
    OrchestrationV2ThreadProjection["messages"][number],
    "id" | "role" | "createdBy" | "text" | "createdAt" | "senderThreadId" | "streaming"
  >,
  "id" | "createdAt"
> & {
  readonly id: string;
  readonly createdAt: string;
};

export interface HqTimelineEntry extends HqMessage {
  readonly authorKey: string;
  readonly authorLabel: string;
  readonly own: boolean;
}

export interface HqFailure {
  readonly class: string;
  readonly message: string;
  readonly code?: string | null | undefined;
  readonly retryable: boolean;
}

export type HqHealth =
  | { readonly kind: "connecting"; readonly label: string; readonly detail?: string }
  | { readonly kind: "online"; readonly label: string; readonly detail?: string }
  | { readonly kind: "offline"; readonly label: string; readonly detail: string };

const BOOTSTRAP_MARKERS = ["【常驻联系人席位】", "【群聊室主持席】"];
const RECENT_FAILURE_WINDOW_MS = 6 * 60 * 60 * 1000;
const HQ_USER_LABEL = msg("你");
const HQ_HOST_LABEL = msg("群聊主持");
const HQ_UNATTRIBUTED_LABEL = msg("未署名来源");
const HQ_OFFLINE_LABEL = msg("掉线");
const HQ_ONLINE_LABEL = msg("在线");
const HQ_CONNECTED_LABEL = msg("已连接");
const HQ_UNAVAILABLE_LABEL = msg("会话不可用");
const HQ_CONNECTING_LABEL = msg("连接中");
const HQ_NO_FAILURE_DETAIL = msg("没有更多错误详情");
const HQ_AUTH_ERROR = msg("认证失败");
const HQ_RATE_LIMIT_ERROR = msg("请求限流");
const HQ_INVALID_REQUEST_ERROR = msg("请求无效");
const HQ_SERVICE_ERROR = msg("服务异常");
const HQ_DISCONNECTED_ERROR = msg("连接中断");

function isHqBootstrapMessage(text: string): boolean {
  return text.length > 400 && BOOTSTRAP_MARKERS.some((marker) => text.includes(marker));
}

export function toHqTimeline(messages: readonly HqMessage[], room: HqRoom): HqTimelineEntry[] {
  return messages
    .filter((message) => !isHqBootstrapMessage(message.text))
    .map((message) => {
      const sender = message.senderThreadId;
      const directAgent =
        room.kind === "direct" ? HQ_AGENTS.find((agent) => agent.key === room.agentKey) : undefined;
      const agent =
        hqAgentByThread(sender) ?? (message.role === "assistant" ? directAgent : undefined);
      const own = message.role === "user" && message.createdBy === "user" && !sender;
      return {
        ...message,
        authorKey:
          agent?.key ?? (own ? "user" : message.role === "assistant" ? "host" : "unattributed"),
        authorLabel: own
          ? m(HQ_USER_LABEL)
          : (agent?.name ??
            (message.role === "assistant" ? m(HQ_HOST_LABEL) : m(HQ_UNATTRIBUTED_LABEL))),
        own,
      };
    });
}

export function friendlyHqFailure(failure: HqFailure): string {
  const text = failure.message || m(HQ_NO_FAILURE_DETAIL);
  const code = failure.code?.toLowerCase() ?? "";
  const className = failure.class.toLowerCase();
  let category = m(HQ_SERVICE_ERROR);
  if (/\b(401|403)\b/.test(`${code} ${text}`) || className.includes("auth")) {
    category = m(HQ_AUTH_ERROR);
  } else if (/\b429\b/.test(`${code} ${text}`)) {
    category = m(HQ_RATE_LIMIT_ERROR);
  } else if (/\b400\b/.test(`${code} ${text}`)) {
    category = m(HQ_INVALID_REQUEST_ERROR);
  } else if (/\b5\d\d\b/.test(`${code} ${text}`)) {
    category = m(HQ_SERVICE_ERROR);
  } else if (
    code.includes("timeout") ||
    code.includes("disconnect") ||
    /timed out|timeout/i.test(text)
  ) {
    category = m(HQ_DISCONNECTED_ERROR);
  }
  const prefix = `${failure.code ?? failure.class} · ${category}`;
  return text === prefix ? prefix : `${prefix}\n${text}`;
}

export function hqRoomHealth(
  connection: { readonly status: EnvironmentThreadState["status"]; readonly error?: string | null },
  projection:
    | {
        readonly messages: readonly HqMessage[];
        readonly visibleTurnItems: readonly {
          readonly type: string;
          readonly updatedAt: string;
          readonly failure?: HqFailure;
        }[];
      }
    | undefined,
  now = Date.now(),
): HqHealth {
  const failures =
    projection?.visibleTurnItems.flatMap((item) =>
      item.type === "error" && item.failure
        ? [{ updatedAt: item.updatedAt, failure: item.failure }]
        : [],
    ) ?? [];
  const latestFailure = failures.at(-1);
  const latestReplyAt = projection?.messages
    .filter((message) => message.role === "assistant")
    .map((message) => Date.parse(message.createdAt))
    .filter(Number.isFinite)
    .at(-1);
  if (latestFailure) {
    const failedAt = Date.parse(latestFailure.updatedAt);
    const isNewerThanReply = !latestReplyAt || failedAt > latestReplyAt;
    const isRecent = Number.isFinite(failedAt) && now - failedAt <= RECENT_FAILURE_WINDOW_MS;
    if (isNewerThanReply && isRecent) {
      return {
        kind: "offline",
        label: m(HQ_OFFLINE_LABEL),
        detail: friendlyHqFailure(latestFailure.failure),
      };
    }
  }
  if (connection.status === "live" || connection.status === "cached") {
    return {
      kind: "online",
      label: connection.status === "live" ? m(HQ_ONLINE_LABEL) : m(HQ_CONNECTED_LABEL),
    };
  }
  return {
    kind: "connecting",
    label: connection.status === "deleted" ? m(HQ_UNAVAILABLE_LABEL) : m(HQ_CONNECTING_LABEL),
    ...(connection.error ? { detail: connection.error } : {}),
  };
}
