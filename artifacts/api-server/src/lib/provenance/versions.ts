export type DocumentVersion = {
  id: string;
  publishedAt: Date | null;
  retrievedAt: Date;
};

/**
 * Orders two versions of the same canonical URL: newer versions sort last.
 *
 * A declared publication date decides whenever both pages declare one and they
 * disagree, because a page fetched later can describe an earlier edition.
 * Otherwise the observation time is all that is known. The document ID breaks
 * exact ties so the ordering never depends on which row the driver returns
 * first.
 */
export function compareDocumentVersions(incoming: DocumentVersion, current: DocumentVersion): number {
  if (
    incoming.publishedAt
    && current.publishedAt
    && incoming.publishedAt.getTime() !== current.publishedAt.getTime()
  ) {
    return incoming.publishedAt.getTime() - current.publishedAt.getTime();
  }
  const observed = incoming.retrievedAt.getTime() - current.retrievedAt.getTime();
  if (observed !== 0) return observed;
  if (incoming.id === current.id) return 0;
  return incoming.id < current.id ? 1 : -1;
}

/**
 * A re-fetch of an edition that is older than the source's current document.
 * Fetching it again is not evidence that it is the current statement.
 */
export function isStaleDocumentVersion(incoming: DocumentVersion, current: DocumentVersion): boolean {
  return incoming.id !== current.id && compareDocumentVersions(incoming, current) < 0;
}
