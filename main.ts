// SteadyFlow paper-trading bot — entrypoint for the make.fun 6-hour Solana
// memecoin replay (protocol agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`: the hello arrives first, then one batch per
// slot, and the orders this process answers with are the paper trades. The strategy
// itself lives in strategy.ts; this file only wires it to the vendored SDK shim,
// which owns the stdin/stdout wire protocol.

import { runBot } from './vendor/makefun-bot.ts';
import { createFlowBot, FLOW_PARAMS } from './strategy.ts';

// stdout is reserved for protocol replies; any failure is reported on stderr
// and ends the process non-zero so a broken run never looks like a quiet one.
try {
  await runBot(createFlowBot(FLOW_PARAMS));
} catch (err) {
  console.error('steadyflow bot failed:', err);
  process.exit(1);
}
