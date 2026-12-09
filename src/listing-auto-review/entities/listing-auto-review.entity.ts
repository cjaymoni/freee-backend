import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { ItemEntity } from '../../item/entities/item.entity';
import { CategoryEntity } from '../../category/entities/category.entity';

export enum AutoReviewOutcome {
  /** Handed over at posting, or picked up by the sweep; not started yet. */
  QUEUED = 'queued',
  /** Claimed by a worker and not finished yet. */
  PENDING = 'pending',
  /** The model approved it and the listing went live. */
  APPROVED = 'approved',
  /** The model was unsure or saw a problem; left for a moderator. */
  ESCALATED = 'escalated',
  /** The review could not run; left for a moderator. */
  FAILED = 'failed',
  /** A moderator, the owner or a setting got there first; nothing was done. */
  SKIPPED = 'skipped',
}

/**
 * The automatic review of one listing. One row per listing, written the
 * moment the listing is handed over, so a restart loses nothing: the sweep
 * finds the row and carries on. Moving it from queued to pending is the
 * claim that stops two workers reviewing the same listing.
 */
@Entity('listing_auto_reviews')
@Index('UQ_LISTING_AUTO_REVIEWS_ITEM', ['item_id'], { unique: true })
// The sweep's two scans, run every five minutes on every instance: reviews
// still needing a worker, and finished ones staff were not told about.
@Index('IDX_LISTING_AUTO_REVIEWS_UNFINISHED', ['created_at'], {
  where: `outcome IN ('queued', 'pending')`,
})
@Index('IDX_LISTING_AUTO_REVIEWS_UNANNOUNCED', ['item_id'], {
  where: `staff_notified = false AND outcome IN ('escalated', 'failed')`,
})
export class ListingAutoReviewEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  item_id: string;

  @ManyToOne(() => ItemEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'item_id',
    foreignKeyConstraintName: 'FK_LISTING_AUTO_REVIEWS_ITEM',
  })
  item: ItemEntity;

  @Column({
    type: 'enum',
    enum: AutoReviewOutcome,
    enumName: 'listing_auto_review_outcome',
    default: AutoReviewOutcome.QUEUED,
  })
  outcome: AutoReviewOutcome;

  /** The model's own answer: approve or needs_review. */
  @Column({ type: 'varchar', length: 20, nullable: true })
  decision: string | null;

  @Column({ type: 'int', nullable: true })
  confidence: number | null;

  @Column({ type: 'text', nullable: true })
  summary: string | null;

  @Column({ type: 'text', array: true, default: '{}' })
  concerns: string[];

  @Column({ type: 'uuid', nullable: true })
  suggested_category_id: string | null;

  @ManyToOne(() => CategoryEntity, { onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'suggested_category_id',
    foreignKeyConstraintName: 'FK_LISTING_AUTO_REVIEWS_CATEGORY',
  })
  suggested_category: CategoryEntity | null;

  @Column({ type: 'int', nullable: true })
  category_confidence: number | null;

  /** Whether the suggestion was written onto the listing. */
  @Column({ type: 'boolean', default: false })
  category_assigned: boolean;

  @Column({ type: 'varchar', length: 100, nullable: true })
  model: string | null;

  /**
   * Why a FAILED or SKIPPED review did not act, or, on a QUEUED one, why its
   * last try did not finish (a busy model). Never holds secrets.
   */
  @Column({ type: 'text', nullable: true })
  error: string | null;

  /**
   * Whether staff have had the "waiting for review" inbox entry for this
   * listing, from create() or from this review. They get it at most once.
   */
  @Column({ type: 'boolean', default: false })
  staff_notified: boolean;

  /** Claims made so far; the review is given up on at MAX_ATTEMPTS. */
  @Column({ type: 'int', default: 0 })
  attempts: number;

  /**
   * When a worker last took it: null until the first try, and kept when a
   * busy model sends it back to the queue, so the next try waits.
   */
  @Column({ type: 'timestamp', nullable: true })
  claimed_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  completed_at: Date | null;

  @CreateDateColumn()
  created_at: Date;
}
