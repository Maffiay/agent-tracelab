import { SCENARIO_META as s1Meta, runScenario1Trial } from './s1-retry-loop.mjs';
import { SCENARIO_META as s2Meta, runScenario2Trial } from './s2-context-bloat.mjs';
import { SCENARIO_META as s3Meta, runScenario3Trial } from './s3-schema-cascade.mjs';
import { SCENARIO_META as s4Meta, runScenario4Trial } from './s4-orphan-spans.mjs';
import { SCENARIO_META as s5Meta, runScenario5Trial } from './s5-injection-escalation.mjs';

export const SCENARIOS = [
  { meta: s1Meta, runTrial: runScenario1Trial },
  { meta: s2Meta, runTrial: runScenario2Trial },
  { meta: s3Meta, runTrial: runScenario3Trial },
  { meta: s4Meta, runTrial: runScenario4Trial },
  { meta: s5Meta, runTrial: runScenario5Trial },
];
