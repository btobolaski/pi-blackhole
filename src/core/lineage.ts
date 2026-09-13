export interface LineageEntryLike {
  id?: string;
}

export interface LineageSessionManagerLike {
  getBranch: () => LineageEntryLike[] | undefined | null;
}

export const getActiveLineageEntryIds = (
  sessionManager: LineageSessionManagerLike,
): Set<string> => {
  try {
    const branch = sessionManager.getBranch() ?? [];
    return new Set(branch.map((entry) => entry.id).filter((id): id is string => Boolean(id)));
  } catch {
    // A missing lineage must never widen recall to abandoned branches.
    return new Set();
  }
};
