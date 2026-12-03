import crypto from 'node:crypto';
import { z } from 'zod';

// ── Browser identity profiles (config/browser-profiles.yaml) ────────────────
//
// Operator-owned curated list of browser identities presented by agent web tools.
// Derived fields (userAgent, platform, clientHints) and reviewedAt are maintained by
// scripts/ts/update-browser-profiles.ts.

/** Command that refreshes config/browser-profiles.yaml. Named in the staleness warning. */
export const UPDATE_BROWSER_PROFILES_COMMAND =
  'pnpm --filter @herobids/scripts run update-browser-profiles';

const MS_PER_DAY = 86_400_000;

/** Upper bound for a profile's selection weight. Keeps the weight sum far below 2^53. */
export const MAX_BROWSER_PROFILE_WEIGHT = 1000;

// ── Header-safe strings ─────────────────────────────────────────────────────
//
// Profile strings end up in HTTP headers (fetch throws a TypeError on an invalid header value)
// and in CDP parameters. Accept printable ASCII only (0x20 to 0x7E): no CR, LF, TAB or other
// control characters, and nothing above U+007E. A value must not start or end with whitespace.
// The empty string passes, so fields that may legitimately be empty use the bare helper and the
// others add `.min(1)` before it.

const HEADER_SAFE_PATTERN = /^[\x20-\x7E]*$/;

function headerSafe(base: z.ZodString) {
  return base
    .regex(HEADER_SAFE_PATTERN, 'must contain only printable ASCII characters (no control characters)')
    .refine((value) => value === value.trim(), 'must not start or end with whitespace');
}

/** Non-empty header-safe string. */
export const HeaderSafeStringSchema = headerSafe(z.string().min(1));

/** Header-safe string that may be empty (client-hint fields such as platformVersion and model). */
export const HeaderSafeOptionalStringSchema = headerSafe(z.string());

const brandVersionShape = {
  brand: HeaderSafeStringSchema,
  version: HeaderSafeStringSchema,
};

// The client-hints field list, built once. The operator-authored file is validated strictly
// (a typo is an error); the forwarded payload is not (see ForwardedBrowserProfileSchema).
function clientHintsShape<B extends z.ZodTypeAny>(brandSchema: B) {
  return {
    brands: z.array(brandSchema).min(1),
    fullVersionList: z.array(brandSchema).min(1),
    platform: HeaderSafeStringSchema,
    /** May be empty (some platforms report no version). */
    platformVersion: HeaderSafeOptionalStringSchema,
    architecture: HeaderSafeStringSchema,
    bitness: HeaderSafeStringSchema,
    mobile: z.boolean(),
    /** Empty on desktop. */
    model: HeaderSafeOptionalStringSchema,
    wow64: z.boolean(),
  };
}

/** Chromium user-agent client hints (Sec-CH-UA*). Firefox and Safari profiles omit this block. */
export const BrowserClientHintsSchema = z
  .object(clientHintsShape(z.object(brandVersionShape).strict()))
  .strict();

/** Same fields, unknown keys stripped: used for the forwarded payload only. */
const ForwardedClientHintsSchema = z.object(clientHintsShape(z.object(brandVersionShape)));

const ReviewedAtSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'reviewedAt must be a YYYY-MM-DD date')
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
  }, 'reviewedAt must be a real calendar date');

// Fields the agent-side tools use. Shared by the full and the forwarded profile so the
// header-safe rules cannot drift between them.
const forwardedProfileShape = {
  id: z.string().min(1),
  userAgent: HeaderSafeStringSchema,
  /** navigator.platform */
  platform: HeaderSafeStringSchema,
  acceptLanguage: HeaderSafeStringSchema,
  clientHints: ForwardedClientHintsSchema.optional(),
  /** false = send no Sec-Fetch-* and no Upgrade-Insecure-Requests. */
  sendsFetchMetadata: z.boolean().default(true),
  /** false = omit Sec-Fetch-User only (Safari does this). */
  sendsFetchUser: z.boolean().default(true),
};

const CHROMIUM_BROWSERS: ReadonlySet<string> = new Set(['chrome', 'edge']);

export const BrowserProfileSchema = z
  .object({
    ...forwardedProfileShape,
    clientHints: BrowserClientHintsSchema.optional(),
    /** Relative selection weight. */
    weight: z.number().int().positive().max(MAX_BROWSER_PROFILE_WEIGHT),
    browser: z.enum(['chrome', 'edge', 'firefox', 'safari']),
    os: z.enum(['windows', 'macos', 'linux']),
  })
  .strict()
  .superRefine((profile, ctx) => {
    // Plan section 5: Chromium browsers send Sec-CH-UA*, Firefox and Safari send none.
    const isChromium = CHROMIUM_BROWSERS.has(profile.browser);
    if (isChromium && profile.clientHints === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['clientHints'],
        message: `clientHints is required for browser "${profile.browser}" (Chromium browsers send Sec-CH-UA)`,
      });
    }
    if (!isChromium && profile.clientHints !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['clientHints'],
        message: `clientHints must be omitted for browser "${profile.browser}" (it sends no Sec-CH-UA)`,
      });
    }
  });

