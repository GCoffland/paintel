import * as rruleNS from 'rrule';

type RRuleModule = typeof rruleNS;
const resolved: RRuleModule =
  (rruleNS as unknown as { default?: RRuleModule }).default ?? rruleNS;

export const RRule = resolved.RRule;
export const RRuleSet = resolved.RRuleSet;
export const rrulestr = resolved.rrulestr;
