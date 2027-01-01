export const SURFACES = ["web", "ios"] as const;
export type Surface = (typeof SURFACES)[number];

/** What a client draws. `image` names a file under `IMAGES` in the bucket that the chat Worker serves. */
export interface AnnouncementView {
  id: number;
  title: string;
  body: string;
  image: string | null;
  /** More to read, in Markdown, on the page of all updates. */
  details: string | null;
  /** Null for a draft, which only the founder gets. */
  publishedAt: number | null;
}
