import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource, EntityManager } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { AuditEntityType } from '../audit/audit.constants';
import { CategoryEntity } from '../category/entities/category.entity';
import { ItemEntity, ModerationStatus } from '../item/entities/item.entity';
import { LISTING_REVIEW_REASON } from '../item/listing-review';
import { NotificationService } from '../notification/notification.service';
import { listingApprovedNotice } from '../notification/notices';
import { StaffInboxService } from '../notification/staff-inbox.service';
import { listingAwaitingReviewEntry } from '../notification/staff-notices';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import {
  AutoReviewOutcome,
  ListingAutoReviewEntity,
} from './entities/listing-auto-review.entity';
import { LISTING_REVIEWER, ReviewerUnavailableError } from './listing-reviewer';
import type {
  ListingReviewer,
  ReviewCategory,
  ReviewVerdict,
} from './listing-reviewer';
import { decideReview, ReviewOutcome } from './review-decision';
import { ReviewImageLoader } from './review-image-loader';

/** Audit actions, so the Audit page shows what the system did on its own. */
export const AUTO_APPROVED = 'auto_approved';
export const AUTO_CATEGORIZED = 'auto_categorized';

/**
 * Wait after posting before reviewing, so photos the app attaches in a
 * follow-up call are there when the model looks.
 */
export const START_DELAY_MS = 20_000;
/** Spacing between model calls: about 10 a minute, inside Gemini's free tier. */
export const MIN_CALL_INTERVAL_MS = 6_000;
/** Listings waiting in memory; the rest wait in the table for the sweep. */
export const MAX_QUEUED = 50;
/**
 * Wait before asking a busy model again. Gemini's "high demand" spells
 * usually pass within minutes; MAX_ATTEMPTS bounds how long a listing waits.
 */
export const RETRY_DELAY_MS = 120_000;
/** A claim older than this belongs to a worker that died; it may be retaken. */
const STALE_CLAIM_MINUTES = 15;
/** The sweep leaves a listing this young to the queue that create() filled. */
const SWEEP_MIN_AGE_MINUTES = 2;
/** How far back the sweep looks for held listings nobody handed over. */
const SWEEP_LOOKBACK_HOURS = 24;
/** Rows the sweep handles per pass when releasing or announcing. */
const RELEASE_BATCH = 200;
/**
 * Claims a review may use before it is given up on: tries the model turned
 * away as busy, and tries that crashed. Without a cap, a listing that crashes
 * the review every time would be sent to the model every STALE_CLAIM_MINUTES
 * for ever.
 */
export const MAX_ATTEMPTS = 3;

const SKIPPED_CHANGED_FIRST = 'A moderator or the owner changed it first';
const FAILED_SWITCHED_OFF = 'Automatic review was switched off before it ran';
const FAILED_GAVE_UP = `Gave up after ${MAX_ATTEMPTS} attempts that did not finish`;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/** What the service needs to know about a listing it is handed. */
export type ReviewableItem = Pick<
  ItemEntity,
  'id' | 'user_id' | 'title' | 'moderation_status' | 'moderation_reason'
>;

/** Held for the ordinary review queue (not, say, a Founding Freer launch hold). */
const isAwaitingReview = (
  item: Pick<ItemEntity, 'moderation_status' | 'moderation_reason'>,
) =>
  item.moderation_status === ModerationStatus.HIDDEN &&
  item.moderation_reason === LISTING_REVIEW_REASON;

/**
 * SQL for "this review still needs a worker": queued, or claimed by one that
 * died. `prefix` is the table alias with its dot, or '' in an UPDATE.
 */
const unfinishedSql = (prefix: 'r.' | '') =>
  `(${prefix}outcome = :queued OR (${prefix}outcome = :pending AND ${prefix}claimed_at < now() - make_interval(mins => :stale)))`;
