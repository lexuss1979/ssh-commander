// Pure listing-path invariant, covered by the server test runner (the
// log-buffer/alerts pure-module precedent).

export interface PathListing<T> {
  /** Directory path the entries were loaded for. */
  path: string;
  entries: T[];
}

/**
 * Entries are exposed only for the path they were loaded for. While another
 * directory is loading (or if its request failed), stale rows from the
 * previous directory must not be rendered or become actionable.
 */
export function entriesForPath<T>(listing: PathListing<T> | null, path: string): T[] {
  return listing?.path === path ? listing.entries : [];
}
