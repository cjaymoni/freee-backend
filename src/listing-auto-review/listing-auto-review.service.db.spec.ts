import { join } from 'path';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { CategoryEntity } from '../category/entities/category.entity';
import {
  describeWithDatabase,
  testDatabaseFor,
} from '../common/testing/test-database';
import { FOUNDING_REVIEW_REASON } from '../founding-freer/founding-freer.constants';
import {
  ItemCondition,
  ItemEntity,
  ModerationStatus,
} from '../item/entities/item.entity';
import { LISTING_REVIEW_REASON } from '../item/listing-review';
import { AddListingAutoReviews1807000000000 } from '../migrations/1807000000000-AddListingAutoReviews';
import { NotificationService } from '../notification/notification.service';
import { StaffInboxService } from '../notification/staff-inbox.service';
import type { SettingValues } from '../platform-settings/settings.registry';
import { stubPlatformSettings } from '../platform-settings/testing/stub-platform-settings';
import { UserEntity } from '../user/entities/user.entity';
import {
  AutoReviewOutcome,
  ListingAutoReviewEntity,
} from './entities/listing-auto-review.entity';
import {
  ListingAutoReviewService,
  MAX_ATTEMPTS,
  RETRY_DELAY_MS,
} from './listing-auto-review.service';
import {
  ReviewDecision,
  ReviewInput,
  ReviewVerdict,
  ReviewerUnavailableError,
} from './listing-reviewer';
import { ReviewImageLoader } from './review-image-loader';

/**
 * The hand-off, the claim, the locked apply, the sweep and the migration are
 * SQL whose guarantees only show on real rows. See
 * common/testing/test-database for how to run it.
 */
