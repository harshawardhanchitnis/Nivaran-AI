import { agentDraftRequestSchema } from '../../shared/api.js';
import { requireUser } from '../../server/auth.js';
import { handle, json, readJson } from '../../server/http.js';
import { createDraftStore } from '../../server/draft/store.js';
import { createDraftGenerator } from '../../server/draft/model.js';
import { writeDraft } from '../../server/draft/write-draft.js';
import { rewriteHelplineDraft } from '../../server/draft/rewrite.js';
import { indiaToday } from '../../server/ladder/dates.js';
import { ModelsUnavailableError } from '../../server/llm/router.js';
export const POST = handle(async (request) => {
  const { supabase } = await requireUser(request);
  const input = await readJson(request, agentDraftRequestSchema);
  const store = createDraftStore(supabase);
  try {
    if (input.mode === 'review_facts') {
      await store.reviewFacts(input.planId);
      return json({ reviewStarted: true });
    }
    if (input.mode === 'rewrite') {
      const rewrite = await rewriteHelplineDraft(store, {
        generate: createDraftGenerator(supabase, 'helpline_problem'),
        today: indiaToday,
      }, input.planId);
      return json({ rewrite });
    }
    return json({
      draft: await writeDraft(
        store,
        { generate: createDraftGenerator(supabase), today: indiaToday },
        input.planId,
        input.mode,
      ),
    });
  } catch (error) {
    if (error instanceof ModelsUnavailableError) return json({ retryAfterMs: error.retryAfterMs });
    throw error;
  }
});
