import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { CategoryEntity } from '../category/entities/category.entity';
import { FOUNDING_REVIEW_REASON } from '../founding-freer/founding-freer.constants';
import { ItemEntity, ModerationStatus } from '../item/entities/item.entity';
import { LISTING_REVIEW_REASON } from '../item/listing-review';
import { NotificationService } from '../notification/notification.service';
import { StaffInboxService } from '../notification/staff-inbox.service';
import type { SettingValues } from '../platform-settings/settings.registry';
import { stubPlatformSettings } from '../platform-settings/testing/stub-platform-settings';
import {
  AutoReviewOutcome,
  ListingAutoReviewEntity,
} from './entities/listing-auto-review.entity';
import {
  AUTO_APPROVED,
  AUTO_CATEGORIZED,
  ListingAutoReviewService,
  MAX_QUEUED,
  MAX_ATTEMPTS,
  MIN_CALL_INTERVAL_MS,
  RETRY_DELAY_MS,
  START_DELAY_MS,
} from './listing-auto-review.service';
import {
  ListingReviewer,
  ReviewDecision,
  ReviewInput,
  ReviewVerdict,
  ReviewerUnavailableError,
} from './listing-reviewer';
import { ReviewImageLoader } from './review-image-loader';

const ITEM_ID = 'item-1';
const OWNER_ID = 'owner-1';
const SOFAS = 'cat-sofas';

const heldListing = (overrides: Partial<ItemEntity> = {}) =>
  ({
    id: ITEM_ID,
    user_id: OWNER_ID,
    title: 'Blue sofa',
    description: 'Comfy',
    condition: 'good',
    is_free: true,
    category_id: null,
    category: null,
    is_deleted: false,
    moderation_status: ModerationStatus.HIDDEN,
    moderation_reason: LISTING_REVIEW_REASON,
    images: [
      {
        cloudinary_public_id: 'items/b',
        is_primary: false,
        display_order: 0,
        is_deleted: false,
      },
      {
        cloudinary_public_id: 'items/a',
        is_primary: true,
        display_order: 1,
        is_deleted: false,
      },
      {
        cloudinary_public_id: 'items/gone',
        is_primary: false,
        display_order: 2,
        is_deleted: true,
      },
    ],
    ...overrides,
  }) as unknown as ItemEntity;

const confidentApproval: ReviewVerdict = {
  decision: ReviewDecision.APPROVE,
  confidence: 95,
  concerns: [],
  summary: 'A blue sofa.',
  category_id: SOFAS,
  category_confidence: 95,
  model: 'test-model',
};

interface UpdateCall {
  entity: unknown;
  values: Record<string, unknown>;
  params: Record<string, unknown>;
}

/**
 * The service against an in-memory stand-in for the database.
 *
 * Every conditional UPDATE goes through `createQueryBuilder().update()`, so
 * the stand-in answers those by what is being set: `claimed`, `published`
 * and `categorized` say whether the claim, the publish and the category
 * fill find their row, and `alreadyNotified` lists listings staff have
 * already heard about. Each claim counts up from `priorAttempts`.
 */