/**
 * SQL for "not tried within RETRY_DELAY_MS". A busy model sets the row back
 * to queued with claimed_at still set, so every path that takes a queued
 * row - the in-memory timer, this or another instance's sweep - waits out
 * the same gap. Needs the :retryGap parameter (seconds).
 */
const restedSql = (prefix: 'r.' | '') =>
  `(${prefix}claimed_at IS NULL OR ${prefix}claimed_at < now() - make_interval(secs => :retryGap))`;

const UNFINISHED_PARAMS = {
  queued: AutoReviewOutcome.QUEUED,
  pending: AutoReviewOutcome.PENDING,
  stale: STALE_CLAIM_MINUTES,
};

/**
 * Reviews newly held listings with an AI model before a moderator sees them:
 * clear ones go live, a missing category is filled in when the model is sure,
 * and everything else waits for a person with the model's notes attached.
 *
 * The hand-off is written to listing_auto_reviews at once, so nothing is lost
 * when the process restarts, and each row records whether staff have been
 * told, so they hear about a listing exactly once. Claiming a row is a
 * single conditional UPDATE, so two instances never review the same listing.
 *
 * The rate limit is paced inside this process only. It assumes one API
 * instance; with more, each paces itself and the provider sees the sum. A
 * busy or rate-limited model is asked again after RETRY_DELAY_MS, and the
 * listing goes to moderators once MAX_ATTEMPTS tries are used up.
 */
@Injectable()
export class ListingAutoReviewService {
  private readonly logger = new Logger(ListingAutoReviewService.name);
  private readonly queued = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private lastCallAt = 0;

  constructor(
    private readonly dataSource: DataSource,
    private readonly settings: PlatformSettingsService,
    @Inject(LISTING_REVIEWER) private readonly reviewer: ListingReviewer,
    private readonly images: ReviewImageLoader,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    private readonly staffInbox: StaffInboxService,
  ) {}

  /** Switched on by staff, and a model is configured to do it. */
  isActive(): boolean {
    return (
      this.settings.get('listings.auto_review') && this.reviewer.isConfigured()
    );
  }

