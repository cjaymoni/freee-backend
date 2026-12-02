/**
 * Used when GEMINI_MODEL is unset. Flash-Lite, because on the free tier the
 * full Flash models were answering 503 (overloaded) for long stretches when
 * this was tested in Dec 2026, while Flash-Lite answered every call in about
 * two seconds and judged the test listings correctly.
 */
export const DEFAULT_GEMINI_MODEL = 'gemini-flash-lite-latest';

/**
 * Model names are plain identifiers; anything else would reshape the request
 * URL. env.validation checks GEMINI_MODEL against it at boot, and the
 * reviewer checks again in case it is built some other way.
 */
export const GEMINI_MODEL_PATTERN = /^[a-z0-9][a-z0-9.-]*$/i;
