import { FindOperator } from 'typeorm';
import { MAX_WINDOW_MONTHS, withinLastMonths } from './within-last';

describe('withinLastMonths', () => {
  it.each([1, 6, MAX_WINDOW_MONTHS])(
    'builds a window for %i months, bound as a parameter',
    (months) => {
      const window = withinLastMonths(months);

      expect(window).toBeInstanceOf(FindOperator);
      expect(window.objectLiteralParameters).toEqual({ windowMonths: months });
    },
  );

  it.each([0, -1, MAX_WINDOW_MONTHS + 1, 1.5, Number.NaN])(
    'refuses %p months rather than widen or empty the window',
    (months) => {
      expect(() => withinLastMonths(months)).toThrow(RangeError);
    },
  );
});
