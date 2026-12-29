import { FindOperator, Raw } from 'typeorm';

/** The windows any caller may ask for. Fixed strings, never user input. */
export type Interval = '60 seconds' | '1 hour' | '1 day';

/**
 * Matches rows whose column is inside the last `interval`, measured by the
 * database clock.
 *
 * Columns like `created_at` are filled by the database, so a window on one
 * has to be measured against the same clock. Computing the cutoff in Node
 * instead makes the window drift by whatever the two clocks disagree by,
 * which on a managed Postgres is not guaranteed to be nothing.
 *
 * The same holds for the session time zone. These columns are `timestamp`
 * without a zone, and a database default writes the session's local time
 * into them; comparing against CURRENT_TIMESTAMP converts back with that
 * same zone, so the window is right whatever the session's zone is. Do not
 * "fix" this to CURRENT_TIMESTAMP AT TIME ZONE 'UTC': that is only equal
 * while the session happens to run in UTC.
 */
export const withinLast = (interval: Interval): FindOperator<Date> =>
  Raw(
    (column) => `${column} > CURRENT_TIMESTAMP - INTERVAL '${interval}'`,
  ) as FindOperator<Date>;

/** The longest window, in months, that withinLastMonths accepts. */
export const MAX_WINDOW_MONTHS = 12;

/**
 * Matches rows whose column is inside the last `months` calendar months,
 * measured by the database clock like withinLast.
 *
 * The count comes from a platform setting, so it is bound as a parameter
 * rather than spliced into the SQL, and checked here as well: a bad stored
 * value must fail loudly, not widen or empty the window.
 *
 * @param months a whole number from 1 to MAX_WINDOW_MONTHS.
 * @throws RangeError when `months` is outside that range.
 */
export const withinLastMonths = (months: number): FindOperator<Date> => {
  if (!Number.isInteger(months) || months < 1 || months > MAX_WINDOW_MONTHS) {
    throw new RangeError(
      `withinLastMonths needs a whole number of months from 1 to ${MAX_WINDOW_MONTHS}, got ${months}`,
    );
  }
  return Raw(
    (column) =>
      `${column} > CURRENT_TIMESTAMP - make_interval(months => :windowMonths)`,
    { windowMonths: months },
  ) as FindOperator<Date>;
};