describeWithDatabase('ListingAutoReviewService on Postgres', () => {
  let ds: DataSource;
  let userId: string;
  let sofasId: string;
  const review = jest.fn<Promise<ReviewVerdict>, [ReviewInput]>();
  const toAllStaff = jest.fn().mockResolvedValue(undefined);

  const service = (settings: Partial<SettingValues> = {}) =>
    new ListingAutoReviewService(
      ds,
      stubPlatformSettings({ 'listings.auto_review': true, ...settings }),
      { isConfigured: () => true, review },
      {
        load: () => Promise.resolve([{ mime_type: 'image/jpeg', data: 'x' }]),
      } as unknown as ReviewImageLoader,
      { log: () => Promise.resolve() } as unknown as AuditService,
      { notify: () => Promise.resolve() } as unknown as NotificationService,
      { toAllStaff } as unknown as StaffInboxService,
    );

  const approval = (): ReviewVerdict => ({
    decision: ReviewDecision.APPROVE,
    confidence: 95,
    concerns: [],
    summary: 'A sofa.',
    category_id: sofasId,
    category_confidence: 95,
    model: 'test-model',
  });

  const listing = async (
    overrides: Partial<ItemEntity> = {},
    minutesAgo = 10,
  ): Promise<ItemEntity> => {
    const saved = await ds.getRepository(ItemEntity).save({
      user_id: userId,
      title: 'Blue sofa',
      condition: ItemCondition.GOOD,
      moderation_status: ModerationStatus.HIDDEN,
      moderation_reason: LISTING_REVIEW_REASON,
      ...overrides,
    });
    await ds.query(
      `UPDATE items SET created_at = now() - make_interval(mins => $2) WHERE id = $1`,
      [saved.id, minutesAgo],
    );
    return saved;
  };

  /** A listing handed over at posting, as create() does. */
  const queuedListing = async (overrides: Partial<ItemEntity> = {}) => {
    const item = await listing(overrides);
    await ds.query(
      `INSERT INTO listing_auto_reviews (item_id, outcome) VALUES ($1, 'queued')`,
      [item.id],
    );
    return item.id;
  };

  /** The service with its in-memory queue replaced by a recorder. */
  const sweeper = (settings: Partial<SettingValues> = {}) => {
    const subject = service(settings);
    const enqueue = jest
      .spyOn(subject as unknown as { enqueue: () => boolean }, 'enqueue')
      .mockReturnValue(true);
    const queued = () =>
      enqueue.mock.calls.map(([id]: unknown[]) => id as string).sort();
    return { subject, queued };
  };

  /** Plays RETRY_DELAY_MS passing since the review was last tried. */
  const waitOutRetryGap = (itemId: string) =>
    ds.query(
      `UPDATE listing_auto_reviews SET claimed_at = claimed_at - make_interval(secs => $2) WHERE item_id = $1`,
      [itemId, RETRY_DELAY_MS / 1000],
    );

  const reviewRow = (itemId: string) =>
    ds.getRepository(ListingAutoReviewEntity).findOneByOrFail({
      item_id: itemId,
    });

  const itemRow = (itemId: string) =>
    ds.getRepository(ItemEntity).findOneByOrFail({ id: itemId });

  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      url: await testDatabaseFor('auto_review'),
      entities: [join(__dirname, '..', '**', '*.entity.ts')],
      synchronize: true,
      dropSchema: true,
      logging: false,
    }).initialize();
    userId = (
      await ds.getRepository(UserEntity).save({ email: 'sam@example.com' })
    ).id;
    sofasId = (
      await ds
        .getRepository(CategoryEntity)
        .save({ name: 'Sofas', slug: 'sofas' })
    ).id;
  });

  afterAll(() => ds?.destroy());

  beforeEach(async () => {
    await ds.query('DELETE FROM listing_auto_reviews');
    await ds.query('DELETE FROM items');
    review.mockReset();
    review.mockResolvedValue(approval());
    toAllStaff.mockClear();
  });

  it('publishes the listing and fills its category', async () => {
    const itemId = await queuedListing();

    expect(await service().review(itemId)).toBe(AutoReviewOutcome.APPROVED);

    expect(await itemRow(itemId)).toMatchObject({
      moderation_status: ModerationStatus.VISIBLE,
      moderation_reason: null,
      category_id: sofasId,
    });
    expect(await reviewRow(itemId)).toMatchObject({
      outcome: AutoReviewOutcome.APPROVED,
      category_assigned: true,
      staff_notified: false,
    });
  });

  it('records the hand-off from create() before any review runs', async () => {
    const item = await listing();

    expect(await service().takeOver(item)).toBe(true);

    expect(await reviewRow(item.id)).toMatchObject({
      outcome: AutoReviewOutcome.QUEUED,
      claimed_at: null,
      staff_notified: false,
    });
  });

  it('lets only one of two simultaneous workers review a listing', async () => {
    const itemId = await queuedListing();

    const outcomes = await Promise.all([
      service().review(itemId),
      service().review(itemId),
    ]);

    expect(outcomes.filter((o) => o === null)).toHaveLength(1);
    expect(review).toHaveBeenCalledTimes(1);
  });

  it('retakes a claim a dead worker left, but not a fresh one', async () => {
    const stale = (await listing()).id;
    const fresh = (await listing()).id;
    await ds.query(
      `INSERT INTO listing_auto_reviews (item_id, outcome, claimed_at)
       VALUES ($1, 'pending', now() - interval '1 hour'),
              ($2, 'pending', now())`,
      [stale, fresh],
    );

    expect(await service().review(stale)).toBe(AutoReviewOutcome.APPROVED);
    expect(await service().review(fresh)).toBeNull();
  });

  it('never reviews a listing twice, nor one never handed over', async () => {
    const itemId = await queuedListing();
    await service().review(itemId);
    const untracked = (await listing()).id;

    expect(await service().review(itemId)).toBeNull();
    expect(await service().review(untracked)).toBeNull();
    expect(review).toHaveBeenCalledTimes(1);
  });

  it('keeps a moderator decision made while the model was thinking, and stays quiet', async () => {
    const itemId = await queuedListing();
    review.mockImplementation(async () => {
      await ds.getRepository(ItemEntity).update(itemId, {
        moderation_status: ModerationStatus.VISIBLE,
        moderation_reason: null,
      });
      return { ...approval(), decision: ReviewDecision.NEEDS_REVIEW };
    });

    expect(await service().review(itemId)).toBe(AutoReviewOutcome.SKIPPED);

    expect(await itemRow(itemId)).toMatchObject({
      moderation_status: ModerationStatus.VISIBLE,
      category_id: null,
    });
    expect(toAllStaff).not.toHaveBeenCalled();
  });

  it('does not replace a category set while the model was thinking', async () => {
    const other = await ds
      .getRepository(CategoryEntity)
      .save({ name: 'Chairs', slug: `chairs-${Date.now()}` });
    const itemId = await queuedListing();
    review.mockImplementation(async () => {
      await ds
        .getRepository(ItemEntity)
        .update(itemId, { category_id: other.id });
      return approval();
    });

    await service().review(itemId);

    expect((await itemRow(itemId)).category_id).toBe(other.id);
    expect((await reviewRow(itemId)).category_assigned).toBe(false);
  });

  it('tells staff about an escalated listing exactly once', async () => {
    const itemId = await queuedListing();
    review.mockResolvedValue({
      ...approval(),
      decision: ReviewDecision.NEEDS_REVIEW,
    });

    expect(await service().review(itemId)).toBe(AutoReviewOutcome.ESCALATED);
    expect(toAllStaff).toHaveBeenCalledTimes(1);
    expect((await reviewRow(itemId)).staff_notified).toBe(true);

    // A later failure path for the same listing must not announce it again.
    await ds.query(
      `UPDATE listing_auto_reviews SET outcome = 'queued' WHERE item_id = $1`,
      [itemId],
    );
    await waitOutRetryGap(itemId);
    review.mockRejectedValue(new Error('429'));
    expect(await service().review(itemId)).toBe(AutoReviewOutcome.FAILED);
    expect(toAllStaff).toHaveBeenCalledTimes(1);
  });

  describe('sweep, switched on', () => {
    it('adopts held listings nobody handed over, as already announced', async () => {
      const posted = await listing();
      await listing({}, 0); // too new: create() is handling it
      await listing({}, 60 * 48); // past the lookback
      await listing({ moderation_reason: FOUNDING_REVIEW_REASON });
      await listing({ moderation_status: ModerationStatus.VISIBLE });
      await listing({ is_deleted: true });

      const { subject, queued } = sweeper();
      await subject.sweep();

      // Queued in the same sweep, not left for the next one.
      expect(queued()).toEqual([posted.id]);
      const rows = await ds.getRepository(ListingAutoReviewEntity).find();
      expect(rows).toEqual([
        expect.objectContaining({
          item_id: posted.id,
          outcome: AutoReviewOutcome.QUEUED,
          staff_notified: true,
        }),
      ]);
    });

    it('queues dropped and stale reviews, but not finished or fresh ones', async () => {
      const dropped = await queuedListing();
      await ds.query(
        `UPDATE listing_auto_reviews SET created_at = now() - interval '10 minutes'`,
      );
      const staleClaim = (await listing()).id;
      const freshClaim = (await listing()).id;
      const done = (await listing()).id;
      await ds.query(
        `INSERT INTO listing_auto_reviews (item_id, outcome, claimed_at, created_at) VALUES
           ($1, 'pending', now() - interval '1 hour', now() - interval '1 hour'),
           ($2, 'pending', now(), now() - interval '1 hour'),
           ($3, 'escalated', now(), now() - interval '1 hour')`,
        [staleClaim, freshClaim, done],
      );
      const justQueued = await queuedListing();

      const { subject, queued } = sweeper();
      await subject.sweep();

      expect(queued()).toEqual([dropped, staleClaim].sort());
      expect(queued()).not.toContain(justQueued);
    });
  });

  describe('giving up and lost notices', () => {
    it(`claims a review at most ${MAX_ATTEMPTS} times`, async () => {
      const itemId = await queuedListing();
      await ds.query(
        `UPDATE listing_auto_reviews SET attempts = $2 WHERE item_id = $1`,
        [itemId, MAX_ATTEMPTS],
      );

      expect(await service().review(itemId)).toBeNull();
      expect(review).not.toHaveBeenCalled();
    });

    it('counts each claim', async () => {
      const itemId = await queuedListing();
      await service().review(itemId);

      expect((await reviewRow(itemId)).attempts).toBe(1);
    });

    it(`retries a busy model, then hands the listing to staff on try ${MAX_ATTEMPTS}`, async () => {
      const itemId = await queuedListing();
      review.mockRejectedValue(
        new ReviewerUnavailableError('Gemini answered 503: busy'),
      );

      // A fresh service per try, as each would be minutes apart, so the
      // in-process call spacing does not slow the test.
      for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
        expect(await service().review(itemId)).toBe(AutoReviewOutcome.QUEUED);
        expect(await reviewRow(itemId)).toMatchObject({
          outcome: AutoReviewOutcome.QUEUED,
          attempts: attempt,
          error: 'Gemini answered 503: busy',
          staff_notified: false,
        });
        await waitOutRetryGap(itemId);
      }
      expect(await service().review(itemId)).toBe(AutoReviewOutcome.FAILED);

      expect(await reviewRow(itemId)).toMatchObject({
        outcome: AutoReviewOutcome.FAILED,
        attempts: MAX_ATTEMPTS,
        staff_notified: true,
      });
      expect((await itemRow(itemId)).moderation_status).toBe(
        ModerationStatus.HIDDEN,
      );
      expect(toAllStaff).toHaveBeenCalledTimes(1);
    });

    /** A queued listing whose first try met a busy model, handed over long ago. */
    const busyOnce = async () => {
      const itemId = await queuedListing();
      await ds.query(
        `UPDATE listing_auto_reviews SET created_at = now() - interval '1 hour' WHERE item_id = $1`,
        [itemId],
      );
      review.mockRejectedValueOnce(
        new ReviewerUnavailableError('Gemini answered 503: busy'),
      );
      expect(await service().review(itemId)).toBe(AutoReviewOutcome.QUEUED);
      return itemId;
    };

    it(`makes every sweep wait ${RETRY_DELAY_MS / 1000}s before retrying a busy model`, async () => {
      const itemId = await busyOnce();

      const early = sweeper();
      await early.subject.sweep();
      expect(early.queued()).toEqual([]);
      expect(await service().review(itemId)).toBeNull();

      await waitOutRetryGap(itemId);
      const later = sweeper();
      await later.subject.sweep();
      expect(later.queued()).toEqual([itemId]);
      expect(await service().review(itemId)).toBe(AutoReviewOutcome.APPROVED);
    });

    it('hands a listing waiting to retry to moderators, once, when switched off', async () => {
      const itemId = await busyOnce();

      const off = sweeper({ 'listings.auto_review': false });
      await off.subject.sweep();
      await off.subject.sweep();

      expect(await reviewRow(itemId)).toMatchObject({
        outcome: AutoReviewOutcome.FAILED,
        staff_notified: true,
      });
      expect(toAllStaff).toHaveBeenCalledTimes(1);
    });

    it('leaves a claim another worker took over alone when the model was busy', async () => {
      const itemId = await queuedListing();
      review.mockImplementationOnce(async () => {
        // Another worker retakes the claim as stale while this call hangs.
        await ds.query(
          `UPDATE listing_auto_reviews SET attempts = attempts + 1, claimed_at = now() WHERE item_id = $1`,
          [itemId],
        );
        throw new ReviewerUnavailableError('Gemini answered 503: busy');
      });

      expect(await service().review(itemId)).toBeNull();

      expect(await reviewRow(itemId)).toMatchObject({
        outcome: AutoReviewOutcome.PENDING,
        attempts: 2,
        error: null,
      });
      expect(toAllStaff).not.toHaveBeenCalled();
    });

    it('gives up on a review left queued with no tries left, and tells staff once', async () => {
      const itemId = await queuedListing();
      await ds.query(
        `UPDATE listing_auto_reviews SET attempts = $2, claimed_at = now() - interval '1 hour' WHERE item_id = $1`,
        [itemId, MAX_ATTEMPTS],
      );

      const { subject } = sweeper();
      await subject.sweep();
      await subject.sweep();

      expect(await reviewRow(itemId)).toMatchObject({
        outcome: AutoReviewOutcome.FAILED,
        staff_notified: true,
      });
      expect(toAllStaff).toHaveBeenCalledTimes(1);
    });

    it('approves on a later try once the model answers, clearing the old error', async () => {
      const itemId = await queuedListing();
      review.mockRejectedValueOnce(
        new ReviewerUnavailableError('Gemini answered 503: busy'),
      );

      await service().review(itemId);
      await waitOutRetryGap(itemId);
      expect(await service().review(itemId)).toBe(AutoReviewOutcome.APPROVED);

      expect(await reviewRow(itemId)).toMatchObject({
        outcome: AutoReviewOutcome.APPROVED,
        attempts: 2,
        error: null,
      });
      expect((await itemRow(itemId)).moderation_status).toBe(
        ModerationStatus.VISIBLE,
      );
    });

    it('gives up on a review that keeps dying, and tells staff once', async () => {
      const exhausted = (await listing()).id;
      const retryable = (await listing()).id;
      await ds.query(
        `INSERT INTO listing_auto_reviews (item_id, outcome, claimed_at, attempts, created_at) VALUES
           ($1, 'pending', now() - interval '1 hour', $3, now() - interval '2 hours'),
           ($2, 'pending', now() - interval '1 hour', 1, now() - interval '2 hours')`,
        [exhausted, retryable, MAX_ATTEMPTS],
      );

      const { subject, queued } = sweeper();
      await subject.sweep();
      await subject.sweep();

      expect(await reviewRow(exhausted)).toMatchObject({
        outcome: AutoReviewOutcome.FAILED,
        staff_notified: true,
      });
      expect(queued()).toEqual([retryable, retryable]);
      expect(toAllStaff).toHaveBeenCalledTimes(1);
      expect(toAllStaff).toHaveBeenCalledWith(
        expect.objectContaining({ link: `/listings/${exhausted}` }),
        userId,
      );
    });

    it('sends a notice lost between saving an outcome and sending it', async () => {
      const lost = (await listing()).id;
      const resolved = (
        await listing({
          moderation_status: ModerationStatus.VISIBLE,
          moderation_reason: null,
        })
      ).id;
      await ds.query(
        `INSERT INTO listing_auto_reviews (item_id, outcome, staff_notified) VALUES
           ($1, 'escalated', false), ($2, 'failed', false)`,
        [lost, resolved],
      );

      await sweeper().subject.sweep();

      expect(toAllStaff).toHaveBeenCalledTimes(1);
      expect(toAllStaff).toHaveBeenCalledWith(
        expect.objectContaining({ link: `/listings/${lost}` }),
        userId,
      );
      expect((await reviewRow(lost)).staff_notified).toBe(true);
    });
  });

  describe('sweep, switched off', () => {
    it('hands unfinished reviews to moderators and tells staff only of new ones', async () => {
      const untold = await queuedListing();
      const told = await queuedListing();
      await ds.query(
        `UPDATE listing_auto_reviews SET staff_notified = true WHERE item_id = $1`,
        [told],
      );
      const approvedMeanwhile = await queuedListing();
      await ds.getRepository(ItemEntity).update(approvedMeanwhile, {
        moderation_status: ModerationStatus.VISIBLE,
        moderation_reason: null,
      });
      const running = (await listing()).id;
      await ds.query(
        `INSERT INTO listing_auto_reviews (item_id, outcome, claimed_at) VALUES ($1, 'pending', now())`,
        [running],
      );

      await service({ 'listings.auto_review': false }).sweep();

      expect((await reviewRow(untold)).outcome).toBe(AutoReviewOutcome.FAILED);
      expect((await reviewRow(told)).outcome).toBe(AutoReviewOutcome.FAILED);
      expect((await reviewRow(approvedMeanwhile)).outcome).toBe(
        AutoReviewOutcome.SKIPPED,
      );
      // A worker may still finish this one; it is left to it.
      expect((await reviewRow(running)).outcome).toBe(
        AutoReviewOutcome.PENDING,
      );
      expect(toAllStaff).toHaveBeenCalledTimes(1);
      expect(toAllStaff).toHaveBeenCalledWith(
        expect.objectContaining({ link: `/listings/${untold}` }),
        userId,
      );
      expect(review).not.toHaveBeenCalled();
    });
  });

  describe('migration', () => {
    const migration = new AddListingAutoReviews1807000000000();

    /** Statements TypeORM would still run to make the table match the entity. */
    const drift = async () =>
      (await ds.driver.createSchemaBuilder().log()).upQueries
        .map((q) => q.query)
        .filter((q) => q.includes('listing_auto_review'));

    it('creates exactly the table the entity describes, and drops it again', async () => {
      const runner = ds.createQueryRunner();
      try {
        await migration.down(runner);
        expect(await runner.hasTable('listing_auto_reviews')).toBe(false);

        await migration.up(runner);
        expect(await drift()).toEqual([]);

        // Safe to run twice, as the IF NOT EXISTS guards promise.
        await migration.up(runner);
        expect(await drift()).toEqual([]);
      } finally {
        await runner.release();
      }
    });
  });
});