function setup(
  options: {
    item?: ItemEntity | null;
    /** What the locked re-read inside the transaction sees. */
    lockedItem?: ItemEntity | null;
    verdict?: ReviewVerdict | Error;
    photos?: number;
    claimed?: boolean;
    /** Claims the listing had before this test's first one. */
    priorAttempts?: number;
    configured?: boolean;
    settings?: Partial<SettingValues>;
    published?: number;
    categorized?: number;
    alreadyNotified?: string[];
    /** What the sweep's row scans return. */
    sweepRows?: Record<string, unknown>[];
    /** What the sweep's scan for unannounced reviews returns. */
    unannouncedRows?: Record<string, unknown>[];
    /** Rows the adoption INSERT ... RETURNING hands back. */
    adoptedIds?: string[];
  } = {},
) {
  const item = options.item === undefined ? heldListing() : options.item;
  const lockedItem =
    options.lockedItem === undefined ? item : options.lockedItem;
  const notified = new Set(options.alreadyNotified ?? []);
  let attempts = options.priorAttempts ?? 0;
  const reviewUpdates: Record<string, unknown>[] = [];
  /** What each plain row update matched on, in step with reviewUpdates. */
  const reviewMatches: Record<string, unknown>[] = [];
  const updates: UpdateCall[] = [];

  const itemRepo = {
    findOne: jest.fn((query: { lock?: unknown }) =>
      Promise.resolve(query.lock ? lockedItem : item),
    ),
  };
  let sweepSql = '';
  const sweepQuery = {
    select: () => sweepQuery,
    addSelect: () => sweepQuery,
    innerJoin: () => sweepQuery,
    where: (sql: string) => {
      sweepSql = sql;
      return sweepQuery;
    },
    andWhere: () => sweepQuery,
    orderBy: () => sweepQuery,
    limit: () => sweepQuery,
    getRawMany: () =>
      Promise.resolve(
        sweepSql.includes('staff_notified')
          ? (options.unannouncedRows ?? [])
          : (options.sweepRows ?? []),
      ),
  };
  const reviewRepo = {
    update: jest.fn(
      (match: Record<string, unknown>, values: Record<string, unknown>) => {
        reviewMatches.push(match);
        reviewUpdates.push(values);
        return Promise.resolve({ affected: 1 });
      },
    ),
    createQueryBuilder: () => sweepQuery,
  };
  const repos = new Map<unknown, unknown>([
    [ItemEntity, itemRepo],
    [
      CategoryEntity,
      {
        find: jest.fn().mockResolvedValue([
          { id: 'cat-furniture', name: 'Furniture', parent_category_id: null },
          { id: SOFAS, name: 'Sofas', parent_category_id: 'cat-furniture' },
        ]),
      },
    ],
    [ListingAutoReviewEntity, reviewRepo],
  ]);

  const answer = ({ entity, values, params }: UpdateCall) => {
    if (entity === ItemEntity) {
      return 'moderation_status' in values
        ? { affected: options.published ?? 1 }
        : { affected: options.categorized ?? 1 };
    }
    if (values.staff_notified) {
      const ids = (params.ids as string[]).filter((id) => !notified.has(id));
      ids.forEach((id) => notified.add(id));
      return { raw: ids.map((item_id) => ({ item_id })) };
    }
    if (values.outcome === AutoReviewOutcome.PENDING) {
      if (options.claimed === false) return { affected: 0, raw: [] };
      attempts += 1;
      return { affected: 1, raw: [{ attempts }] };
    }
    return { affected: 1 };
  };
  const createQueryBuilder = () => {
    const call: UpdateCall = { entity: null, values: {}, params: {} };
    const qb = {
      update: (entity: unknown) => {
        call.entity = entity;
        return qb;
      },
      set: (values: Record<string, unknown>) => {
        call.values = values;
        return qb;
      },
      where: (_: string, params: Record<string, unknown> = {}) => {
        call.params = params;
        return qb;
      },
      returning: () => qb,
      execute: () => {
        updates.push(call);
        return Promise.resolve(answer(call));
      },
    };
    return qb;
  };

  const manager = {
    getRepository: (entity: unknown) => repos.get(entity),
    createQueryBuilder,
  };
  const dataSource = {
    ...manager,
    query: jest.fn((sql: string) =>
      Promise.resolve(
        sql.includes('RETURNING item_id')
          ? (options.adoptedIds ?? []).map((item_id) => ({ item_id }))
          : [],
      ),
    ),
    transaction: (work: (m: typeof manager) => Promise<unknown>) =>
      work(manager),
  };

  const review = jest.fn<Promise<ReviewVerdict>, [ReviewInput]>(() =>
    options.verdict instanceof Error
      ? Promise.reject(options.verdict)
      : Promise.resolve(options.verdict ?? confidentApproval),
  );
  let configured = options.configured ?? true;
  const reviewer: ListingReviewer = {
    isConfigured: () => configured,
    review,
  };
  /** Plays staff removing the key, or switching the feature off, mid-review. */
  const switchOff = () => {
    configured = false;
  };
  const photos = options.photos ?? 1;
  const images = {
    load: jest.fn().mockResolvedValue(
      Array.from({ length: photos }, () => ({
        mime_type: 'image/jpeg',
        data: 'x',
      })),
    ),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const staffInbox = { toAllStaff: jest.fn().mockResolvedValue(undefined) };

  const service = new ListingAutoReviewService(
    dataSource as unknown as DataSource,
    stubPlatformSettings({ 'listings.auto_review': true, ...options.settings }),
    reviewer,
    images as unknown as ReviewImageLoader,
    audit as unknown as AuditService,
    notifications as unknown as NotificationService,
    staffInbox as unknown as StaffInboxService,
  );

  const claims = () =>
    updates.filter((u) => u.values.outcome === AutoReviewOutcome.PENDING);
  const itemWrites = () =>
    updates.filter((u) => u.entity === ItemEntity).map((u) => u.values);
  const closed = (outcome: AutoReviewOutcome) =>
    updates
      .filter((u) => u.values.outcome === outcome && u.params.ids)
      .flatMap((u) => u.params.ids as string[]);

  return {
    service,
    switchOff,
    dataSource,
    review,
    images,
    audit,
    notifications,
    staffInbox,
    reviewUpdates,
    reviewMatches,
    claims,
    itemWrites,
    closed,
  };
}

describe('ListingAutoReviewService.review', () => {
  it('publishes a clear listing, fills its category and tells the owner', async () => {
    const t = setup();

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.APPROVED);

    expect(t.itemWrites()).toEqual([
      { category_id: SOFAS },
      expect.objectContaining({
        moderation_status: ModerationStatus.VISIBLE,
        moderation_reason: null,
      }),
    ]);
    expect(t.reviewUpdates[0]).toMatchObject({
      outcome: AutoReviewOutcome.APPROVED,
      confidence: 95,
      suggested_category_id: SOFAS,
      category_assigned: true,
      model: 'test-model',
    });
    expect(
      t.audit.log.mock.calls.map(([e]: [{ action: string }]) => e.action),
    ).toEqual([AUTO_CATEGORIZED, AUTO_APPROVED]);
    expect(t.notifications.notify).toHaveBeenCalledWith(
      OWNER_ID,
      expect.objectContaining({ title: 'Your listing was approved' }),
    );
    expect(t.staffInbox.toAllStaff).not.toHaveBeenCalled();
  });

  it('shows the model the live photos, primary first, and the category tree', async () => {
    const t = setup();
    await t.service.review(ITEM_ID);

    expect(t.images.load).toHaveBeenCalledWith(['items/a', 'items/b']);
    expect(t.review).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Blue sofa',
        category_name: null,
        categories: [
          { id: 'cat-furniture', name: 'Furniture', parent_name: null },
          { id: SOFAS, name: 'Sofas', parent_name: 'Furniture' },
        ],
      }),
    );
  });

  it('hands an unsure listing to moderators with the notes, still filling the category', async () => {
    const t = setup({
      verdict: {
        ...confidentApproval,
        decision: ReviewDecision.NEEDS_REVIEW,
        concerns: ['Looks like a business advert'],
      },
    });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.ESCALATED);

    expect(t.itemWrites()).toEqual([{ category_id: SOFAS }]);
    expect(t.reviewUpdates[0]).toMatchObject({
      outcome: AutoReviewOutcome.ESCALATED,
      concerns: ['Looks like a business advert'],
    });
    expect(t.staffInbox.toAllStaff).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'listing_awaiting_review' }),
      OWNER_ID,
    );
    expect(t.notifications.notify).not.toHaveBeenCalled();
  });

  it('does not tell staff again about a listing they already heard of', async () => {
    const t = setup({
      verdict: { ...confidentApproval, decision: ReviewDecision.NEEDS_REVIEW },
      alreadyNotified: [ITEM_ID],
    });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.ESCALATED);
    expect(t.staffInbox.toAllStaff).not.toHaveBeenCalled();
  });

  it('respects the confidence staff set', async () => {
    const t = setup({
      settings: { 'listings.auto_review_min_confidence': 99 },
    });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.ESCALATED);
    expect(t.itemWrites()).toEqual([]);
  });

  it('leaves a listing without photos to a moderator', async () => {
    const t = setup({ photos: 0 });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.ESCALATED);
    expect(t.itemWrites()).toEqual([{ category_id: SOFAS }]);
  });

  it('leaves the listing exactly as a moderator left it mid-review, and stays quiet', async () => {
    const t = setup({
      verdict: { ...confidentApproval, decision: ReviewDecision.NEEDS_REVIEW },
      lockedItem: heldListing({ moderation_status: ModerationStatus.VISIBLE }),
    });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.SKIPPED);

    expect(t.itemWrites()).toEqual([]);
    expect(t.reviewUpdates[0]).toMatchObject({
      outcome: AutoReviewOutcome.SKIPPED,
      category_assigned: false,
      error: 'A moderator or the owner changed it first',
    });
    expect(t.staffInbox.toAllStaff).not.toHaveBeenCalled();
    expect(t.notifications.notify).not.toHaveBeenCalled();
    expect(t.audit.log).not.toHaveBeenCalled();
  });

  it('treats a listing deleted mid-review the same way', async () => {
    const t = setup({ lockedItem: null });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.SKIPPED);
    expect(t.itemWrites()).toEqual([]);
  });

  it('applies nothing when the feature is switched off while the model is thinking', async () => {
    const t = setup();
    t.review.mockImplementation(() => {
      t.switchOff();
      return Promise.resolve(confidentApproval);
    });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.FAILED);

    expect(t.itemWrites()).toEqual([]);
    expect(t.reviewUpdates[0]).toMatchObject({
      outcome: AutoReviewOutcome.FAILED,
      error: 'Automatic review was switched off before it ran',
    });
    expect(t.notifications.notify).not.toHaveBeenCalled();
    expect(t.audit.log).not.toHaveBeenCalled();
    expect(t.staffInbox.toAllStaff).toHaveBeenCalledTimes(1);
  });

  it('does not record a category it did not get to set', async () => {
    const t = setup({ categorized: 0 });
    await t.service.review(ITEM_ID);

    expect(t.reviewUpdates[0]).toMatchObject({ category_assigned: false });
    expect(t.audit.log).toHaveBeenCalledTimes(1);
  });

  it('sends the listing to moderators when the model fails', async () => {
    const t = setup({ verdict: new Error('Gemini answered 400: bad request') });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.FAILED);

    expect(t.reviewUpdates[0]).toMatchObject({
      outcome: AutoReviewOutcome.FAILED,
      error: 'Gemini answered 400: bad request',
    });
    expect(t.itemWrites()).toEqual([]);
    expect(t.staffInbox.toAllStaff).toHaveBeenCalledTimes(1);
  });

  it('queues the listing again, quietly, when the model is busy', async () => {
    const t = setup({
      verdict: new ReviewerUnavailableError('Gemini answered 503: busy'),
    });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.QUEUED);

    expect(t.reviewUpdates).toEqual([
      { outcome: AutoReviewOutcome.QUEUED, error: 'Gemini answered 503: busy' },
    ]);
    // Only the claim this worker holds: still pending, on this attempt.
    expect(t.reviewMatches).toEqual([
      { item_id: ITEM_ID, outcome: AutoReviewOutcome.PENDING, attempts: 1 },
    ]);
    expect(t.itemWrites()).toEqual([]);
    expect(t.staffInbox.toAllStaff).not.toHaveBeenCalled();
  });

  it(`sends the listing to moderators when the model is still busy on try ${MAX_ATTEMPTS}`, async () => {
    const t = setup({
      verdict: new ReviewerUnavailableError('Gemini answered 503: busy'),
      priorAttempts: MAX_ATTEMPTS - 1,
    });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.FAILED);

    expect(t.reviewUpdates[0]).toMatchObject({
      outcome: AutoReviewOutcome.FAILED,
      error: 'Gemini answered 503: busy',
    });
    expect(t.staffInbox.toAllStaff).toHaveBeenCalledTimes(1);
  });

  it('sends the listing to moderators when a photo cannot be loaded', async () => {
    const t = setup();
    t.images.load.mockRejectedValue(new Error('Photo items/a answered 404'));

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.FAILED);
    expect(t.review).not.toHaveBeenCalled();
    expect(t.staffInbox.toAllStaff).toHaveBeenCalledTimes(1);
  });

  it('sends the listing to moderators when the feature was switched off meanwhile', async () => {
    const t = setup({ settings: { 'listings.auto_review': false } });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.FAILED);
    expect(t.review).not.toHaveBeenCalled();
    expect(t.staffInbox.toAllStaff).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'already approved',
      heldListing({ moderation_status: ModerationStatus.VISIBLE }),
    ],
    [
      'held for launch',
      heldListing({ moderation_reason: FOUNDING_REVIEW_REASON }),
    ],
    ['deleted', null],
  ])('skips a listing that is %s', async (_, item) => {
    const t = setup({ item });

    expect(await t.service.review(ITEM_ID)).toBe(AutoReviewOutcome.SKIPPED);
    expect(t.review).not.toHaveBeenCalled();
    expect(t.staffInbox.toAllStaff).not.toHaveBeenCalled();
  });

  it('does nothing when the listing is not queued or another worker has it', async () => {
    const t = setup({ claimed: false });

    expect(await t.service.review(ITEM_ID)).toBeNull();
    expect(t.review).not.toHaveBeenCalled();
    expect(t.reviewUpdates).toEqual([]);
  });
});

