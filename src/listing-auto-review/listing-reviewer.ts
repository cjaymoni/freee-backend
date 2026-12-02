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

export interface ListingReviewer {
  /** False when the provider has no credentials; the feature then stays off. */
  isConfigured(): boolean;

  /**
   * Asks the model about one listing.
   *
   * @throws Error when the provider cannot be reached, refuses, rate limits
   * or answers in a shape that does not match ReviewVerdict. The caller
   * treats every failure as "send it to a moderator".
   */
  review(input: ReviewInput): Promise<ReviewVerdict>;
}
