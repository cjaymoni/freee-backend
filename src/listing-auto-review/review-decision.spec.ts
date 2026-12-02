import { ReviewDecision, ReviewVerdict } from './listing-reviewer';
import { DecisionContext, decideReview } from './review-decision';

const SOFAS = 'cat-sofas';

const verdict = (overrides: Partial<ReviewVerdict> = {}): ReviewVerdict => ({
  decision: ReviewDecision.APPROVE,
  confidence: 95,
  concerns: [],
  summary: 'A used sofa.',
  category_id: SOFAS,
  category_confidence: 95,
  model: 'test-model',
  ...overrides,
});

const context = (
  overrides: Partial<DecisionContext> = {},
): DecisionContext => ({
  minConfidence: 85,
  categoryIds: new Set([SOFAS]),
  hasCategory: false,
  hasPhotos: true,
  ...overrides,
});

describe('decideReview', () => {
  it('approves a clean, confident verdict and fills the blank category', () => {
    expect(decideReview(verdict(), context())).toEqual({
      approve: true,
      assignCategoryId: SOFAS,
      suggestedCategoryId: SOFAS,
    });
  });

  it('approves at exactly the threshold', () => {
    expect(decideReview(verdict({ confidence: 85 }), context()).approve).toBe(
      true,
    );
  });

  it('leaves a verdict one point under the threshold to a moderator', () => {
    expect(decideReview(verdict({ confidence: 84 }), context()).approve).toBe(
      false,
    );
  });

  it('never approves a listing the model wants reviewed, however sure', () => {
    expect(
      decideReview(
        verdict({ decision: ReviewDecision.NEEDS_REVIEW, confidence: 100 }),
        context(),
      ).approve,
    ).toBe(false);
  });

  it('does not act on an approval that names a concern', () => {
    expect(
      decideReview(verdict({ concerns: ['Phone number in text'] }), context())
        .approve,
    ).toBe(false);
  });

  it('leaves a listing without photos to a moderator, still filling its category', () => {
    expect(decideReview(verdict(), context({ hasPhotos: false }))).toEqual({
      approve: false,
      assignCategoryId: SOFAS,
      suggestedCategoryId: SOFAS,
    });
  });

  it('keeps the category the owner chose', () => {
    const outcome = decideReview(verdict(), context({ hasCategory: true }));
    expect(outcome.assignCategoryId).toBeNull();
    expect(outcome.suggestedCategoryId).toBe(SOFAS);
  });

  it('only suggests a category it is unsure of', () => {
    const outcome = decideReview(
      verdict({ category_confidence: 60 }),
      context(),
    );
    expect(outcome.assignCategoryId).toBeNull();
    expect(outcome.suggestedCategoryId).toBe(SOFAS);
  });

  it('ignores a category that is not live', () => {
    const outcome = decideReview(
      verdict({ category_id: 'deleted-category' }),
      context(),
    );
    expect(outcome).toMatchObject({
      assignCategoryId: null,
      suggestedCategoryId: null,
    });
  });

  it('handles no category at all', () => {
    expect(
      decideReview(verdict({ category_id: null }), context()),
    ).toMatchObject({ approve: true, assignCategoryId: null });
  });
});
