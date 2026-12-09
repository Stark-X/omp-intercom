import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverInbound } from "../src/adapter/inbound.ts";
import { english } from "../src/i18n/index.ts";
import type { Message, SessionInfo } from "../src/vendor/pi-intercom/types.ts";

const peer: SessionInfo = { id: "peer", name: "Peer", cwd: "/peer", model: "fixture", pid: 1, startedAt: 0, lastActivity: 0 };
const message: Message = { id: "m", content: { text: "fixture" }, timestamp: 1 };

type Config = Parameters<typeof deliverInbound>[2];
type Host = Parameters<typeof deliverInbound>[0];
function deliver({ idle = false, active = true, hasUI = true, busyDelivery = "steer", inboundTrigger = "always", ...flags }:
  Partial<Pick<Config, "busyDelivery" | "inboundTrigger"> & Pick<Message, "noWake" | "replyTo" | "lateReplyTo">>
    & { idle?: boolean; active?: boolean; hasUI?: boolean } = {}) {
  const deliveries: Parameters<Host["sendMessage"]>[] = [];
  const notices: string[] = [];
  deliverInbound({ sendMessage: (...args) => { deliveries.push(args); } },
    { isIdle: () => idle, hasUI, ui: { notify: text => { notices.push(text); } } },
    { busyDelivery, inboundTrigger, replyHint: true }, active, english, peer, { ...message, ...flags });
  assert.equal(deliveries.length, 1);
  const [payload, options] = deliveries[0]!;
  assert.ok(typeof payload === "object" && payload.display && payload.customType === "intercom_message");
  assert.notEqual(payload.attribution, "user");
  assert.ok(typeof payload.content === "string" && payload.content.endsWith("fixture"));
  return { options, notices };
}

test("interactive steers are announced immediately; idle-wake settings do not suppress active delivery", () => {
  for (const inboundTrigger of ["always", "never", "replies"] as const) {
    for (const noWake of [false, true]) {
      const { options, notices } = deliver({ inboundTrigger, noWake });
      assert.deepEqual(options, { deliverAs: "steer" });
      assert.deepEqual(notices, [english("inboundSteering")]);
    }
  }
});

test("headless runs, human-first and busy maintenance keep the previous deferred delivery policy", () => {
  for (const state of [{ hasUI: false }, { busyDelivery: "human-first" as const }, { active: false }]) {
    for (const noWake of [false, true]) {
      assert.deepEqual(deliver({ ...state, noWake }), {
        options: { deliverAs: "nextTurn", triggerTurn: !noWake }, notices: [],
      });
    }
  }
});

test("idle delivery still honors noWake and inboundTrigger for ordinary messages and replies", () => {
  for (const inboundTrigger of ["always", "never", "replies"] as const) {
    for (const flags of [{}, { replyTo: "original" }, { lateReplyTo: "expired" }]) {
      for (const noWake of [false, true]) {
        const wake = !noWake && (inboundTrigger === "always" || (inboundTrigger === "replies" && Object.keys(flags).length > 0));
        assert.deepEqual(deliver({ idle: true, active: false, inboundTrigger, noWake, ...flags }), {
          options: wake ? { deliverAs: "nextTurn", triggerTurn: true } : { triggerTurn: false }, notices: [],
        });
      }
    }
  }
});
