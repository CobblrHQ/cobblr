import { scanFileUrl } from "../lib/rowPictures";

/** The small photo a notification carries (an automation's message about a
 *  record with a picture). Served by the workspace's own file route, so only a
 *  signed-in member can load it; a notification without one renders nothing. */
export function NotificationPicture({ slug, picture }: { slug: string; picture?: { file_id: string; alt?: string } | null }) {
  if (!picture?.file_id) return null;
  return (
    <img
      src={scanFileUrl(slug, picture.file_id, "thumb")}
      alt={picture.alt ?? ""}
      loading="lazy"
      data-testid="notification-picture"
      className="mt-1.5 h-16 w-16 rounded-md object-cover border border-line dark:border-slate-700"
    />
  );
}
