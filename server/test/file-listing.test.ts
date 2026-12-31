import { describe, expect, it } from 'vitest';
// Pure client-side listing-path guard, covered by the server runner directly
// (the log-buffer/alerts pure-module precedent).
import { entriesForPath } from '../../web/src/file-listing.js';

describe('entriesForPath', () => {
  const oldEntries = [{ name: 'old.txt', path: '/old.txt' }];
  const nextEntries = [{ name: 'next.txt', path: '/nextdir/next.txt' }];

  it('returns entries only for the path they were loaded for', () => {
    const listing = { path: '/', entries: oldEntries };
    expect(entriesForPath(listing, '/')).toBe(oldEntries);
    expect(entriesForPath(listing, '/nextdir')).toEqual([]);
  });

  it('never exposes the previous directory while the next loading completes', () => {
    // Path changed to /nextdir, but the listing state still belongs to /:
    // the table must stay empty so old rows cannot be selected or deleted.
    expect(entriesForPath({ path: '/', entries: oldEntries }, '/nextdir')).toEqual([]);
    expect(entriesForPath({ path: '/nextdir', entries: nextEntries }, '/nextdir')).toBe(nextEntries);
  });

  it('returns an empty list before the first listing arrives', () => {
    expect(entriesForPath(null, '/')).toEqual([]);
  });
});
