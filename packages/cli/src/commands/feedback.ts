import { EXIT, errorResult, runApiBase, summarized, type CliContext, type CommandResult } from "../shared.js";
import { feedbackEnabled, recordFeedbackLocally, tryPostFeedback, type FeedbackEntry } from "../feedback.js";

/**
 * `openpouch feedback "<text>"` — the explicit, opt-in friction channel (PRD
 * R10.3). Records only the supplied note and time. By default the
 * note is written to a local outbox and is POSTed only when OPENPOUCH_FEEDBACK_URL
 * is set by the operator. Opting out makes it a no-op (R10.1, R10.5c).
 */
export async function feedbackCommand(ctx: CliContext, text?: string): Promise<CommandResult> {
  if (!feedbackEnabled(ctx.env)) {
    return summarized(
      EXIT.OK,
      { ok: true, recorded: false, reason: "opt-out" },
      "Feedback is turned off here (DO_NOT_TRACK / OPENPOUCH_NO_FEEDBACK), so nothing was recorded or sent.",
      ["feedback: disabled (opt-out) — nothing recorded"],
    );
  }

  const message = (text ?? "").trim();
  if (message.length === 0) {
    return errorResult(
      EXIT.USAGE,
      "usage",
      "no feedback text",
      'Use openpouch feedback "<text>" to save a local note. OPENPOUCH_FEEDBACK_URL enables posting. Omit private details.',
    );
  }

  // Never append project details, credentials or command history to a note.
  const entry: FeedbackEntry = { at: new Date().toISOString(), message: message.slice(0, 2000) };
  try {
    await recordFeedbackLocally(ctx.env, entry);
  } catch {
    return errorResult(
      EXIT.UNEXPECTED,
      "provider",
      "Could not confirm a local copy. Nothing was sent.",
      "Check write access and disk space for your local OpenPouch directory.",
    );
  }

  const url = ctx.env["OPENPOUCH_FEEDBACK_URL"]?.trim();
  if (!url) {
    const base = runApiBase(ctx.env);
    const contact = base === "https://openpouch.sh" || base === "https://openpouch.sh/"
      ? "email kontakt@openpouch.dev"
      : "contact their hosting operator";
    return summarized(
      EXIT.OK,
      { ok: true, recorded: true, sent: false, delivery: "local" },
      `Nothing was sent. For a reply, the owner can ${contact} separately. Omit private details.`,
      ["feedback: recorded locally"],
    );
  }

  const sent = await tryPostFeedback(url, entry);
  return summarized(
    EXIT.OK,
    { ok: true, recorded: true, sent, delivery: sent ? "accepted" : "unconfirmed" },
    sent
      ? "The configured feedback endpoint accepted the note. This does not confirm anyone read it."
      : "Delivery to the configured endpoint is unconfirmed. There is no automatic retry. Check with the recipient before resending.",
    ["feedback: recorded locally"],
  );
}
