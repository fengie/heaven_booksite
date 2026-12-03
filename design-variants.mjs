import { createHash } from 'node:crypto';

// Review a stable permutation of authored alternatives. The caller owns the
// design constraints and commits a selection independently of this ranking.
export function rankDesignVariants(seed, surface, variants) {
  const identifier = /^[a-z0-9][a-z0-9-]{0,79}$/;
  if (typeof seed !== 'string' || !identifier.test(seed) ||
      typeof surface !== 'string' || !identifier.test(surface) ||
      !Array.isArray(variants) || variants.length < 2 || variants.length > 16 ||
      Array.from(variants).some(id => typeof id !== 'string' || !identifier.test(id)) ||
      new Set(variants).size !== variants.length) {
    throw new TypeError('Expected a seed, surface, and 2–16 unique design variant IDs.');
  }
  return variants.map(id => ({
    id,
    rank: createHash('sha256').update(JSON.stringify(['design-variants/v1', seed, surface, id])).digest('hex')
  })).sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.id < b.id ? -1 : 1)
    .map(entry => entry.id);
}
