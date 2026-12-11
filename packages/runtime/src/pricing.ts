// How much a model turn reserves against the cost caps before it runs (DEVIATIONS.md D-1).
// @anchor deviation D-1: the reservation before each model turn is sized by the session's model
/** The amount reserved before one model turn, in USD; the turn settles its actual cost after. */
export interface Pricing {
  reserveUsd(model: string | null, reasoningLevel: string | null): number;
}

/** USD reserved per turn, by model family (a whole word of the logical model name, any case). */
const BY_FAMILY: Readonly<Record<string, number>> = { haiku: 0.25, sonnet: 1, opus: 2, fable: 4 };
const UNKNOWN_USD = 1;

/** haiku $0.25, sonnet $1, opus $2, fable $4; an unknown or unset model reserves $1. The reasoning level is not used. */
export const DEFAULT_PRICING: Pricing = {
  reserveUsd(model) {
    if (model === null) return UNKNOWN_USD;
    for (const word of model.toLowerCase().split(/[^a-z0-9]+/)) {
      if (Object.hasOwn(BY_FAMILY, word)) return BY_FAMILY[word]!;
    }
    return UNKNOWN_USD;
  },
};
