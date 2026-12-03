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

const NonEmptyStringSchema = z.string().min(1);

const BrandVersionSchema = z.object({
  brand: NonEmptyStringSchema,
  version: NonEmptyStringSchema,
});

/** Chromium user-agent client hints (Sec-CH-UA*). Firefox and Safari profiles omit this block. */
export const BrowserClientHintsSchema = z.object({
  brands: z.array(BrandVersionSchema).min(1),
  fullVersionList: z.array(BrandVersionSchema).min(1),
  platform: NonEmptyStringSchema,
  /** May be empty (some platforms report no version). */
  platformVersion: z.string(),
  architecture: NonEmptyStringSchema,
  bitness: NonEmptyStringSchema,
  mobile: z.boolean(),
  /** Empty on desktop. */
  model: z.string(),
  wow64: z.boolean(),
});

const ReviewedAtSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'reviewedAt must be a YYYY-MM-DD date')
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
  }, 'reviewedAt must be a real calendar date');

export const BrowserProfileSchema = z.object({
  id: NonEmptyStringSchema,
  /** Relative selection weight. */
  weight: z.number().int().positive(),
  browser: z.enum(['chrome', 'edge', 'firefox', 'safari']),
  os: z.enum(['windows', 'macos', 'linux']),
  userAgent: NonEmptyStringSchema,
  /** navigator.platform */
  platform: NonEmptyStringSchema,
  acceptLanguage: NonEmptyStringSchema,
  clientHints: BrowserClientHintsSchema.optional(),
  /** false = send no Sec-Fetch-* and no Upgrade-Insecure-Requests. */
  sendsFetchMetadata: z.boolean().default(true),
  /** false = omit Sec-Fetch-User only (Safari does this). */
  sendsFetchUser: z.boolean().default(true),
});

export const BrowserProfilesYamlSchema = z
  .object({
    reviewedAt: ReviewedAtSchema,
    staleAfterDays: z.number().int().positive(),
    profiles: z.array(BrowserProfileSchema).min(1),
  })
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
 */
export const ForwardedBrowserProfileSchema = BrowserProfileSchema.omit({
  weight: true,
  browser: true,
  os: true,
});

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

/** True only when `reviewedAt` is more than `staleAfterDays` days before `now`. */
export function isBrowserProfilesStale(
  config: Pick<BrowserProfilesYaml, 'reviewedAt' | 'staleAfterDays'>,
  now: Date,
): boolean {
  const reviewedAtMs = new Date(`${config.reviewedAt}T00:00:00Z`).getTime();
  const ageDays = (now.getTime() - reviewedAtMs) / MS_PER_DAY;
  return ageDays > config.staleAfterDays;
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
