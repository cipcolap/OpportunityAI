import { toSourceErrorView, type SourceAdapter, type SourceSearchInput, type SourceSearchOutcome } from "../sources/types.ts";

/**
 * Runs every adapter independently. A failing adapter produces an error
 * outcome and never rejects the whole batch, so one source cannot stop others.
 */
export async function searchSources(
  adapters: SourceAdapter[],
  input: SourceSearchInput,
): Promise<SourceSearchOutcome[]> {
  return Promise.all(
    adapters.map(async (adapter): Promise<SourceSearchOutcome> => {
      try {
        const candidates = await adapter.search(input);
        return {
          sourceKey: adapter.key,
          status: "ok",
          candidates,
          resultCount: candidates.length,
          error: null,
        };
      } catch (error) {
        return {
          sourceKey: adapter.key,
          status: "error",
          candidates: [],
          resultCount: 0,
          error: toSourceErrorView(error),
        };
      }
    }),
  );
}
