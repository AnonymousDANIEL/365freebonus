// A scheduled brand can become visible without a database write, including brands with no
// withdrawal URL. Wake an open admin list once when a publication time has just passed.
export function createWithdrawalPublicationClock(
  findPublished: (after: number, through: number) => string[],
  notify: (slug: string) => void,
  now: () => number = Date.now,
) {
  let through = now();
  return () => {
    const time = now();
    if (time - through < 5_000) return;
    const slugs = findPublished(through, time);
    for (const slug of slugs) notify(slug);
    through = time;
  };
}
