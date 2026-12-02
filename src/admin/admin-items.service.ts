import { NotificationService } from '../notification/notification.service';
import {
  listingApprovedNotice,
  listingEditedNotice,
  listingHiddenNotice,
  listingRestoredNotice,
} from '../notification/notices';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ItemService } from '../item/item.service';
import { AdminUpdateItemDto } from './dto/admin-update-item.dto';
import type { Request } from 'express';
import { Brackets, DataSource, SelectQueryBuilder } from 'typeorm';
import { ItemEntity, ModerationStatus } from '../item/entities/item.entity';
import {
  ItemRequestEntity,
  RequestStatus,
} from '../item-request/entities/item-request.entity';
import { ReportedItem } from '../moderation/entities/reported-item.entity';
import { AuditEntityType } from '../audit/audit.constants';
import { AppError } from '../common/app-error';
import { ServiceResponseDto } from '../common/service-response.dto';
import { escapeLike } from '../common/text-fold';
import { AdminAuditService, StaffActor } from './admin-audit.service';
import {
  AdminItem,
  toAdminAutoReview,
  toAdminItem,
  toUserRef,
} from './admin-views';
import { ListingAutoReviewEntity } from '../listing-auto-review/entities/listing-auto-review.entity';
import { AdminItemQueryDto } from './dto/admin-query.dto';
import { REVIEW_REASONS } from '../item/listing-review';

export const ITEM_HIDDEN = 'hidden';
export const ITEM_FLAGGED = 'flagged';
export const ITEM_RESTORED = 'restored';
export const ITEM_EDITED = 'edited';

/** Which moderation states each action may start from. */
const TRANSITIONS: Record<
  typeof ITEM_HIDDEN | typeof ITEM_FLAGGED | typeof ITEM_RESTORED,
  { from: ModerationStatus[]; to: ModerationStatus }
> = {
  [ITEM_HIDDEN]: {
    from: [ModerationStatus.VISIBLE, ModerationStatus.FLAGGED],
    to: ModerationStatus.HIDDEN,
  },
  [ITEM_FLAGGED]: {
    from: [ModerationStatus.VISIBLE],
    to: ModerationStatus.FLAGGED,
  },
  [ITEM_RESTORED]: {
    from: [ModerationStatus.HIDDEN, ModerationStatus.FLAGGED],
    to: ModerationStatus.VISIBLE,
  },
};

