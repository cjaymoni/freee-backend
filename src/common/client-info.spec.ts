import { formatClientInfo, readClientInfo } from './client-info';

const describeHeaders = (headers: Record<string, string | string[]>) =>
  formatClientInfo(readClientInfo(headers));

const IOS_NATIVE_UA = 'Freeee/12 CFNetwork/1494.0.7 Darwin/23.4.0';
const ANDROID_NATIVE_UA = 'okhttp/4.12.0';
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 Safari/605.1.15';

describe('readClientInfo', () => {
  it('reports the platform and version the app declares', () => {
    expect(
      describeHeaders({
        'x-client-platform': 'ios',
        'x-app-version': '1.4.2',
      }),
    ).toBe('ios 1.4.2');
  });

  it('accepts the platform in any case and with stray spaces', () => {
    expect(describeHeaders({ 'x-client-platform': '  Android ' })).toBe(
      'android',
    );
  });

  it('prefers the declared platform over the user agent', () => {
    expect(
      describeHeaders({
        'x-client-platform': 'android',
        'user-agent': IOS_NATIVE_UA,
      }),
    ).toBe('android');
  });

  it('guesses from the user agent when nothing is declared, and says so', () => {
    expect(describeHeaders({ 'user-agent': IOS_NATIVE_UA })).toBe('ios?');
    expect(describeHeaders({ 'user-agent': ANDROID_NATIVE_UA })).toBe(
      'android?',
    );
    expect(describeHeaders({ 'user-agent': BROWSER_UA })).toBe('web?');
  });

  it('falls back to the user agent when the declared platform is not one it knows', () => {
    expect(
      describeHeaders({
        'x-client-platform': 'windows-phone',
        'user-agent': ANDROID_NATIVE_UA,
      }),
    ).toBe('android?');
  });

  it('reports unknown when neither header says anything useful', () => {
    expect(describeHeaders({})).toBe('unknown');
    expect(describeHeaders({ 'user-agent': 'Dart/3.4 (dart:io)' })).toBe(
      'unknown',
    );
    expect(describeHeaders({ 'x-client-platform': '' })).toBe('unknown');
  });

  it('keeps pre-release and build versions', () => {
    expect(
      describeHeaders({
        'x-client-platform': 'ios',
        'x-app-version': '2.0.0-beta.3',
      }),
    ).toBe('ios 2.0.0-beta.3');
  });

  it('drops a version that does not look like one, so it cannot inject log text', () => {
    for (const version of [
      '1.0\n→ GET /admin 200',
      'latest',
      '',
      `1.${'0'.repeat(40)}`,
      '１.２.３',
    ]) {
      expect(
        describeHeaders({
          'x-client-platform': 'ios',
          'x-app-version': version,
        }),
      ).toBe('ios');
    }
  });

  it('uses the first value of a repeated header', () => {
    expect(
      describeHeaders({
        'x-client-platform': ['web', 'ios'],
        'x-app-version': ['3.1', '9.9'],
      }),
    ).toBe('web 3.1');
  });
});
