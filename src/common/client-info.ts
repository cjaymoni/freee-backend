import { IncomingHttpHeaders } from 'http';

/** Header the apps send to say which platform a request came from. */
export const CLIENT_PLATFORM_HEADER = 'x-client-platform';
/** Header the apps send with their own version, e.g. 1.4.2. */
export const APP_VERSION_HEADER = 'x-app-version';

const KNOWN_PLATFORMS = ['ios', 'android', 'web'] as const;
type KnownPlatform = (typeof KNOWN_PLATFORMS)[number];

const UNKNOWN_PLATFORM = 'unknown';

// A version is logged only when it looks like one, so a client cannot write
// arbitrary text (or newlines) into the logs through this header.
const MAX_VERSION_LENGTH = 32;
const VERSION_PATTERN = /^\d+(\.\d+){0,3}([-+][0-9A-Za-z.]+)?$/;

// Fallback for builds that do not send the platform header yet. These are the
// default user agents of the HTTP stacks the clients run on; a Flutter app
// sends "Dart/x (dart:io)" on both platforms, so it stays unknown.
const USER_AGENT_GUESSES: ReadonlyArray<[RegExp, KnownPlatform]> = [
  [/CFNetwork|Darwin/i, 'ios'],
  [/okhttp/i, 'android'],
  [/Mozilla/i, 'web'],
];

/**
 * Which app made a request, for logging only. Both headers are set by the
 * client and can be forged, so never use this for access decisions.
 */
export interface ClientInfo {
  /** ios, android, web or unknown. */
  platform: string;
  /** True when the platform was inferred from the user agent. */
  isGuessed: boolean;
  /** The app version, or undefined when absent or malformed. */
  version?: string;
}

/**
 * Reads the client platform and app version from request headers.
 *
 * @param headers The incoming request's headers.
 * @returns The platform (from the header, else guessed from the user agent,
 *   else unknown) and the version when it is well formed.
 */
export function readClientInfo(headers: IncomingHttpHeaders): ClientInfo {
  const version = readVersion(firstValue(headers[APP_VERSION_HEADER]));
  const declared = asKnownPlatform(firstValue(headers[CLIENT_PLATFORM_HEADER]));
  if (declared) return { platform: declared, isGuessed: false, version };

  const guessed = guessFromUserAgent(firstValue(headers['user-agent']));
  if (guessed) return { platform: guessed, isGuessed: true, version };

  return { platform: UNKNOWN_PLATFORM, isGuessed: false, version };
}

/**
 * Formats client info for a log line, e.g. "ios 1.4.2" or "android?".
 * A trailing "?" marks a platform guessed from the user agent.
 */
export function formatClientInfo(info: ClientInfo): string {
  const platform = info.isGuessed ? `${info.platform}?` : info.platform;
  return info.version ? `${platform} ${info.version}` : platform;
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function asKnownPlatform(value: string | undefined): KnownPlatform | undefined {
  const normalized = value?.trim().toLowerCase();
  return KNOWN_PLATFORMS.find((platform) => platform === normalized);
}

function readVersion(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > MAX_VERSION_LENGTH) return undefined;
  return VERSION_PATTERN.test(trimmed) ? trimmed : undefined;
}

function guessFromUserAgent(
  userAgent: string | undefined,
): KnownPlatform | undefined {
  if (!userAgent) return undefined;
  return USER_AGENT_GUESSES.find(([pattern]) => pattern.test(userAgent))?.[1];
}
