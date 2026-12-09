import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { IntercomSession } from "../src/adapter/session.ts";
import { IntercomClient } from "../src/vendor/pi-intercom/broker/client.ts";
import { getIntercomScopeId, loadConfig, setIntercomScopeId } from "../src/vendor/pi-intercom/config.ts";
import { resolveTargetInCwd } from "../src/vendor/pi-intercom/project-agent.ts";
import { PRESENCE_CWD_FEATURE } from "../src/vendor/pi-intercom/types.ts";

async function connectPeers(t: TestContext, stableId?: string) {
  const directory = mkdtempSync(join(tmpdir(), "omp-intercom-"));
  const env = { ...process.env, PI_CODING_AGENT_DIR: directory };
  const brokerPath = fileURLToPath(new URL("../src/vendor/pi-intercom/broker/broker.ts", import.meta.url));
  const broker = spawn(process.execPath, ["--import", "tsx", brokerPath], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const peer = new IntercomClient(env);
  const deliveries: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  const notices: string[] = [];
  const api = {
    getSessionName: () => "omp",
    sendMessage: (...args: Parameters<ExtensionAPI["sendMessage"]>) => deliveries.push(args),
  } as ExtensionAPI;
  const state = { idle: true, interactive: true };
  const context = {
    cwd: directory,
    isIdle: () => state.idle,
    ui: { notify: (text: string) => notices.push(text) },
  } as ExtensionContext;
  const config = { ...loadConfig(join(directory, "config.json")), stableId };
  const pendingAskCancellations = new Map<string, string>();
  let cwd = directory;
  function createSession(hostId: string, previousShutdown: Promise<void>, cancellations = pendingAskCancellations) {
    const sessionContext = { ...context, get hasUI() { return state.interactive; }, sessionManager: { getSessionId: () => hostId, getCwd: () => cwd } } as ExtensionContext;
    return new IntercomSession(api, sessionContext, config, env, 60_000, previousShutdown, cancellations);
  }
  const session = createSession("omp", Promise.resolve());

  t.after(async () => {
    await Promise.allSettled([peer.disconnect(), session.stop()]);
    if (broker.exitCode === null && broker.signalCode === null && broker.pid) {
      const exited = once(broker, "exit");
      broker.kill();
      await exited;
    }
    rmSync(directory, { recursive: true, force: true });
  });

  await once(broker.stdout, "data", { signal: t.signal });
  const initial = await session.connect();
  await peer.connect({
    cwd: directory,
    model: "fixture",
    pid: process.pid,
    startedAt: Date.now(),
    lastActivity: Date.now(),
  }, "peer");
  function moveWorkspace() {
    cwd = join(directory, "moved");
    mkdirSync(cwd);
    return { previousCwd: directory, cwd };
  }
  return { session, initial, peer, createSession, moveWorkspace, state, deliveries, notices };
}

test("a broker message to an active interactive agent is delivered as one visible steer", { timeout: 15_000 }, async t => {
  const { session, peer, state, deliveries, notices } = await connectPeers(t);
  state.idle = false;
  session.setAgentRunning(true);
  assert.equal((await peer.send(session.id, { text: "in flight" })).delivered, true);
  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0][1], { deliverAs: "steer" });
  assert.equal(notices.length, 1);
});

test("a matching reply completes the ask without a duplicate steer or notification", { timeout: 15_000 }, async t => {
  const { session, initial, peer, state, deliveries, notices } = await connectPeers(t);
  state.idle = false;
  session.setAgentRunning(true);
  const target = (await initial.listSessions()).find(entry => entry.id === peer.sessionId)!;
  const arrived = once(peer, "message", { signal: t.signal });
  const outcome = session.messaging.ask(initial, target, "question", t.signal);
  const [, request] = await arrived;
  assert.equal((await peer.send(session.id, { text: "answer", replyTo: request.id })).delivered, true);
  assert.equal((await outcome).message.content.text, "answer");
  assert.deepEqual(deliveries, []);
  assert.deepEqual(notices, []);
});

