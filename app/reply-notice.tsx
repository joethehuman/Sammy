import { replyReviewUrl } from "../lib/household-admin-url";

// No prefetch. The owner opens a separate, freshly authorized page, and no
// part of the archived question or reply travels with chat history.
export function ReviewLink({ profile, id, replaced }: { profile: string; id: string; replaced?: boolean }) {
  return (
    <a className="text-link text-sm" href={replyReviewUrl(profile, id)}>
      {replaced ? "Review original reply" : "Review removed reply"}
    </a>
  );
}

export function ReplyNotice({
  profile,
  reviewId,
  interrupted,
}: {
  profile: string;
  reviewId?: string;
  interrupted?: boolean;
}) {
  return (
    <div className="reply-notice" role="status">
      <p>
        {interrupted
          ? "I couldn’t finish this part of the call."
          : "I stopped that reply to keep things family-friendly. You can ask me to explain it another way."}
      </p>
      {reviewId && <ReviewLink profile={profile} id={reviewId} />}
    </div>
  );
}