  /**
   * Offers a just-posted listing for automatic review.
   *
   * @returns true when this service now owns telling staff about the
   * listing: it does so if the review leaves the listing for them. false
   * means the caller should tell staff itself, as it would without this
   * feature.
   */
  async takeOver(item: ReviewableItem): Promise<boolean> {
    if (!isAwaitingReview(item) || !this.isActive()) return false;
    try {
      await this.dataSource.query(
        `INSERT INTO listing_auto_reviews (item_id, outcome)
         VALUES ($1, $2) ON CONFLICT (item_id) DO NOTHING`,
        [item.id, AutoReviewOutcome.QUEUED],
      );
    } catch (error) {
      // The listing is already saved; failing the post over this would be
      // worse than the moderators hearing about it the usual way.
      this.logger.error(
        `Could not hand listing ${item.id} to auto-review; staff will be told now`,
        error instanceof Error ? error.stack : String(error),
      );
      return false;
    }
    if (!this.enqueue(item.id, START_DELAY_MS)) {
      // The row stays queued for the sweep; until then moderators have it.
      try {
        await this.notifyStaff([item]);
      } catch (error) {
        // Still true: the row is queued with staff_notified false, so the
        // review's own outcome, or the sweep, announces it later.
        this.logger.error(
          `Could not tell staff about queued listing ${item.id}; the sweep will`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
    return true;
  }

  /**
   * Every five minutes. While switched on: takes up held listings nobody
   * handed over (posted while it was off), gives up on reviews that keep
   * dying, and queues the ones a restart dropped. While switched off: hands
   * every unfinished review back to moderators. Either way it then tells
   * staff about any listing left for them that they have not heard of,
   * which also covers a process that died between saving an outcome and
   * sending its notice.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async sweep(): Promise<void> {
    if (this.isActive()) {
      const adopted = await this.adoptUntracked();
      await this.giveUpOnStuck();
      const dropped = await this.droppedReviews();
      for (const id of [...adopted, ...dropped]) this.enqueue(id, 0);
    } else {
      await this.releaseUnfinished();
    }
    await this.announceUnannounced();
  }

  /** Queued or stale reviews with attempts left, oldest first. */
  private async droppedReviews(): Promise<string[]> {
    const rows = await this.dataSource
      .getRepository(ListingAutoReviewEntity)
      .createQueryBuilder('r')
      .select('r.item_id', 'item_id')
      .where(unfinishedSql('r.'), UNFINISHED_PARAMS)
      .andWhere('r.attempts < :maxAttempts', { maxAttempts: MAX_ATTEMPTS })
      .andWhere(restedSql('r.'), { retryGap: RETRY_DELAY_MS / 1000 })
      .andWhere('r.created_at < now() - make_interval(mins => :minAge)', {
        minAge: SWEEP_MIN_AGE_MINUTES,
      })
      .orderBy('r.created_at', 'ASC')
      .limit(MAX_QUEUED)
      .getRawMany<{ item_id: string }>();
    return rows.map((r) => r.item_id);
  }

  /**
   * Closes unfinished reviews that have used every attempt, as FAILED: stale
   * claims, and any row left queued with no tries left. claim() would never
   * take either again, so without this the listing would wait unseen.
   */
  private async giveUpOnStuck(): Promise<void> {
    await this.dataSource
      .createQueryBuilder()
      .update(ListingAutoReviewEntity)
      .set({
        outcome: AutoReviewOutcome.FAILED,
        error: FAILED_GAVE_UP,
        completed_at: new Date(),
      })
      .where(`attempts >= :maxAttempts AND ${unfinishedSql('')}`, {
        ...UNFINISHED_PARAMS,
        maxAttempts: MAX_ATTEMPTS,
      })
      .execute();
  }

  /**
   * Tells staff about reviews that ended with the listing still in their
   * queue - escalated or failed - when nobody has told them yet.
   */
  private async announceUnannounced(): Promise<void> {
    const rows = await this.dataSource
      .getRepository(ListingAutoReviewEntity)
      .createQueryBuilder('r')
      .innerJoin('r.item', 'i')
      .select('r.item_id', 'id')
      .addSelect('i.user_id', 'user_id')
      .addSelect('i.title', 'title')
      .addSelect('i.moderation_status', 'moderation_status')
      .addSelect('i.moderation_reason', 'moderation_reason')
      .where('r.staff_notified = false')
      .andWhere('r.outcome IN (:...left)', {
        left: [AutoReviewOutcome.ESCALATED, AutoReviewOutcome.FAILED],
      })
      .andWhere('i.is_deleted = false')
      .limit(RELEASE_BATCH)
      .getRawMany<ReviewableItem>();
    await this.notifyStaff(rows.filter(isAwaitingReview));
  }

  /**
   * Reviews one queued listing now and applies the result. Public for tests
   * and for the queue; callers outside this class use takeOver().
   *
   * @returns what happened - QUEUED when the model was busy and the review
   * will be tried again - or null when the listing is not queued or another
   * worker already has it.
   */
  async review(itemId: string): Promise<AutoReviewOutcome | null> {
    const attempt = await this.claim(itemId);
    if (attempt === null) return null;

    const item = await this.dataSource.getRepository(ItemEntity).findOne({
      where: { id: itemId, is_deleted: false },
      relations: ['images', 'category'],
    });
    if (!item || !isAwaitingReview(item)) {
      await this.finish(itemId, AutoReviewOutcome.SKIPPED, {
        error: 'No longer waiting for review',
      });
      return AutoReviewOutcome.SKIPPED;
    }
    if (!this.isActive()) return this.fail(item, FAILED_SWITCHED_OFF);

    let verdict: ReviewVerdict;
    let categories: ReviewCategory[];
    let photoCount: number;
    try {
      categories = await this.liveCategories();
      const images = await this.images.load(photoIdsOf(item));
      photoCount = images.length;
      await this.paceModelCall();
      verdict = await this.reviewer.review({
        title: item.title,
        description: item.description ?? null,
        condition: item.condition,
        is_free: item.is_free,
        category_name: item.category?.name ?? null,
        categories,
        images,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof ReviewerUnavailableError && attempt < MAX_ATTEMPTS) {
        this.logger.warn(
          `Auto-review of listing ${itemId} will be retried (attempt ${attempt} of ${MAX_ATTEMPTS}): ${message}`,
        );
        return this.retryLater(itemId, attempt, message);
      }
      this.logger.warn(`Auto-review of listing ${itemId} failed: ${message}`);
      return this.fail(item, message);
    }

    const decision = decideReview(verdict, {
      minConfidence: this.settings.get('listings.auto_review_min_confidence'),
      categoryIds: new Set(categories.map((c) => c.id)),
      hasCategory: item.category_id != null,
      hasPhotos: photoCount > 0,
    });
    return this.apply(item, verdict, decision);
  }

  /**
   * Queues a review in memory behind any already waiting.
   *
   * @returns false when the memory queue is full; the row then waits in the
   * table for a later sweep.
   */
  private enqueue(itemId: string, delayMs: number): boolean {
    if (this.queued.has(itemId)) return true;
    if (this.queued.size >= MAX_QUEUED) {
      this.logger.warn(`Auto-review queue full; listing ${itemId} waits`);
      return false;
    }
    this.queued.add(itemId);
    setTimeout(() => {
      this.chain = this.chain.then(() => this.runQueued(itemId));
    }, delayMs).unref();
    return true;
  }

  /** One queued review. Never rejects, so the chain behind it keeps going. */
  private async runQueued(itemId: string): Promise<void> {
    let outcome: AutoReviewOutcome | null = null;
    try {
      outcome = await this.review(itemId);
    } catch (error) {
      // Only a database failure lands here. The row stays queued or pending,
      // and the sweep retries it once any claim has gone stale.
      this.logger.error(
        `Auto-review of listing ${itemId} crashed`,
        error instanceof Error ? error.stack : String(error),
      );
    } finally {
      this.queued.delete(itemId);
    }
    // Queued again after the slot is freed, or enqueue() would see it taken.
    // If memory is full, or the process restarts, the sweep picks it up.
    if (outcome === AutoReviewOutcome.QUEUED) {
      this.enqueue(itemId, RETRY_DELAY_MS);
    }
  }

  /** Waits so model calls from this process stay MIN_CALL_INTERVAL_MS apart. */
  private async paceModelCall(): Promise<void> {
    const wait = this.lastCallAt + MIN_CALL_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastCallAt = Date.now();
  }

  /**
   * Takes a queued listing, or retakes one a dead worker left pending. One
   * conditional UPDATE, so two workers cannot both win.
   *
   * @returns which attempt this is, counting from 1, or null when the
   * listing was not there to take.
   */
  private async claim(itemId: string): Promise<number | null> {
    const result = await this.dataSource
      .createQueryBuilder()
      .update(ListingAutoReviewEntity)
      .set({
        outcome: AutoReviewOutcome.PENDING,
        claimed_at: () => 'now()',
        attempts: () => 'attempts + 1',
      })
      .where(
        `item_id = :itemId AND attempts < :maxAttempts AND ${unfinishedSql('')} AND ${restedSql('')}`,
        {
          itemId,
          maxAttempts: MAX_ATTEMPTS,
          retryGap: RETRY_DELAY_MS / 1000,
          ...UNFINISHED_PARAMS,
        },
      )
      .returning(['attempts'])
      .execute();
    const [row] = result.raw as { attempts: number }[];
    return row ? row.attempts : null;
  }

  /**
   * Writes the model's result onto the listing and the review row together,
   * with the listing locked. A listing that has left the review queue since
   * the model started - approved, hidden, edited into another state - is
   * left exactly as it is. So is one whose review staff switched off while
   * the model was thinking: off means off, and it goes to moderators.
   */
  private async apply(
    item: ItemEntity,
    verdict: ReviewVerdict,
    decision: ReviewOutcome,
  ): Promise<AutoReviewOutcome> {
    const result = await this.dataSource.transaction(async (manager) => {
      const current = await manager.getRepository(ItemEntity).findOne({
        where: { id: item.id, is_deleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      const stillWaiting = current != null && isAwaitingReview(current);
      if (stillWaiting && !this.isActive()) {
        await manager.getRepository(ListingAutoReviewEntity).update(
          { item_id: item.id },
          {
            outcome: AutoReviewOutcome.FAILED,
            error: FAILED_SWITCHED_OFF,
            completed_at: new Date(),
          },
        );
        return { outcome: AutoReviewOutcome.FAILED, categorized: false };
      }
      const categorized =
        stillWaiting && decision.assignCategoryId
          ? await this.assignCategory(
              manager,
              item.id,
              decision.assignCategoryId,
            )
          : false;
      const approved =
        stillWaiting && decision.approve
          ? await this.publish(manager, item.id)
          : false;
      const outcome = !stillWaiting
        ? AutoReviewOutcome.SKIPPED
        : approved
          ? AutoReviewOutcome.APPROVED
          : decision.approve
            ? AutoReviewOutcome.SKIPPED
            : AutoReviewOutcome.ESCALATED;
      await manager.getRepository(ListingAutoReviewEntity).update(
        { item_id: item.id },
        {
          outcome,
          decision: verdict.decision,
          confidence: verdict.confidence,
          summary: verdict.summary || null,
          concerns: verdict.concerns,
          suggested_category_id: decision.suggestedCategoryId,
          category_confidence: verdict.category_confidence,
          category_assigned: categorized,
          model: verdict.model,
          error:
            outcome === AutoReviewOutcome.SKIPPED
              ? SKIPPED_CHANGED_FIRST
              : null,
          completed_at: new Date(),
        },
      );
      return { outcome, categorized };
    });

    await this.recordAudit(item.id, verdict, decision, result);
    if (result.outcome === AutoReviewOutcome.APPROVED) {
      void this.notifications.notify(item.user_id, listingApprovedNotice(item));
    } else if (
      result.outcome === AutoReviewOutcome.ESCALATED ||
      result.outcome === AutoReviewOutcome.FAILED
    ) {
      await this.notifyStaff([item]);
    }
    return result.outcome;
  }

  private async recordAudit(
    itemId: string,
    verdict: ReviewVerdict,
    decision: ReviewOutcome,
    result: { outcome: AutoReviewOutcome; categorized: boolean },
  ): Promise<void> {
    const metadata = {
      system: true,
      model: verdict.model,
      confidence: verdict.confidence,
      category_confidence: verdict.category_confidence,
    };
    if (result.categorized) {
      await this.audit.log({
        entityType: AuditEntityType.ITEMS,
        entityId: itemId,
        action: AUTO_CATEGORIZED,
        oldValues: { category_id: null },
        newValues: { category_id: decision.assignCategoryId },
        metadata,
      });
    }
    if (result.outcome === AutoReviewOutcome.APPROVED) {
      await this.audit.log({
        entityType: AuditEntityType.ITEMS,
        entityId: itemId,
        action: AUTO_APPROVED,
        oldValues: { moderation_status: ModerationStatus.HIDDEN },
        newValues: { moderation_status: ModerationStatus.VISIBLE },
        metadata,
      });
    }
  }

  /** Only fills a blank category, so it never overrides the owner or staff. */
  private async assignCategory(
    manager: EntityManager,
    itemId: string,
    categoryId: string,
  ): Promise<boolean> {
    const result = await manager
      .createQueryBuilder()
      .update(ItemEntity)
      .set({ category_id: categoryId })
      .where('id = :itemId AND category_id IS NULL AND is_deleted = false', {
        itemId,
      })
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /**
   * Makes the listing visible. The row is locked and checked by the caller;
   * the same conditions here are a second guard, not the only one.
   */
  private async publish(
    manager: EntityManager,
    itemId: string,
  ): Promise<boolean> {
    const result = await manager
      .createQueryBuilder()
      .update(ItemEntity)
      .set({
        moderation_status: ModerationStatus.VISIBLE,
        moderation_reason: null,
        moderated_by: null,
        moderated_at: new Date(),
      })
      .where(
        'id = :itemId AND moderation_status = :hidden AND moderation_reason = :reason AND is_deleted = false',
        {
          itemId,
          hidden: ModerationStatus.HIDDEN,
          reason: LISTING_REVIEW_REASON,
        },
      )
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /**
   * Puts a claimed review back in the queue, keeping the reason so the back
   * office can show why it is waiting. Staff are not told yet: the listing
   * may still go live on the next try.
   *
   * @returns QUEUED, or null when this worker no longer holds the claim -
   * another took it over as stale - so that worker's result stands.
   */
  private async retryLater(
    itemId: string,
    attempt: number,
    error: string,
  ): Promise<AutoReviewOutcome | null> {
    const result = await this.dataSource
      .getRepository(ListingAutoReviewEntity)
      .update(
        {
          item_id: itemId,
          outcome: AutoReviewOutcome.PENDING,
          attempts: attempt,
        },
        { outcome: AutoReviewOutcome.QUEUED, error },
      );
    if (!result.affected) {
      this.logger.warn(
        `Auto-review of listing ${itemId} lost its claim (attempt ${attempt}) to another worker; leaving it to that one`,
      );
      return null;
    }
    return AutoReviewOutcome.QUEUED;
  }

  /** Records why the review could not run and hands the listing to staff. */
  private async fail(
    item: ReviewableItem,
    error: string,
  ): Promise<AutoReviewOutcome> {
    await this.finish(item.id, AutoReviewOutcome.FAILED, { error });
    await this.notifyStaff([item]);
    return AutoReviewOutcome.FAILED;
  }

  private async finish(
    itemId: string,
    outcome: AutoReviewOutcome,
    details: { error: string },
  ): Promise<void> {
    await this.dataSource
      .getRepository(ListingAutoReviewEntity)
      .update(
        { item_id: itemId },
        { outcome, error: details.error, completed_at: new Date() },
      );
  }

  /**
   * Sends the inbox entry create() would have sent, for each listing staff
   * have not already had one for. Marking and sending are tied to one
   * conditional UPDATE, so a listing is announced once however many paths
   * reach here.
   */
  private async notifyStaff(items: ReviewableItem[]): Promise<void> {
    if (!items.length) return;
    const result = await this.dataSource
      .createQueryBuilder()
      .update(ListingAutoReviewEntity)
      .set({ staff_notified: true })
      .where('item_id IN (:...ids) AND staff_notified = false', {
        ids: items.map((i) => i.id),
      })
      .returning(['item_id'])
      .execute();
    const newlyMarked = new Set(
      (result.raw as { item_id: string }[]).map((r) => r.item_id),
    );
    for (const item of items) {
      if (!newlyMarked.has(item.id)) continue;
      void this.staffInbox.toAllStaff(
        listingAwaitingReviewEntry(item.id, item.title),
        item.user_id,
      );
    }
  }

  /**
   * Queues held listings from the last day that were never handed over:
   * posted while the feature was off, or when the hand-off itself failed.
   * create() told staff about those already, so they start as notified.
   *
   * @returns the adopted listing ids, queued at once by the caller.
   */
  private async adoptUntracked(): Promise<string[]> {
    const rows: { item_id: string }[] = await this.dataSource.query(
      `INSERT INTO listing_auto_reviews (item_id, outcome, staff_notified)
       SELECT i.id, $1, true FROM items i
       WHERE i.moderation_status = $2 AND i.moderation_reason = $3
         AND i.is_deleted = false
         AND i.created_at BETWEEN now() - make_interval(hours => $4)
                              AND now() - make_interval(mins => $5)
         AND NOT EXISTS (SELECT 1 FROM listing_auto_reviews r WHERE r.item_id = i.id)
       ON CONFLICT (item_id) DO NOTHING
       RETURNING item_id`,
      [
        AutoReviewOutcome.QUEUED,
        ModerationStatus.HIDDEN,
        LISTING_REVIEW_REASON,
        SWEEP_LOOKBACK_HOURS,
        SWEEP_MIN_AGE_MINUTES,
      ],
    );
    return rows.map((r) => r.item_id);
  }

  /**
   * While switched off: closes unfinished reviews so they stop waiting on a
   * model that will not come. Listings still held go to moderators (FAILED,
   * staff told if they were not); the rest are SKIPPED.
   */
  private async releaseUnfinished(): Promise<void> {
    const rows = await this.dataSource
      .getRepository(ListingAutoReviewEntity)
      .createQueryBuilder('r')
      .innerJoin('r.item', 'i')
      .select('r.item_id', 'id')
      .addSelect('i.user_id', 'user_id')
      .addSelect('i.title', 'title')
      .addSelect('i.moderation_status', 'moderation_status')
      .addSelect('i.moderation_reason', 'moderation_reason')
      .addSelect('i.is_deleted', 'is_deleted')
      .where(unfinishedSql('r.'), UNFINISHED_PARAMS)
      .limit(RELEASE_BATCH)
      .getRawMany<ReviewableItem & { is_deleted: boolean }>();
    if (!rows.length) return;

    const held = rows.filter((r) => !r.is_deleted && isAwaitingReview(r));
    const heldIds = new Set(held.map((r) => r.id));
    const gone = rows.filter((r) => !heldIds.has(r.id));
    await this.closeUnfinished(
      held,
      AutoReviewOutcome.FAILED,
      FAILED_SWITCHED_OFF,
    );
    await this.closeUnfinished(
      gone,
      AutoReviewOutcome.SKIPPED,
      'No longer waiting for review',
    );
    await this.notifyStaff(held);
  }

  private async closeUnfinished(
    items: ReviewableItem[],
    outcome: AutoReviewOutcome,
    error: string,
  ): Promise<void> {
    if (!items.length) return;
    await this.dataSource
      .createQueryBuilder()
      .update(ListingAutoReviewEntity)
      .set({ outcome, error, completed_at: new Date() })
      .where(`item_id IN (:...ids) AND ${unfinishedSql('')}`, {
        ids: items.map((i) => i.id),
        ...UNFINISHED_PARAMS,
      })
      .execute();
  }

  private async liveCategories(): Promise<ReviewCategory[]> {
    const categories = await this.dataSource
      .getRepository(CategoryEntity)
      .find({ where: { is_active: true, is_deleted: false } });
    const names = new Map(categories.map((c) => [c.id, c.name]));
    return categories.map((c) => ({
      id: c.id,
      name: c.name,
      parent_name: c.parent_category_id
        ? (names.get(c.parent_category_id) ?? null)
        : null,
    }));
  }
}

/** Live photos, the primary one first, then in the owner's order. */
function photoIdsOf(item: ItemEntity): string[] {
  return (item.images ?? [])
    .filter((i) => !i.is_deleted)
    .sort(
      (a, b) =>
        Number(b.is_primary) - Number(a.is_primary) ||
        (a.display_order ?? 0) - (b.display_order ?? 0),
    )
    .map((i) => i.cloudinary_public_id);
}
