import { defineChannel, POST } from "eve/channels";
import { parseAnswers } from "eve/client";
import { SessionNotActiveError } from "eve/sessions";
import { deleteUserProfile } from "../lib/user-profile-db";
import { deleteThreadHistory } from "../lib/sqlite-memory";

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
      return Response.json({ ok: true, threadId });
    }),

    POST("/eve/v1/threads/:threadId/end", async (request, { from, params }) => {
      const threadId = decodeURIComponent(params.threadId).trim();
      const body = (await request.json().catch(() => ({}))) as { reason?: string };

      const profileDeleted = deleteUserProfile(threadId);

      try {
        const delivery = await from(threadId).end({ reason: body.reason });
        const result = await delivery.result();
        return Response.json({ ...result, profileDeleted });
      } catch (error) {
        if (SessionNotActiveError.is(error)) {
          return Response.json({ ok: true, status: "no_active_session", profileDeleted });
        }
        throw error;
      }
    }),
  ],
});
