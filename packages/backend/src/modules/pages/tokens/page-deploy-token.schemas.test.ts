import { describe, expect, it } from 'vitest';
import { CreatePageDeployTokenSchema, PageTagPatternSchema } from './page-deploy-token.schemas.js';

describe('deploy token Tag patterns', () => {
  it('accepts patterns with up to eight wildcards', () => {
    expect(PageTagPatternSchema.parse('mr-*')).toBe('mr-*');
    expect(PageTagPatternSchema.safeParse('a*b*c*d*e*f*g*h*').success).toBe(true);
    // A run of stars is one wildcard.
    expect(PageTagPatternSchema.safeParse('a**b***c').success).toBe(true);
  });

  it('refuses patterns with more wildcards at token creation', () => {
    expect(PageTagPatternSchema.safeParse('a*a*a*a*a*a*a*a*a*b').success).toBe(false);
    expect(
      CreatePageDeployTokenSchema.safeParse({ name: 'CI', allowedTagPatterns: [`${'a*'.repeat(31)}b`] }).success
    ).toBe(false);
  });
});
