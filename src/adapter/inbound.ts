import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Translate } from "../i18n/index.ts";
import type { IntercomConfig } from "../vendor/pi-intercom/config.ts";
import type { Message, SessionInfo } from "../vendor/pi-intercom/types.ts";
import { messageBody, sessionLabel } from "./messaging.ts";

export function deliverInbound(
  pi: Pick<ExtensionAPI, "sendMessage">,
  ctx: Pick<ExtensionContext, "isIdle" | "hasUI"> & { ui: Pick<ExtensionContext["ui"], "notify"> },
  config: Pick<IntercomConfig, "busyDelivery" | "inboundTrigger" | "replyHint">,
  agentRunning: boolean,
  t: Translate,
  from: SessionInfo,
  message: Message,
): void {
  const sender = message.crossMachine
    ? `${message.crossMachine.origin.name}@${message.crossMachine.origin.machine} (unverified relay)`
    : sessionLabel(from);
  const kind = message.expectsReply ? "ask" : message.replyTo || message.lateReplyTo ? "reply" : "message";
  const replyHint = config.replyHint && message.expectsReply
    ? `\nTo answer, call intercom with action "reply" and replyTo ${JSON.stringify(message.id)}.`
    : "";
  const wake = !message.noWake && (config.inboundTrigger === "always"
    || (config.inboundTrigger === "replies" && Boolean(message.replyTo || message.lateReplyTo)));

  // A busy context is not necessarily an active run (e.g. manual compaction).
  // Keep background runs and human-first delivery on their existing deferred path.
  const busy = !ctx.isIdle();
  const steer = busy && agentRunning && ctx.hasUI && config.busyDelivery === "steer";
  pi.sendMessage({
    customType: "intercom_message",
    content: `Intercom ${kind} from ${JSON.stringify(sender)} (${from.id}, ${from.cwd}).${replyHint}\n\n${messageBody(message)}`,
    display: true,
    details: { from, message },
  }, steer ? { deliverAs: "steer" } : wake || busy
    ? { deliverAs: "nextTurn", triggerTurn: wake }
    : { triggerTurn: false });
  // OMP's editable queue deliberately excludes messages not authored by the user.
  // Notify through the UI, not another model message or a forged user prompt.
  if (steer) ctx.ui.notify(t("inboundSteering"), "info");
}
