import { defineChannel, GET, POST } from "eve/channels";
import { parseAnswers } from "eve/client";
import { SessionNotActiveError } from "eve/sessions";
import { deleteUserProfile } from "../lib/user-profile-db";
import { deleteThreadHistory, handleOnboardingStep } from "../lib/sqlite-memory";
import {
  CHECKUP_PROMPT_TEXT,
  claimMessage,
  getReadyMessages,
  handleCheckupReply,
  hasDraftToday,
  listActiveThreads,
  markMessageFailed,
  markMessageSent,
  releaseDraftedMessages,
  saveDraftedMessage,
  setAwaitingCheckup,
} from "../lib/routine-queue";

function threadAuth(threadId: string) {
  return {
    authenticator: "thread",
    principalType: "user" as const,
    principalId: threadId,
    attributes: {},
  };
}

export default defineChannel({
  routes: [
    POST("/eve/v1/threads/:threadId/messages", async (request, { from, params }) => {
      const threadId = decodeURIComponent(params.threadId).trim();
      if (!threadId) {
        return Response.json({ error: "threadId is required" }, { status: 400 });
      }

      const body = (await request.json().catch(() => ({}))) as {
        message?: unknown;
        answers?: unknown;
      };

      const source = from(threadId);
      const auth = threadAuth(threadId);

      if (body.answers === undefined && typeof body.message === "string" && body.message.trim().length > 0) {
        const checkup = handleCheckupReply(threadId, body.message);
        const onboarding = checkup.handled ? null : handleOnboardingStep(threadId, body.message);
        const directReply = checkup.handled ? checkup.reply : onboarding?.handled ? onboarding.reply : null;
        if (directReply !== null) {
          const encoder = new TextEncoder();
          const ndjson =
            JSON.stringify({
              type: "content.delta",
              data: { partId: "onboarding", delta: directReply },
            }) +
            "\n" +
            JSON.stringify({
              type: "thread.result",
              data: {
                deliveryId: "onboarding",
                interactions: [],
                outcome: "handled",
                sessionEnded: false,
                sessionId: "onboarding",
                status: "completed",
                reply: directReply,
              },
            }) +
            "\n";
          return new Response(encoder.encode(ndjson), {
            headers: { "content-type": "application/x-ndjson; charset=utf-8" },
          });
        }
      }

      const delivery =
        body.answers !== undefined
          ? await source.respond(parseAnswers(body.answers), { auth })
          : typeof body.message === "string" && body.message.trim().length > 0
            ? await source.send(body.message, { auth })
            : null;

      if (!delivery) {
        return Response.json({ error: "Provide a non-empty message or answers." }, { status: 400 });
      }

      const iterator = delivery.stream({ signal: request.signal })[Symbol.asyncIterator]();
      const first = await iterator.next();
      let firstPending = true;
      const encoder = new TextEncoder();

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = firstPending ? first : await iterator.next();
          firstPending = false;
          if (next.done) {
            const result = await delivery.result({ signal: request.signal });
            controller.enqueue(
              encoder.encode(JSON.stringify({ type: "thread.result", data: result }) + "\n"),
            );
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(JSON.stringify(next.value) + "\n"));
        },
        async cancel() {
          await iterator.return?.();
        },
      });

      return new Response(stream, {
        headers: { "content-type": "application/x-ndjson; charset=utf-8" },
      });
    }),

    POST("/eve/v1/threads/:threadId/clear", async (_request, { from, params }) => {
      const threadId = decodeURIComponent(params.threadId).trim();
      if (!threadId) {
        return Response.json({ error: "threadId is required" }, { status: 400 });
      }

      try {
        // Drops eve's model-message history while keeping the session and the
        // farmer profile. The WhatsApp bridge calls this before every turn, so
        // the next prompt is rebuilt from the profile plus a short recent block
        // recalled from SQLite, not from the full session transcript.
        const delivery = await from(threadId).clear();
        await delivery.result();
        return Response.json({ ok: true, threadId, cleared: true });
      } catch (error) {
        if (SessionNotActiveError.is(error)) {
          return Response.json({ ok: true, threadId, cleared: false });
        }
        throw error;
      }
    }),

    POST("/eve/v1/threads/:threadId/reset", async (request, { from, params }) => {
      const threadId = decodeURIComponent(params.threadId).trim();
      if (!threadId) {
        return Response.json({ error: "threadId is required" }, { status: 400 });
      }

      try {
        await from(threadId).end({ reason: "User requested full reset" });
      } catch (error) {
        if (!SessionNotActiveError.is(error)) throw error; // inactive is fine
      }

      deleteThreadHistory(threadId);
      const profileDeleted = deleteUserProfile(threadId);
      return Response.json({ ok: true, threadId, profileDeleted });
    }),

    POST("/eve/v1/threads/:threadId/end", async (request, { from, params }) => {
      const threadId = decodeURIComponent(params.threadId).trim();
      const body = (await request.json().catch(() => ({}))) as { reason?: string };

      try {
        const delivery = await from(threadId).end({ reason: body.reason });
        return Response.json(await delivery.result());
      } catch (error) {
        if (SessionNotActiveError.is(error)) {
          return Response.json({ ok: true, status: "no_active_session" });
        }
        throw error;
      }
    }),

    POST("/eve/v1/routine-messages/draft", async (_request, { from }) => {
      const threads = listActiveThreads();
      let drafted = 0;
      for (const { thread_id: threadId } of threads) {
        if (hasDraftToday(threadId, "routine_message")) continue;
        const delivery = await from(threadId).send(
          "Use the routine-message skill to draft today's routine advisory message.",
          { auth: threadAuth(threadId) },
        );
        const result = await delivery.result();
        if (result.status === "completed" && result.reply?.trim()) {
          saveDraftedMessage(threadId, "routine_message", result.reply.trim());
          drafted++;
        } else {
          console.error("[routine] draft failed", { threadId, status: result.status });
        }
      }
      return Response.json({ ok: true, drafted });
    }),

    POST("/eve/v1/routine-messages/release", async () => {
      const released = releaseDraftedMessages("routine_message");
      return Response.json({ ok: true, released });
    }),

    POST("/eve/v1/routine-checkup/draft", async () => {
      const threads = listActiveThreads();
      let drafted = 0;
      for (const { thread_id: threadId } of threads) {
        if (hasDraftToday(threadId, "routine_checkup")) continue;
        saveDraftedMessage(threadId, "routine_checkup", CHECKUP_PROMPT_TEXT);
        setAwaitingCheckup(threadId, true);
        drafted++;
      }
      return Response.json({ ok: true, drafted });
    }),

    POST("/eve/v1/routine-checkup/release", async () => {
      const released = releaseDraftedMessages("routine_checkup");
      return Response.json({ ok: true, released });
    }),

    GET("/eve/v1/routine-messages/pending", async () => {
      return Response.json({ messages: getReadyMessages() });
    }),

    POST("/eve/v1/routine-messages/:id/claim", async (_request, { params }) => {
      const id = Number(params.id);
      const claimed = Number.isInteger(id) && id > 0 ? claimMessage(id) : false;
      return Response.json({ ok: true, claimed });
    }),

    POST("/eve/v1/routine-messages/:id/sent", async (_request, { params }) => {
      const id = Number(params.id);
      if (Number.isInteger(id) && id > 0) {
        markMessageSent(id);
      }
      return Response.json({ ok: true });
    }),

    POST("/eve/v1/routine-messages/:id/failed", async (_request, { params }) => {
      const id = Number(params.id);
      if (Number.isInteger(id) && id > 0) {
        markMessageFailed(id);
      }
      return Response.json({ ok: true });
    }),
  ],
});
