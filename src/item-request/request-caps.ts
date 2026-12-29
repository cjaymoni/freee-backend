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
 * The requests that count towards a requester's per-period cap: live and
 * completed ones, and ones the requester cancelled themselves, so asking and
 * cancelling cannot get around it.
 *
 * Only the per-period cap uses this. The daily cap is anti-spam and counts
 * every request made, declined or not; see assertWithinRequestLimits.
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
export function requestsCountedTowardPeriodCap(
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
 * 29 Feb), where Date#setUTCMonth would roll over into March. The time of
 * day is kept.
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
 * The moment a request made at `createdAt` stops matching
 * withinLastMonths(months), i.e. the first `now` for which
 * `createdAt > now - months` is false.
 *
 * That is createdAt + months, except when adding the months clamps the day.
 * 31 Jan + 1 month is 28 Feb, but `now - 1 month` stays on or before 28 Jan
 * for the whole of 28 Feb, so the request is still inside the window until
 * 1 Mar 00:00 - the first instant whose month-ago is 1 Feb, past 31 Jan.
 *
 * Dates read from a `timestamp` column come back in the process zone (UTC,
 * pinned by src/tz.ts) while the window is measured in the database session
 * zone; the two agree while both are UTC, as they are in production.
 *
 * @param createdAt when the request was made.
 * @param months the period length, as passed to withinLastMonths.
 */
export function leavesWindowAt(createdAt: Date, months: number): Date {
  const shifted = addCalendarMonths(createdAt, months);
  if (shifted.getUTCDate() === createdAt.getUTCDate()) return shifted;
  return new Date(startOfUtcDay(shifted) + MS_PER_DAY);
}

function startOfUtcDay(moment: Date): number {
  return Date.UTC(
    moment.getUTCFullYear(),
    moment.getUTCMonth(),
    moment.getUTCDate(),
  );
}

/**
 * The first whole UTC day on which a request will be accepted again, given
 * the moment the blocking request leaves the window.
 *
 * A slot frees at the exact time of day the old request was made, so a date
 * alone would be wrong for the earlier part of that day. Rounding up to the
 * next midnight makes "you can ask again on <day>" true all day.
 *
 * @param freesAt when the blocking request leaves the window (leavesWindowAt).
 */
export function firstDayAllowedAgain(freesAt: Date): Date {
  const startOfDay = startOfUtcDay(freesAt);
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
