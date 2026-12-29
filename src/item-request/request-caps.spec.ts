import { FindOperator, In, Raw } from 'typeorm';
import { RequestStatus } from './entities/item-request.entity';
import {
  addCalendarMonths,
  firstDayAllowedAgain,
  formatDay,
  leavesWindowAt,
  requestsCountedTowardPeriodCap,
} from './request-caps';

const utc = (iso: string) => new Date(`${iso}Z`);

describe('requestsCountedTowardPeriodCap', () => {
  it('counts live and completed requests, and cancellations by the requester only', () => {
    const window = Raw(() => 'true') as FindOperator<Date>;

    expect(requestsCountedTowardPeriodCap('u-1', window)).toEqual([
      {
        requester_id: 'u-1',
        created_at: window,
        status: In([
          RequestStatus.PENDING,
          RequestStatus.CONFIRMED,
          RequestStatus.COMPLETED,
        ]),
      },
      {
        requester_id: 'u-1',
        created_at: window,
        status: RequestStatus.CANCELLED,
        cancelled_by: 'u-1',
      },
    ]);
  });
});

describe('addCalendarMonths', () => {
  it('keeps the day and time of day', () => {
    expect(addCalendarMonths(utc('2026-11-15T10:30:00'), 2)).toEqual(
      utc('2027-01-15T10:30:00'),
    );
  });

  it('clamps to the end of a shorter month, as Postgres does', () => {
    expect(addCalendarMonths(utc('2027-01-31T08:00:00'), 1)).toEqual(
      utc('2027-02-28T08:00:00'),
    );
    expect(addCalendarMonths(utc('2028-01-31T08:00:00'), 1)).toEqual(
      utc('2028-02-29T08:00:00'),
    );
    expect(addCalendarMonths(utc('2026-03-31T00:00:00'), 1)).toEqual(
      utc('2026-04-30T00:00:00'),
    );
  });

  it('crosses year ends both ways', () => {
    expect(addCalendarMonths(utc('2026-12-29T12:00:00'), 12)).toEqual(
      utc('2027-12-29T12:00:00'),
    );
    expect(addCalendarMonths(utc('2027-01-10T12:00:00'), -2)).toEqual(
      utc('2026-11-10T12:00:00'),
    );
  });

  it('does not change the date it was given', () => {
    const start = utc('2026-11-15T10:30:00');
    addCalendarMonths(start, 3);
    expect(start).toEqual(utc('2026-11-15T10:30:00'));
  });
});

describe('leavesWindowAt', () => {
  it('is the same time of day N months on when no clamping happens', () => {
    expect(leavesWindowAt(utc('2026-11-15T10:30:00'), 2)).toEqual(
      utc('2027-01-15T10:30:00'),
    );
  });

  it('is the start of the next day when adding the months clamps the day', () => {
    expect(leavesWindowAt(utc('2027-01-31T00:00:00'), 1)).toEqual(
      utc('2027-03-01T00:00:00'),
    );
    expect(leavesWindowAt(utc('2027-01-29T13:45:00'), 1)).toEqual(
      utc('2027-03-01T00:00:00'),
    );
    expect(leavesWindowAt(utc('2026-08-31T08:00:00'), 6)).toEqual(
      utc('2027-03-01T00:00:00'),
    );
    expect(leavesWindowAt(utc('2028-02-29T10:00:00'), 12)).toEqual(
      utc('2029-03-01T00:00:00'),
    );
  });

  it('does not treat a leap-year 29 Feb + 1 month as clamped', () => {
    expect(leavesWindowAt(utc('2028-02-29T10:00:00'), 1)).toEqual(
      utc('2028-03-29T10:00:00'),
    );
  });
});

describe('firstDayAllowedAgain', () => {
  it('moves to the next day when the slot frees part-way through one', () => {
    expect(firstDayAllowedAgain(utc('2027-01-15T10:00:00'))).toEqual(
      utc('2027-01-16T00:00:00'),
    );
    expect(firstDayAllowedAgain(utc('2027-12-31T00:00:01'))).toEqual(
      utc('2028-01-01T00:00:00'),
    );
  });

  it('keeps a day whose slot frees at midnight', () => {
    expect(firstDayAllowedAgain(utc('2027-01-15T00:00:00'))).toEqual(
      utc('2027-01-15T00:00:00'),
    );
  });
});

describe('formatDay', () => {
  it('formats the UTC day with month name and year', () => {
    expect(formatDay(utc('2027-01-16T00:00:00'))).toBe('16 Jan 2027');
    expect(formatDay(utc('2027-01-16T23:59:59'))).toBe('16 Jan 2027');
  });
});