describe('ListingAutoReviewService queue', () => {
  let logError: jest.SpyInstance;
  let logWarn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    logWarn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const listingNo = (n: number) => heldListing({ id: `item-${n}` });

  it('records the hand-off at once and reviews after the start delay', async () => {
    const t = setup();

    expect(await t.service.takeOver(heldListing())).toBe(true);
    expect(t.dataSource.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO listing_auto_reviews'),
      [ITEM_ID, AutoReviewOutcome.QUEUED],
    );

    await jest.advanceTimersByTimeAsync(START_DELAY_MS - 1);
    expect(t.review).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(t.review).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['switched off', { settings: { 'listings.auto_review': false } }],
    ['without an API key', { configured: false }],
  ])('declines when %s, so create() tells staff', async (_, options) => {
    const t = setup(options);

    expect(await t.service.takeOver(heldListing())).toBe(false);
    expect(t.dataSource.query).not.toHaveBeenCalled();
  });

  it.each([
    [
      'held for launch',
      heldListing({ moderation_reason: FOUNDING_REVIEW_REASON }),
    ],
    [
      'already live',
      heldListing({ moderation_status: ModerationStatus.VISIBLE }),
    ],
  ])('declines a listing %s', async (_, item) => {
    expect(await setup().service.takeOver(item)).toBe(false);
  });

  it('declines, so create() tells staff, when the hand-off cannot be saved', async () => {
    const t = setup();
    t.dataSource.query.mockRejectedValueOnce(new Error('database is down'));

    expect(await t.service.takeOver(heldListing())).toBe(false);
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining(ITEM_ID),
      expect.anything(),
    );
  });

  it('queues the same listing once', async () => {
    const t = setup();
    await t.service.takeOver(heldListing());
    await t.service.takeOver(heldListing());

    await jest.runAllTimersAsync();

    expect(t.claims()).toHaveLength(1);
  });

  it(`tells staff straight away about listings past the ${MAX_QUEUED}-listing queue`, async () => {
    const t = setup();
    for (let n = 0; n < MAX_QUEUED; n++) {
      expect(await t.service.takeOver(listingNo(n))).toBe(true);
    }
    expect(t.staffInbox.toAllStaff).not.toHaveBeenCalled();

    expect(await t.service.takeOver(listingNo(MAX_QUEUED))).toBe(true);

    expect(t.staffInbox.toAllStaff).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('queue full'));
  });

  it('still answers true, and logs, when the queue-full notice cannot be saved', async () => {
    const t = setup();
    for (let n = 0; n < MAX_QUEUED; n++) {
      await t.service.takeOver(listingNo(n));
    }
    jest
      .spyOn(t.dataSource, 'createQueryBuilder')
      .mockImplementationOnce(() => {
        throw new Error('database is down');
      });

    await expect(t.service.takeOver(listingNo(MAX_QUEUED))).resolves.toBe(true);
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining(`item-${MAX_QUEUED}`),
      expect.anything(),
    );
  });

  it(`keeps model calls ${MIN_CALL_INTERVAL_MS / 1000}s apart`, async () => {
    const t = setup();
    const calledAt: number[] = [];
    t.review.mockImplementation(() => {
      calledAt.push(Date.now());
      return Promise.resolve(confidentApproval);
    });

    await t.service.takeOver(listingNo(1));
    await t.service.takeOver(listingNo(2));
    await jest.runAllTimersAsync();

    expect(calledAt).toHaveLength(2);
    expect(calledAt[1] - calledAt[0]).toBeGreaterThanOrEqual(
      MIN_CALL_INTERVAL_MS,
    );
  });

  it('does not make a skipped listing wait out the spacing', async () => {
    const t = setup({ claimed: false });
    await t.service.takeOver(listingNo(1));
    await t.service.takeOver(listingNo(2));

    await jest.advanceTimersByTimeAsync(START_DELAY_MS);

    expect(t.claims()).toHaveLength(2);
  });

  it(`asks a busy model again after ${RETRY_DELAY_MS / 1000}s and applies the answer`, async () => {
    const t = setup();
    t.review.mockRejectedValueOnce(
      new ReviewerUnavailableError('Gemini answered 503: busy'),
    );

    await t.service.takeOver(heldListing());
    await jest.advanceTimersByTimeAsync(START_DELAY_MS);
    expect(t.review).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
    expect(t.review).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(MIN_CALL_INTERVAL_MS);

    expect(t.review).toHaveBeenCalledTimes(2);
    expect(t.claims()).toHaveLength(2);
    expect(t.itemWrites()).toContainEqual(
      expect.objectContaining({ moderation_status: ModerationStatus.VISIBLE }),
    );
    expect(t.staffInbox.toAllStaff).not.toHaveBeenCalled();
  });

  it(`stops asking a busy model after ${MAX_ATTEMPTS} tries and tells staff once`, async () => {
    const t = setup({
      verdict: new ReviewerUnavailableError('Gemini answered 503: busy'),
    });

    await t.service.takeOver(heldListing());
    await jest.runAllTimersAsync();

    expect(t.review).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(t.reviewUpdates.at(-1)).toMatchObject({
      outcome: AutoReviewOutcome.FAILED,
    });
    expect(t.staffInbox.toAllStaff).toHaveBeenCalledTimes(1);
  });

  it('logs a database failure, lets nothing escape, and frees the listing to be queued again', async () => {
    const t = setup();
    const repo = t.dataSource.getRepository(ItemEntity) as {
      findOne: jest.Mock;
    };
    repo.findOne.mockRejectedValueOnce(new Error('connection reset'));

    await t.service.takeOver(heldListing());
    await jest.runAllTimersAsync();
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('crashed'),
      expect.anything(),
    );

    await t.service.takeOver(heldListing());
    await jest.runAllTimersAsync();
    expect(t.review).toHaveBeenCalledTimes(1);
  });
});

