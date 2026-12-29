import { FindOperator, FindOptionsWhere, In } from 'typeorm';
import {
  ItemRequestEntity,
  RequestStatus,
} from './entities/item-request.entity';

/** Statuses that always count: the request is live or went through. */
const ALWAYS_COUNTED = [
  RequestStatus.PENDING,
  RequestStatus.CONFIRMED,
  RequestStatus.COMPLETED,
];

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * The requests that count towards a requester's time-window caps: live and
 * completed ones, and ones the requester cancelled themselves, so asking and
 * cancelling cannot get around a cap.
 *
 * A request someone else closed does not count - the owner declined it,
 * another requester collected the item, or the item or the owner's account
 * was deleted - and neither does one that expired. The requester did nothing
 * to spend it, and with a cap of one a month, counting it would lock them out
 * for a month over someone else's decision.
 *
 * @param requesterId whose requests to count.
 * @param window the created_at condition, e.g. withinLastMonths(2).
 * @returns a where clause (an OR of its entries) for ItemRequestEntity.
 */
export function requestsCountedTowardCaps(
  requesterId: string,
  window: FindOperator<Date>,
): FindOptionsWhere<ItemRequestEntity>[] {
  return [
    {
      requester_id: requesterId,
      created_at: window,
      status: In(ALWAYS_COUNTED),
    },
    {
      requester_id: requesterId,
      created_at: window,
      status: RequestStatus.CANCELLED,
      cancelled_by: requesterId,
    },
  ];
}

/**
 * Adds calendar months in UTC the way Postgres adds a month interval: the
 * day is clamped to the end of a shorter month (31 Jan + 1 month = 28 or
 * 29 Feb), where Date#setUTCMonth would roll over into March.
 *
 * @param date the starting moment.
 * @param months whole months to add; may be negative.
 */
export function addCalendarMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

/**
 * The first whole UTC day on which a request will be accepted again, given
 * the moment the blocking request leaves the window.
 *
 * A slot frees at the exact time of day the old request was made, so a date
 * alone would be wrong for the earlier part of that day. Rounding up to the
 * next midnight makes "you can ask again on <day>" true all day.
 *
 * @param freesAt when the oldest counted request leaves the window.
 */
export function firstDayAllowedAgain(freesAt: Date): Date {
  const startOfDay = Date.UTC(
    freesAt.getUTCFullYear(),
    freesAt.getUTCMonth(),
    freesAt.getUTCDate(),
  );
  return new Date(
    freesAt.getTime() === startOfDay ? startOfDay : startOfDay + MS_PER_DAY,
  );
}

/** Formats a day for users, e.g. "12 Jan 2027". */
export function formatDay(day: Date): string {
  return day.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