async function dropConnection(client: IntercomClient, signal: AbortSignal) {
  const disconnected = once(client, "disconnected", { signal });
  const socket = Reflect.get(client, "socket") as Socket;
  socket.destroy();
  await disconnected;
}

function simulateLegacyBroker(t: TestContext, client: IntercomClient) {
  const supportsFeature = client.supportsFeature.bind(client);
  t.mock.method(client, "supportsFeature", (feature: string) => feature !== PRESENCE_CWD_FEATURE && supportsFeature(feature));
}

test("an OMP session can reply to a pending ask after reconnecting", { timeout: 15_000 }, async t => {
  const { session, initial, peer } = await connectPeers(t);
  const ask = await peer.send(session.id, { text: "Question", expectsReply: true, noWake: true });
  assert.equal(ask.delivered, true);
  assert.deepEqual(session.status().pendingAsks.map(({ messageId }) => messageId), [ask.id]);

  await dropConnection(initial, t.signal);
  const reconnected = await session.connect();
  assert.notEqual(reconnected, initial);
  assert.equal(reconnected.sessionId, session.id);
  assert.equal(peer.isConnected(), true);

  const [[, message], reply] = await Promise.all([
    once(peer, "message", { signal: t.signal }),
    session.messaging.reply(reconnected, "Answer", { replyTo: ask.id }),
  ]);
  assert.equal(reply.result.delivered, true);
  assert.equal(message.replyTo, ask.id);
  assert.equal(message.content.text, "Answer");
  assert.deepEqual(session.status().pendingAsks, []);
});

for (const legacy of [false, true]) {
  test(`workspace moves update listings and directory handover with ${legacy ? "an older" : "a cwd-aware"} broker`,
    { timeout: 15_000 }, async t => {
      const { initial, peer, session, moveWorkspace } = await connectPeers(t);
      if (legacy) simulateLegacyBroker(t, initial);
      const before = (await peer.listSessions()).find(entry => entry.id === session.id);
      assert.ok(before);
      const { cwd, previousCwd } = moveWorkspace();
      assert.equal(before.cwd, previousCwd);

      const changed = once(peer, legacy ? "session_joined" : "presence_update", { signal: t.signal });
      session.refreshPresence();
      const [updated] = await changed;
      assert.equal(updated.cwd, cwd);

      const client = await session.connect();
      assert.equal(client.sessionId, before.id);
      assert.equal(client === initial, !legacy);
      const sessions = await peer.listSessions();
      const current = sessions.find(entry => entry.id === before.id);
      assert.equal(current?.cwd, cwd);
      assert.equal(current?.startedAt, before.startedAt);
      if (!legacy) assert.equal(current?.endpointEpoch, before.endpointEpoch);
      const handover = { sessions, currentSessionId: peer.sessionId! };
      const destination = resolveTargetInCwd({ ...handover, targetCwd: cwd });
      assert.equal(destination.kind, "found");
      assert.equal(destination.session.id, before.id);
      assert.equal(resolveTargetInCwd({ ...handover, targetCwd: previousCwd }).kind, "missing");
    });
}

async function startOutboundAsk(session: IntercomSession, initial: IntercomClient, peer: IntercomClient, signal: AbortSignal) {
  const target = (await initial.listSessions()).find(entry => entry.id === peer.sessionId);
  assert.ok(target);
  const received = once(peer, "message", { signal });
  const outcome = session.messaging.ask(initial, target, "First question", signal).catch((error: unknown) => error);
  const [, outbound] = await received;
  assert.equal(outbound.expectsReply, true);
  // Wait for the broker's delivery response before closing the sender socket.
  await initial.listSessions();
  return { outcome, target };
}

test("a workspace move on an older broker releases a pending outbound ask", { timeout: 15_000 }, async t => {
  const { initial, peer, session, moveWorkspace } = await connectPeers(t);
  simulateLegacyBroker(t, initial);
  const cancellation = new AbortController();
  const { outcome } = await startOutboundAsk(session, initial, peer, AbortSignal.any([t.signal, cancellation.signal]));

  moveWorkspace();
  session.refreshPresence();
  assert.notEqual(await session.connect(), initial);
  cancellation.abort();
  const error = await outcome;

  const inbound = await peer.send(session.id, { text: "Question in reverse", expectsReply: true, noWake: true });
  assert.equal(inbound.delivered, true, inbound.code ?? inbound.reason);
  assert.match(String(error), /Client disconnected/);
});

