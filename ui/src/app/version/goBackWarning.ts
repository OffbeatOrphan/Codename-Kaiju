/** What Go back loses, for the confirmation dialog while a video plays. */
export function goBackLoses(running: string, extra?: string | null): string {
  return [`Settings changed since the update to ${running} are lost.`, extra]
    .filter(Boolean)
    .join(' ');
}