export const BrowserProfilesYamlSchema = z
  .object({
    reviewedAt: ReviewedAtSchema,
    staleAfterDays: z.number().int().positive(),
    profiles: z.array(BrowserProfileSchema).min(1),
  })
  .strict()
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    config.profiles.forEach((profile, index) => {
      if (seen.has(profile.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['profiles', index, 'id'],
          message: `Duplicate browser profile id "${profile.id}"`,
        });
      }
      seen.add(profile.id);
    });
  });

/**
 * The profile forwarded to agent containers (BROWSER_PROFILE_JSON): only the fields web tools
 * use. Omits weight, browser and os, which matter to the operator and the update script only.
 * Shares its field definitions (and so the header-safe rules) with BrowserProfileSchema. It
 * cannot check the Chromium-only clientHints rule because `browser` is not forwarded. Unknown
 * keys (top level, inside clientHints and inside a brand entry) are stripped, not rejected, so an
 * agent image keeps its identity when a newer worker adds a field to the payload. Strictness
 * (typo detection) applies to the operator-authored file only.
 */
export const ForwardedBrowserProfileSchema = z.object(forwardedProfileShape);

export type BrowserClientHints = z.infer<typeof BrowserClientHintsSchema>;
export type BrowserProfile = z.infer<typeof BrowserProfileSchema>;
export type BrowserProfilesYaml = z.infer<typeof BrowserProfilesYamlSchema>;
export type ForwardedBrowserProfile = z.infer<typeof ForwardedBrowserProfileSchema>;

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Strips a validated profile down to the fields forwarded to agent containers. */
export function toForwardedBrowserProfile(profile: BrowserProfile): ForwardedBrowserProfile {
  const { weight: _weight, browser: _browser, os: _os, ...forwarded } = profile;
  return forwarded;
}

/**
 * Picks one profile for an agent. Pure and deterministic: sha256(agentId) is mapped into the
 * cumulative weight range, so an agent keeps its identity across restarts and software updates
 * while different agents spread over the set in proportion to `weight`.
 *
 * @throws {Error} when `profiles` is empty (a validated config never is).
 */
export function selectBrowserProfile(
  profiles: readonly BrowserProfile[],
  agentId: string,
): BrowserProfile {
  const totalWeight = profiles.reduce((sum, profile) => sum + profile.weight, 0);
  if (profiles.length === 0 || totalWeight <= 0) {
    throw new Error('selectBrowserProfile requires at least one profile with a positive weight');
  }

  // 48 bits stay exactly representable in a double; modulo bias is negligible for small weights.
  const digest = crypto.createHash('sha256').update(agentId).digest();
  let slot = digest.readUIntBE(0, 6) % totalWeight;

  for (const profile of profiles) {
    if (slot < profile.weight) return profile;
    slot -= profile.weight;
  }
  // Unreachable: slot < totalWeight guarantees a match above.
  throw new Error('selectBrowserProfile failed to map the hash into the weight range');
}

function startOfUtcDay(date: Date): number {
  return Math.floor(date.getTime() / MS_PER_DAY) * MS_PER_DAY;
}

/** Whole UTC days from `reviewedAt` to the UTC day of `now`. Negative when reviewedAt is ahead. */
function daysSinceReview(reviewedAt: string, now: Date): number {
  const reviewedAtMs = new Date(`${reviewedAt}T00:00:00Z`).getTime();
  return (startOfUtcDay(now) - reviewedAtMs) / MS_PER_DAY;
}

/**
 * True only when `reviewedAt` is more than `staleAfterDays` whole UTC days before `now`. The
 * time of day does not matter: day N is not stale, day N+1 is.
 */
export function isBrowserProfilesStale(
  config: Pick<BrowserProfilesYaml, 'reviewedAt' | 'staleAfterDays'>,
  now: Date,
): boolean {
  return daysSinceReview(config.reviewedAt, now) > config.staleAfterDays;
}

/** True when `reviewedAt` is a later UTC day than `now` (a wrong date; it would hide staleness). */
export function isBrowserProfilesReviewedInFuture(
  config: Pick<BrowserProfilesYaml, 'reviewedAt'>,
  now: Date,
): boolean {
  return daysSinceReview(config.reviewedAt, now) < 0;
}

/** Operator-facing startup warning for a stale profile file. Names the refresh command. */
export function buildBrowserProfilesStaleWarning(
  config: Pick<BrowserProfilesYaml, 'reviewedAt' | 'staleAfterDays'>,
): string {
  return (
    `config/browser-profiles.yaml was last reviewed ${config.reviewedAt} ` +
    `(limit ${config.staleAfterDays} days). Run: ${UPDATE_BROWSER_PROFILES_COMMAND}`
  );
}

/** Operator-facing startup warning for a `reviewedAt` date that lies in the future. */
export function buildBrowserProfilesFutureDateWarning(
  config: Pick<BrowserProfilesYaml, 'reviewedAt'>,
): string {
  return (
    `config/browser-profiles.yaml has reviewedAt ${config.reviewedAt}, which is in the future, ` +
    `so the date looks wrong and the staleness check cannot work. ` +
    `Run: ${UPDATE_BROWSER_PROFILES_COMMAND}`
  );
}
