import { envValidationSchema } from './env.validation';

describe('envValidationSchema', () => {
  describe('GEMINI_MODEL', () => {
    const check = (value: string) =>
      envValidationSchema.extract('GEMINI_MODEL').validate(value).error;

    it.each(['gemini-flash-latest', 'gemini-2.5-flash', ''])(
      'accepts %p',
      (value) => {
        expect(check(value)).toBeUndefined();
      },
    );

    it.each(['../models/x', 'flash?key=1', 'gemini flash'])(
      'refuses %p, which would reshape the request URL',
      (value) => {
        expect(check(value)).toBeDefined();
      },
    );
  });
});
