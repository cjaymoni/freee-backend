import { CallHandler, ExecutionContext, Logger } from '@nestjs/common';
import { of } from 'rxjs';
import { LoggingInterceptor } from './logging.interceptor';

const contextFor = (headers: Record<string, string>): ExecutionContext =>
  ({
    switchToHttp: () => ({
      getRequest: () => ({ method: 'POST', url: '/listings', headers }),
      getResponse: () => ({ statusCode: 201 }),
    }),
  }) as unknown as ExecutionContext;

const nextHandler: CallHandler = { handle: () => of('created') };

describe('LoggingInterceptor', () => {
  let logged: string[];

  beforeEach(() => {
    logged = [];
    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((message: string) => {
        logged.push(message);
      });
  });

  afterEach(() => jest.restoreAllMocks());

  const runWith = (headers: Record<string, string>) =>
    new LoggingInterceptor()
      .intercept(contextFor(headers), nextHandler)
      .subscribe();

  it('puts the client platform and version on the request and response lines', () => {
    runWith({ 'x-client-platform': 'ios', 'x-app-version': '1.4.2' });

    expect(logged).toHaveLength(2);
    expect(logged[0]).toMatch(/^→ POST \/listings \| ios 1\.4\.2 \| /);
    expect(logged[1]).toMatch(/^POST \/listings 201 - \d+ms \| ios 1\.4\.2$/);
  });

  it('logs unknown for a client that identifies itself in no way', () => {
    runWith({});

    expect(logged[0]).toContain('| unknown |');
    expect(logged[1]).toMatch(/\| unknown$/);
  });
});
