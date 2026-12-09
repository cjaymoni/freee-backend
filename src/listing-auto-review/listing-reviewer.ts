/**
 * The contract between the auto-review service and whichever AI model sits
 * behind it. The service never sees provider details; swapping Gemini for
 * another model means writing one class that implements ListingReviewer.
 */

/** Nest injection token for the configured ListingReviewer. */
export const LISTING_REVIEWER = Symbol('LISTING_REVIEWER');

/** What the model may say about a listing. It can never reject one. */
export enum ReviewDecision {
  APPROVE = 'approve',
  NEEDS_REVIEW = 'needs_review',
}

export interface ReviewCategory {
  id: string;
  name: string;
  /** The parent's name, for a subcategory; helps the model tell them apart. */
  parent_name: string | null;
}

export interface ReviewImage {
  mime_type: string;
  /** The image bytes, base64 encoded. */
  data: string;
}

export interface ReviewInput {
  title: string;
  description: string | null;
  condition: string;
  is_free: boolean;
  /** The category the owner picked, or null when they left it blank. */
  category_name: string | null;
  /** Every live category the model may choose from. */
  categories: ReviewCategory[];
  images: ReviewImage[];
}

/** The model's answer, already checked for shape. */
export interface ReviewVerdict {
  decision: ReviewDecision;
  /** 0-100: how sure the model is of `decision`. */
  confidence: number;
  /** Policy problems it saw. An approval with any concern is not acted on. */
  concerns: string[];
  /** One or two sentences for the moderator. */
  summary: string;
  /** An id from ReviewInput.categories, or null when none fits. */
  category_id: string | null;
  /** 0-100: how sure the model is of `category_id`. */
  category_confidence: number;
  /** The model that answered, for the record. */
  model: string;
}

/**
 * The model could not answer now but may in a minute: it is busy, rate
 * limited, timed out or unreachable. The service tries such a listing again
 * later instead of handing it to moderators straight away.
 */
export class ReviewerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewerUnavailableError';
  }
}

export interface ListingReviewer {
  /** False when the provider has no credentials; the feature then stays off. */
  isConfigured(): boolean;

  /**
   * Asks the model about one listing.
   *
   * @throws ReviewerUnavailableError when the provider is busy, rate limits,
   * times out or cannot be reached; the caller tries again later.
   * @throws Error when the provider refuses for any other reason or answers
   * in a shape that does not match ReviewVerdict; the caller sends the
   * listing to a moderator.
   */
  review(input: ReviewInput): Promise<ReviewVerdict>;
}