test("a peer can ask after OMP reconnects and abandons its outbound ask", { timeout: 15_000 }, async t => {
  const { session, initial, peer } = await connectPeers(t);
  const { outcome } = await startOutboundAsk(session, initial, peer, t.signal);

  await dropConnection(initial, t.signal);
  assert.match(String(await outcome), /Client disconnected/);
  await session.connect();

  const inbound = await peer.send(session.id, { text: "Question in reverse", expectsReply: true, noWake: true });
  assert.equal(inbound.delivered, true, inbound.code ?? inbound.reason);
  assert.deepEqual(session.status().pendingAsks.map(({ messageId }) => messageId), [inbound.id]);
});

test("pool switches isolate pending asks and wait for outgoing replies", { timeout: 15_000 }, async t => {
  const initialPool = getIntercomScopeId();
  t.after(() => setIntercomScopeId(initialPool));
  const { session, initial, peer } = await connectPeers(t);
  const { outcome } = await startOutboundAsk(session, initial, peer, t.signal);
  await assert.rejects(session.switchPool(`${initialPool ?? "default"}-other`), /pending Intercom ask/);
  assert.equal(session.pool, initialPool);
  session.messaging.rejectOutboundAsks(new Error("Test cancelled the outgoing ask"));
  assert.match(String(await outcome), /cancelled the outgoing ask/);
  await session.messaging.cancelAbandonedAsks(initial);

  const inbound = await peer.send(session.id, { text: "Question in the starting pool", expectsReply: true, noWake: true });
  assert.equal(inbound.delivered, true);
  const other = await session.switchPool(`${initialPool ?? "default"}-other`);
  assert.notEqual(other, initial);
  assert.deepEqual((await other.listSessions()).map(row => row.id), [session.id]);
  assert.deepEqual(session.status().pendingAsks, []);

  const restored = await session.switchPool(initialPool);
  assert.ok((await restored.listSessions()).some(row => row.id === peer.sessionId));
  assert.deepEqual(session.status().pendingAsks.map(ask => ask.messageId), [inbound.id]);
  const [[, message], reply] = await Promise.all([
    once(peer, "message", { signal: t.signal }),
    session.messaging.reply(restored, "Answer from the restored pool", { replyTo: inbound.id }),
  ]);
  assert.equal(reply.result.delivered, true);
  assert.equal(message.replyTo, inbound.id);
});

for (const connected of [true, false]) {
  test(`a stable ID can receive asks after switching sessions with the old socket ${connected ? "open" : "closed"}`,
    { timeout: 15_000 }, async t => {
      const { session, initial, peer, createSession } = await connectPeers(t, "stable-omp");
      const { outcome, target } = await startOutboundAsk(session, initial, peer, t.signal);
      if (!connected) await dropConnection(initial, t.signal);

      // Use a fresh queue in the open case to verify that the old session itself completes cancellation.
      const replacement = createSession("replacement", session.stop(), connected ? new Map() : undefined);
      try {
        await assert.rejects(session.messaging.ask(initial, target, "Question from a closing session"), /Intercom session ended/);
        await replacement.connect();
        assert.ok(await outcome instanceof Error);
        assert.notEqual(replacement.hostId, session.hostId);
        assert.equal(replacement.id, session.id);
        assert.equal(peer.isConnected(), true);

        const inbound = await peer.send(replacement.id, { text: "Reverse question", expectsReply: true, noWake: true });
        assert.equal(inbound.delivered, true, inbound.code ?? inbound.reason);
        assert.deepEqual(replacement.status().pendingAsks.map(({ messageId }) => messageId), [inbound.id]);
      } finally {
        await replacement.stop();
      }
    });
}