describe('ListingAutoReviewService.sweep', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('takes up untracked listings and reviews what is left queued', async () => {
    const t = setup({ sweepRows: [{ item_id: ITEM_ID }] });

    await t.service.sweep();
    await jest.runAllTimersAsync();

    expect(t.dataSource.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT i.id, $1, true FROM items i'),
      expect.arrayContaining([AutoReviewOutcome.QUEUED]),
    );
    expect(t.review).toHaveBeenCalledTimes(1);
  });

  it('queues adopted listings in the same sweep', async () => {
    const t = setup({ adoptedIds: [ITEM_ID] });

    await t.service.sweep();
    await jest.runAllTimersAsync();

    expect(t.review).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['switched on', {}],
    ['switched off', { settings: { 'listings.auto_review': false } }],
  ])(
    'when %s, tells staff about finished reviews they never heard of',
    async (_, options) => {
      const t = setup({
        ...options,
        unannouncedRows: [
          heldRow('item-lost-notice'),
          {
            ...heldRow('item-approved-since'),
            moderation_status: ModerationStatus.VISIBLE,
          },
        ],
      });

      await t.service.sweep();

      expect(t.staffInbox.toAllStaff).toHaveBeenCalledTimes(1);
      expect(t.staffInbox.toAllStaff).toHaveBeenCalledWith(
        expect.objectContaining({ link: '/listings/item-lost-notice' }),
        OWNER_ID,
      );
    },
  );

  it('when switched off, hands unfinished reviews back and tells staff once', async () => {
    const t = setup({
      settings: { 'listings.auto_review': false },
      alreadyNotified: ['item-told'],
      sweepRows: [
        { ...heldRow('item-untold') },
        { ...heldRow('item-told') },
        {
          ...heldRow('item-approved'),
          moderation_status: ModerationStatus.VISIBLE,
        },
        { ...heldRow('item-deleted'), is_deleted: true },
      ],
    });

    await t.service.sweep();

    expect(t.dataSource.query).not.toHaveBeenCalled();
    expect(t.review).not.toHaveBeenCalled();
    expect(t.closed(AutoReviewOutcome.FAILED)).toEqual([
      'item-untold',
      'item-told',
    ]);
    expect(t.closed(AutoReviewOutcome.SKIPPED)).toEqual([
      'item-approved',
      'item-deleted',
    ]);
    expect(t.staffInbox.toAllStaff).toHaveBeenCalledTimes(1);
    expect(t.staffInbox.toAllStaff).toHaveBeenCalledWith(
      expect.objectContaining({ link: '/listings/item-untold' }),
      OWNER_ID,
    );
  });

  it('when switched off with nothing unfinished, writes nothing', async () => {
    const t = setup({ settings: { 'listings.auto_review': false } });

    await t.service.sweep();

    expect(t.closed(AutoReviewOutcome.FAILED)).toEqual([]);
    expect(t.staffInbox.toAllStaff).not.toHaveBeenCalled();
  });
});

function heldRow(id: string) {
  return {
    id,
    user_id: OWNER_ID,
    title: 'Blue sofa',
    moderation_status: ModerationStatus.HIDDEN,
    moderation_reason: LISTING_REVIEW_REASON,
    is_deleted: false,
  };
}
