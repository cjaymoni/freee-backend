import { ReviewDecision, ReviewVerdict } from './listing-reviewer';

export interface DecisionContext {
  /** The `listings.auto_review_min_confidence` setting, 50-100. */
  minConfidence: number;
  /** Ids of the live categories the listing may be put in. */
  categoryIds: ReadonlySet<string>;
  /** Whether the owner already chose a category. */
  hasCategory: boolean;
  /** Whether the model saw at least one photo. */
  hasPhotos: boolean;
}

export interface ReviewOutcome {
  /** Publish the listing without a moderator. */
  approve: boolean;
  /** The category to set, or null to leave the listing's category alone. */
  assignCategoryId: string | null;
  /** A live category the model suggested, kept for the moderator either way. */
  suggestedCategoryId: string | null;
}

/**
 * Turns the model's verdict into what the system does. Kept apart from any
 * I/O so the rules can be read and tested on their own.
 *
 * The bar is deliberately one-sided: anything short of a confident, clean
 * approval goes to a person, so a confused or manipulated model can at worst
 * leave work for moderators, never hide a listing.
 */
export function decideReview(
  verdict: ReviewVerdict,
  context: DecisionContext,
): ReviewOutcome {
  const isSure = (confidence: number) => confidence >= context.minConfidence;

  // A category the model made up, or one deleted since the prompt was built,
  // is ignored rather than trusted.
  const suggestedCategoryId =
    verdict.category_id && context.categoryIds.has(verdict.category_id)
      ? verdict.category_id
      : null;

  // Without a photo there is nothing to check the words against, so a
  // person decides however sure the model is.
  const approve =
    context.hasPhotos &&
    verdict.decision === ReviewDecision.APPROVE &&
    verdict.concerns.length === 0 &&
    isSure(verdict.confidence);

  const assignCategoryId =
    !context.hasCategory &&
    suggestedCategoryId !== null &&
    isSure(verdict.category_confidence)
      ? suggestedCategoryId
      : null;

  return { approve, assignCategoryId, suggestedCategoryId };
}