@Injectable()
export class AdminItemsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly adminAudit: AdminAuditService,
    private readonly notifications: NotificationService,
    private readonly itemService: ItemService,
  ) {}

  async list(
    query: AdminItemQueryDto,
  ): Promise<ServiceResponseDto<AdminItem[]>> {
    const { page = 1, limit = 20 } = query;
    const qb = this.baseQuery();

    if (!query.include_deleted) qb.andWhere('item.is_deleted = false');

    const search = query.search?.trim();
    if (search) {
      qb.andWhere(
        new Brackets((w) =>
          w
            .where('item.title ILIKE :search')
            .orWhere('item.description ILIKE :search'),
        ),
        { search: `%${escapeLike(search)}%` },
      );
    }
    if (query.user_id) {
      qb.andWhere('item.user_id = :userId', { userId: query.user_id });
    }
    if (query.category_id) {
      // A top-level category also matches its subcategories.
      qb.andWhere(
        '(category.id = :categoryId OR category.parent_category_id = :categoryId)',
        { categoryId: query.category_id },
      );
    }
    if (query.status) {
      qb.andWhere('item.status = :status', { status: query.status });
    }
    if (query.moderation_status) {
      qb.andWhere('item.moderation_status = :moderation', {
        moderation: query.moderation_status,
      });
    }
    if (query.awaiting_review !== undefined) {
      const awaiting =
        "(item.moderation_status = 'hidden' AND item.moderation_reason IN (:...reviewReasons))";
      qb.andWhere(query.awaiting_review ? awaiting : `NOT ${awaiting}`, {
        reviewReasons: REVIEW_REASONS,
      });
    }
    if (query.city) {
      qb.andWhere('location.city ILIKE :city', {
        city: escapeLike(query.city.trim()),
      });
    }
    if (query.area) {
      qb.andWhere('location.area ILIKE :area', {
        area: escapeLike(query.area.trim()),
      });
    }
    if (query.created_from) {
      qb.andWhere('item.created_at >= :from', {
        from: new Date(query.created_from),
      });
    }
    if (query.created_to) {
      qb.andWhere('item.created_at < :to', { to: new Date(query.created_to) });
    }
    if (query.has_requests !== undefined) {
      const exists =
        'EXISTS (SELECT 1 FROM item_requests ir WHERE ir.item_id = item.id)';
      qb.andWhere(query.has_requests ? exists : `NOT ${exists}`);
    }

    // skip/take rather than offset/limit: TypeORM then pages on distinct
    // listings, which the images join would otherwise multiply.
    const [rows, total] = await qb
      .orderBy('item.created_at', query.order ?? 'DESC')
      .addOrderBy('item.id', query.order ?? 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    const counts = await this.requestCounts(rows.map((r) => r.id));
    return {
      message: 'Listings retrieved successfully',
      data: rows.map((r) => toAdminItem(r, counts.get(r.id))),
      total,
      page,
      limit,
      state: true,
      statusCode: 200,
    };
  }

  /** The listing, removed or not, with its requests in the order they came in. */
  async detail(itemId: string) {
    const item = await this.baseQuery()
      .where('item.id = :itemId', { itemId })
      .getOne();
    if (!item) throw new AppError(new NotFoundException('Listing not found'));

    const [requests, reports, autoReview] = await Promise.all([
      this.dataSource.getRepository(ItemRequestEntity).find({
        where: { item_id: itemId },
        relations: ['requester'],
        order: { created_at: 'ASC' },
      }),
      this.dataSource.getRepository(ReportedItem).find({
        where: { itemId },
        relations: ['reporter'],
        order: { createdAt: 'DESC' },
      }),
      this.dataSource.getRepository(ListingAutoReviewEntity).findOne({
        where: { item_id: itemId },
        relations: ['suggested_category'],
      }),
    ]);
    const counts = await this.requestCounts([itemId]);

    return {
      message: 'Listing retrieved successfully',
      data: {
        ...toAdminItem(item, counts.get(itemId)),
        auto_review: toAdminAutoReview(autoReview),
        requests: requests.map((r, i) => ({
          id: r.id,
          position: i + 1,
          status: r.status,
          // The sharer confirming a request is what selects its requester.
          is_selected: [
            RequestStatus.CONFIRMED,
            RequestStatus.COMPLETED,
          ].includes(r.status),
          requester: toUserRef(r.requester),
          pickup_date: r.pickup_date,
          is_picked_up: r.is_picked_up,
          picked_up_at: r.picked_up_at,
          cancelled_at: r.cancelled_at,
          cancellation_reason: r.cancellation_reason,
          created_at: r.created_at,
        })),
        reports: reports.map((r) => ({
          id: r.id,
          reason: r.reason,
          status: r.status,
          priority: r.priority,
          reporter: toUserRef(r.reporter),
          created_at: r.createdAt,
        })),
      },
      state: true,
      statusCode: 200,
    };
  }

  /**
   * Edit someone else's listing (admin). Goes through the same rules as the
   * owner's edit; the audit log keeps what changed, and the owner is told.
   */
  async edit(
    actor: StaffActor,
    itemId: string,
    dto: AdminUpdateItemDto,
    request?: Request,
  ) {
    const { reason, ...changes } = dto;
    const fields = Object.fromEntries(
      Object.entries(changes).filter(([, v]) => v !== undefined),
    ) as Omit<AdminUpdateItemDto, 'reason'>;
    if (!Object.keys(fields).length) {
      throw new AppError(new BadRequestException('Nothing to change'));
    }

    const before = await this.dataSource
      .getRepository(ItemEntity)
      .findOne({ where: { id: itemId, is_deleted: false } });
    if (!before) throw new AppError(new NotFoundException('Listing not found'));

    await this.itemService.update(actor.userId, itemId, fields, undefined, {
      asAdmin: true,
    });

    const { remove_image_ids, ...edited } = fields;
    const old = before as unknown as Record<string, unknown>;
    await this.adminAudit.record({
      actor,
      entityType: AuditEntityType.ITEMS,
      entityId: itemId,
      action: ITEM_EDITED,
      oldValues: Object.fromEntries(
        Object.keys(edited).map((key) => [key, old[key]]),
      ),
      newValues: {
        ...edited,
        ...(remove_image_ids?.length && {
          removed_image_ids: remove_image_ids,
        }),
      },
      reason,
      request,
    });
    void this.notifications.notify(
      before.user_id,
      listingEditedNotice(before, reason),
    );

    return this.detail(itemId);
  }

  hide(actor: StaffActor, itemId: string, reason: string, request?: Request) {
    return this.moderate(actor, itemId, ITEM_HIDDEN, reason, request);
  }

  flag(actor: StaffActor, itemId: string, reason: string, request?: Request) {
    return this.moderate(actor, itemId, ITEM_FLAGGED, reason, request);
  }

  restore(
    actor: StaffActor,
    itemId: string,
    reason?: string,
    request?: Request,
  ) {
    return this.moderate(actor, itemId, ITEM_RESTORED, reason, request);
  }

  private async moderate(
    actor: StaffActor,
    itemId: string,
    action: keyof typeof TRANSITIONS,
    reason: string | undefined,
    request?: Request,
  ) {
    const repo = this.dataSource.getRepository(ItemEntity);
    const item = await repo.findOne({
      where: { id: itemId, is_deleted: false },
    });
    if (!item) throw new AppError(new NotFoundException('Listing not found'));

    const { from, to } = TRANSITIONS[action];
    if (!from.includes(item.moderation_status)) {
      throw new AppError(
        new ConflictException(
          `A ${item.moderation_status} listing cannot be ${action}`,
        ),
      );
    }

    // Written only if the listing is still in the state just checked, so a
    // second moderator, or the automatic review, acting in between is not
    // silently overwritten and the owner is not told twice.
    const moderatedAt = new Date();
    const { affected } = await repo.update(
      {
        id: itemId,
        is_deleted: false,
        moderation_status: item.moderation_status,
      },
      {
        moderation_status: to,
        moderation_reason:
          to === ModerationStatus.VISIBLE ? null : (reason ?? null),
        moderated_by: actor.userId,
        moderated_at: moderatedAt,
      },
    );
    if (!affected) {
      throw new AppError(
        new ConflictException(
          'This listing changed while you were looking at it. Reload and try again.',
        ),
      );
    }

    await this.adminAudit.record({
      actor,
      entityType: AuditEntityType.ITEMS,
      entityId: itemId,
      action,
      oldValues: { moderation_status: item.moderation_status },
      newValues: { moderation_status: to },
      reason,
      request,
    });

    // The owner hears when their listing leaves the app or comes back to
    // it. A flag is internal, so flagging, or clearing a flag, stays quiet.
    if (to === ModerationStatus.HIDDEN) {
      void this.notifications.notify(
        item.user_id,
        listingHiddenNotice(item, reason),
      );
    } else if (item.moderation_status === ModerationStatus.HIDDEN) {
      void this.notifications.notify(
        item.user_id,
        REVIEW_REASONS.includes(item.moderation_reason ?? '')
          ? listingApprovedNotice(item)
          : listingRestoredNotice(item),
      );
    }

    return this.detail(itemId);
  }

  private baseQuery(): SelectQueryBuilder<ItemEntity> {
    return this.dataSource
      .getRepository(ItemEntity)
      .createQueryBuilder('item')
      .leftJoinAndSelect('item.user', 'user')
      .leftJoinAndSelect('item.category', 'category')
      .leftJoinAndSelect('item.location', 'location')
      .leftJoinAndSelect('item.images', 'images');
  }

  private async requestCounts(itemIds: string[]) {
    const counts = new Map<
      string,
      { requests: number; pending_requests: number }
    >();
    if (!itemIds.length) return counts;
    const rows = await this.dataSource
      .getRepository(ItemRequestEntity)
      .createQueryBuilder('r')
      .select('r.item_id', 'item_id')
      .addSelect('COUNT(*)', 'requests')
      .addSelect(
        `COUNT(*) FILTER (WHERE r.status = '${RequestStatus.PENDING}')`,
        'pending_requests',
      )
      .where('r.item_id IN (:...itemIds)', { itemIds })
      .groupBy('r.item_id')
      .getRawMany<{
        item_id: string;
        requests: string;
        pending_requests: string;
      }>();
    for (const row of rows) {
      counts.set(row.item_id, {
        requests: Number(row.requests),
        pending_requests: Number(row.pending_requests),
      });
    }
    return counts;
  }
}
