type Edit = Readonly<{ find: string; replace: string }>;

type Cover = Edit & Readonly<{ why: string }>;

/**
 * Single-guard mutations of the reducer, or of the source `file` names. Each removes or weakens one
 * check the specification relies on, and the traces must fail for every one of them, except a guard
 * another one already enforces. That one names its cover, and the traces must fail once both are
 * disabled. Every `find` must match its file, `src/kernel.ts` by default, exactly once.
 */
type Mutation = Edit & Readonly<{ id: string; file?: string; coveredBy?: Cover }>;

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'an incomplete transaction signature can commit',
    find: "if (!transaction || step.kind !== 'tx')\n      return failPlan(s, out, { plan, reason: 'malformed signed transaction' });",
    replace: '',
  },
  {
    id: 'a missing typed signature can advance',
    find: "if (typeof event.signature !== 'string')\n        return failPlan(s, out, { plan, reason: 'malformed typed signature' })",
    replace: '',
  },
  {
    id: 'a signature without a validator reading can commit',
    find: "    if (!step?.reading)\n      return failPlan(s, out, { plan, reason: 'no validated step for the signature' });\n",
    replace: '',
  },
  {
    id: 'dispatch tries to authorize a missing materialized payload',
    find: "    if (!step?.payload) return 'no materialized action to authorize';\n",
    replace: '',
  },
  {
    id: 'a committed plan without pending bytes does not stop unsafe',
    find: "required(plan.pending, 'pending transaction bytes')",
    replace: 'plan.pending',
  },
  {
    id: 'dispatch uses the candidate record instead of the pending bytes',
    find: "emit(out, { type: 'broadcast', request: s.slot, hash, raw })",
    replace: "emit(out, { type: 'broadcast', request: s.slot, hash, raw: candidate?.raw ?? raw })",
  },
  {
    id: 'an internal missing value throws instead of stopping unsafe',
    find: 'if (!(error instanceof FrameworkInvariantError)) throw error',
    replace: 'throw error',
  },
  {
    id: 'a stopped kernel can authorize a recovery signature',
    find: "    if (outstanding?.kind !== 'sign') return 'the request was withdrawn';\n    if (state.lifecycle.kind === 'stopped') return 'kernel stopped'",
    replace: "    if (outstanding?.kind !== 'sign') return 'the request was withdrawn'",
  },
  {
    id: 'a stopped kernel can authorize a recovery handoff',
    find: "    if (state.lifecycle.kind === 'stopped') return 'kernel stopped';\n    if (intentId === undefined) return undefined",
    replace: '    if (intentId === undefined) return undefined',
  },
  {
    id: 'an untracked handoff bypasses the stopped kernel guard',
    file: 'src/executor.ts',
    find: "    const hash = outstanding?.kind === 'broadcast' ? outstanding.hash : undefined",
    replace:
      "    if (outstanding === undefined) return undefined\n    const hash = outstanding.kind === 'broadcast' ? outstanding.hash : undefined",
  },
  {
    id: 'a chain refused at start runs anyway',
    find: "if (s.lifecycle.kind === 'starting')\n        stop(s, out, { outcome: 'refused', reason: event.reason })",
    replace: '',
  },
  {
    id: 'the adapter starts on finality lagging past its window',
    file: 'src/chain-adapter.ts',
    find: 'if (lag >= options.reorgDepth)',
    replace: 'if (false)',
  },
  {
    id: 'finality below the window is not held',
    file: 'src/chain-adapter.ts',
    find: 'if (finalized.number <= tip.number - options.reorgDepth) {',
    replace: 'if (false) {',
  },
  {
    id: 'an unserved finality tag is retried forever',
    file: 'src/chain-adapter.ts',
    find: "if (!tip) return dispatch({ type: 'Refuse', reason });",
    replace: '',
  },
  {
    id: 'a chain without a safe tag leaves enrollment waiting',
    file: 'src/chain-adapter.ts',
    find: 'if (safe === null)',
    replace: 'if (false)',
  },
  {
    id: 'held finality alarms on every poll',
    file: 'src/chain-adapter.ts',
    find: 'if (!holding)',
    replace: 'if (true)',
  },
  {
    id: 'held finality never clears its alarm',
    file: 'src/chain-adapter.ts',
    find: '    holding = false;\n',
    replace: '',
  },
  {
    id: 'a head past the window is walked block by block',
    file: 'src/chain-adapter.ts',
    find: 'if (head.number - tip.number > options.reorgDepth) return endRun(tip, head)',
    replace: 'if (false) return endRun(tip, head)',
  },
  {
    id: 'the first window hands its older blocks over as heads',
    file: 'src/chain-adapter.ts',
    find: "      deliverHead(head, finalized);\n      for (const block of linked.slice(0, -1))\n        if (block.number >= usable)\n          dispatch({ type: 'Header', number: block.number, hash: block.hash });\n",
    replace:
      '      for (const block of linked) if (block.number >= usable) deliverHead(block, finalized)\n',
  },
  {
    id: 'a fresh start takes a nonce that is not final',
    find: 'if (event.safe !== event.latest) return;',
    replace: '',
  },
  {
    id: 'finality ignores canonicality',
    find: 'e.block <= s.finalized.number && canonical(s, e)',
    replace: 'e.block <= s.finalized.number',
    coveredBy: {
      find: 'if (record.resolution && record.resolution.block > fork) delete record.resolution',
      replace: '',
      why: 'evidence is admitted only when canonical, and a reorg deletes everything above the fork in the same step',
    },
  },
  {
    id: 'the latch allows new risk',
    find: "s.lifecycle.kind === 'running' && !latched(s)",
    replace: "s.lifecycle.kind === 'running'",
  },
  {
    id: 'a nonce fill runs outside recovery',
    find: "mode === 'recovery' && payload.value === 0n",
    replace: 'payload.value === 0n',
  },
  {
    id: 'the policy target is not checked',
    find: 'if (!allowed.some((target) => sameAddress(target, payload.to)))',
    replace: 'if (false)',
  },
  {
    id: 'the policy target is compared by spelling',
    find: 'allowed.some((target) => sameAddress(target, payload.to))',
    replace: 'allowed.includes(payload.to)',
  },
  {
    id: 'a signature or release retires unrecorded',
    find: 'reading.retires.length > 0 || positive(reading.consumes)',
    replace: 'positive(reading.consumes)',
  },
  {
    id: 'a signature or release consumes unrecorded',
    find: 'reading.retires.length > 0 || positive(reading.consumes)',
    replace: 'reading.retires.length > 0',
  },
  {
    id: 'a release creates unrecorded',
    find: "(payload.kind === 'release' && reading.creates.length > 0)",
    replace: 'false',
  },
  {
    id: 'a transaction counts as unrecorded',
    find: "(payload.kind !== 'tx' && (reading.retires",
    replace: '((reading.retires',
  },
  {
    id: 'an Affirm reaches an inherited entry',
    find: 'if (entry && Object.hasOwn(s.entries, id))',
    replace: 'if (entry)',
  },
  {
    id: 'a malformed Affirm is applied',
    find: "if (!Array.isArray(event.ids) || !event.ids.every((id) => typeof id === 'string')) {",
    replace: 'if (false) {',
  },
  {
    id: 'an Affirm id that is not a string is coerced to one',
    find: " || !event.ids.every((id) => typeof id === 'string')",
    replace: '',
  },
  {
    id: 'a re-send is judged as a first dispatch at handoff',
    find: "if (resent?.[1].sent !== 'unknown') return withholdReason(s, plan)",
    replace: 'return withholdReason(s, plan)',
  },
  {
    id: 'a re-send outlives its revocation at handoff',
    find: "return resendable(s, resent[1]) ? undefined : 're-send revoked'",
    replace: 'return undefined',
  },
  { id: 'recovery accepts risk', find: "if (mode === 'recovery' && risky)", replace: 'if (false)' },
  {
    id: 'a stopped kernel runs risk-reducing work',
    find: "(riskReducing(plan) && s.lifecycle.kind !== 'stopped')",
    replace: 'riskReducing(plan)',
    coveredBy: {
      find: "s.lifecycle.kind === 'stopped' || (s.lifecycle.kind === 'idle' && event.type !== 'Start')",
      replace: "s.lifecycle.kind === 'idle' && event.type !== 'Start'",
      why: 'a stopped kernel handles no further event',
    },
  },
  {
    id: 'a neutral act stays bound to its evidence after commit',
    find: '    if (!biddingUncommitted(plan) && !riskIncreasing(plan)) return undefined;\n',
    replace: '',
  },
  {
    id: 'a risk-increasing act escapes its evidence after commit',
    find: 'if (!biddingUncommitted(plan) && !riskIncreasing(plan)) return undefined',
    replace: 'if (!biddingUncommitted(plan)) return undefined',
  },
  {
    id: 'a failed plan keeps its outstanding requests',
    find: '    endInFlight(s, plan);\n    plan.reason = reason',
    replace: '    plan.reason = reason',
  },
  {
    id: 'an expired intent stays authorized',
    find: 'if (s.now < plan.notAfter) return undefined',
    replace: 'return undefined',
  },
  {
    id: 'a stale simulation counts as fresh',
    find: 'plan.sim.block >= s.head.number - config.maxSimLagBlocks &&',
    replace: 'true &&',
  },
  {
    id: 'a simulation before the last inclusion counts as fresh',
    find: '(plan.lastInclusion === undefined || plan.sim.block >= plan.lastInclusion)',
    replace: 'true',
  },
  {
    id: 'an orphaned simulation counts as fresh',
    find: '    canonical(s, plan.sim) &&\n    plan.sim.block >=',
    replace: '    plan.sim.block >=',
  },
  {
    id: 'a result of the wrong kind is accepted',
    find: 'if (!outstanding || !kinds.includes(outstanding.kind)) return undefined',
    replace: 'if (!outstanding) return undefined',
  },
  {
    id: 'a step exposes a commitment no earlier step signed',
    find: 'if (reading.exposes.some((id) => !created().includes(id)))',
    replace: 'if (false)',
  },
  {
    id: 'a step retires a commitment the kernel does not own',
    find: "if (reading.retires.some((id) => !owned(s, id)))\n        return unauthorized('neutralizes a commitment the kernel does not own')",
    replace: "if (false) return ''",
  },
  {
    id: 'an existing commitment is created again',
    find: 'if (s.entries[commitment.id] || created().includes(commitment.id))',
    replace: 'if (false)',
  },
  {
    id: 'a dependent step creates a commitment with an exposure other than admitted',
    find: 'if (c.exposure !== admitted.spec.exposure)',
    replace: 'if (false)',
  },
  {
    id: 'a step kind and its payload may disagree',
    find: 'if (STEP_PAYLOAD[spec.kind] !== spec.payload.kind)',
    replace: 'if (false)',
  },
  {
    id: 'capacity is used without a reading since our last effect',
    find: 'observedAt < (s.watermarks[resource] ?? 0)',
    replace: 'false',
  },
  {
    id: 'capacity is not checked',
    find: 'if (available(config, s, resource) < amount)',
    replace: 'if (false)',
  },
  {
    id: 'no fee is reserved',
    find: 'addTo(need, { native: config.feeReserve * BigInt(txSteps) })',
    replace: 'addTo(need, { native: 0n })',
  },
  {
    id: 'an intent with unresolved exposure is admitted again',
    find: 'if (referencesUnresolved(s, input.intentId))',
    replace: 'if (false)',
  },
  {
    id: 'a zero fee ceiling is accepted',
    find: 'input.maxSpendWei <= 0n',
    replace: 'input.maxSpendWei < 0n',
  },
  {
    id: 'a conflicting submission is accepted',
    find: 'if (first !== undefined && first !== digest) {',
    replace: 'if (false) {',
  },
  {
    id: 'admission ignores the lifecycle',
    find: 'if (!lifecycleAllows(trial, plan))\n      return',
    replace: 'if (false)\n      return',
  },
  {
    id: 'a step after an inclusion skips its stage boundary',
    find: '    if (atStageBoundary(plan)) {',
    replace: '    if (false) {',
  },
  {
    id: 'a stage advances on evidence read before its own inclusion',
    find: '      predatesInclusion(next, next.basisBlock, next.evidence) ??',
    replace: '',
  },
  {
    id: 'an inclusion leaves the ids its plan writes unmarked',
    find: '    if (candidate) raiseConflictMarks(s, candidate.writes, at.block);\n',
    replace: '',
  },
  {
    id: 'a candidate does not carry the ids its plan writes',
    find: '      writes: writesOf(plan),\n',
    replace: '      writes: [],\n',
  },
  {
    id: 'a release leaves the ids its plan writes unmarked',
    find: '      raiseConflictMarks(s, release.writes, release.after);\n',
    replace: '',
  },
  {
    id: 'a read at the head a release went out at counts as after it',
    find: 'release.after = Math.max(release.after + lag, s.head.number + lag + 1)',
    replace: 'release.after = Math.max(release.after + lag, s.head.number + lag)',
  },
  {
    id: 'a restored release is marked only up to the bound past what it saw',
    find: 'const lag = release.restored ? config.maxEvidenceAgeBlocks + 1 : 0',
    replace: 'const lag = release.restored ? config.maxEvidenceAgeBlocks : 0',
  },
  {
    id: 'a restored release trusts a restart lagging past the bound',
    find: 'release.after = Math.max(release.after + lag, s.head.number + lag + 1)',
    replace: 'release.after = Math.max(release.after, s.head.number + lag + 1)',
  },
  {
    id: 'a release is marked past the head it is answered at, not the highest seen',
    find: 'raiseConflictMarks(s, release.writes, release.after)',
    replace: 'raiseConflictMarks(s, release.writes, s.head.number + 1)',
  },
  {
    id: 'a release is marked while it may still leave',
    find: '      if (releaseInFlight(s, intentId)) continue;\n',
    replace: '',
  },
  {
    id: 'a release owes no mark until it is answered',
    find: '    else s.releases[plan.intentId] = releaseOf(s, plan);\n',
    replace: '',
  },
  {
    id: 'a conflict mark is not persisted',
    find: '      s.conflictMarks = Object.fromEntries(ledger.conflictMarks);\n',
    replace: '',
  },
  {
    id: 'a release owed before a restart is forgotten',
    find: '      for (const [intentId, release] of Object.entries(ledger.releases))\n        s.releases[intentId] = { ...release, restored: true };\n',
    replace: '',
  },
  {
    id: 'a conflict id that names an inherited property is admitted',
    find: '      liveAuthorityDefect(submitted.evidence, submitted.decision) ??\n      conflictsDefect(submitted.conflicts)',
    replace: '      liveAuthorityDefect(submitted.evidence, submitted.decision)',
  },
  {
    id: 'live evidence passes with malformed authority',
    file: 'src/validation.ts',
    find: '  const defect = authorityDefect(evidence, decision);\n  if (defect) return defect;\n',
    replace: '',
  },
  {
    id: 'an explicit empty evidence list is held to the live checks',
    file: 'src/validation.ts',
    find: 'if (!evidence?.length) return undefined',
    replace: 'if (evidence === undefined) return undefined',
  },
  {
    id: 'live evidence may name no basis',
    file: 'src/validation.ts',
    find: "  if (evidence.some((fact) => fact.basis === undefined)) return 'evidence names no basis';\n",
    replace: '',
  },
  {
    id: 'an id that is not a string is admitted',
    find: "    if (!ids.every((id) => typeof id === 'string')) return malformed('ids are not strings');\n",
    replace: '',
  },
  {
    id: 'a fee ceiling that is not an amount is admitted',
    find: "    if (submitted.maxSpendWei !== undefined && typeof submitted.maxSpendWei !== 'bigint')\n      return malformed('fee ceiling is not an amount');\n",
    replace: '',
  },
  {
    id: 'recovery races the superseding plan that cancels what it replaced',
    find: '    if (!recovering && !stale && retiredNextBy(s, entry)) return false;',
    replace: '',
  },
  {
    id: 'a submission the kernel is not taking goes unanswered',
    find: "      refuse(out, event.plan.intentId, asRefusal('lifecycle', lifecycle));",
    replace: '',
  },
  {
    id: 'a stage boundary is judged on the stage it finished before it parks',
    find: "      plan.phase = 'awaiting-advance'",
    replace:
      "      const refusal = stillAuthorized(s, plan)\n      if (refusal) return failPlan(s, out, { plan, reason: refusal })\n      plan.phase = 'awaiting-advance'",
  },
  {
    id: 'a plan parks at a stage boundary during recovery',
    find: "      if (s.lifecycle.kind === 'recovering')\n        return failPlan(s, out, { plan, reason: `recovering: ${s.lifecycle.reason}` });\n",
    replace: '',
  },
  {
    id: 'startup waits on its reads before recovering a foreign record',
    find: "if (Object.values(s.nonces).some((r) => r.foreign))\n      return enterRecovering(s, out, 'foreign nonce outstanding at start');",
    replace: '',
  },
  {
    id: 'a failed simulation proceeds',
    find: "if (!event.ok)\n      return failPlan(s, out, { plan: taken.plan, reason: 'simulation failed', code: 'reverted' });",
    replace: '',
  },
  {
    id: 'the final check at a typed signature is skipped',
    find: '      if (check) return applyFinalCheck(s, out, { plan, check });\n      plan.signatures',
    replace: '      plan.signatures',
  },
  {
    id: 'the final check at a signed transaction is skipped',
    find: '    if (check) return applyFinalCheck(s, out, { plan, check });\n    s.slot = event.request',
    replace:
      "    if (check && check.verdict !== 'fail') return applyFinalCheck(s, out, { plan, check })\n    s.slot = event.request",
  },
  {
    id: 'a signing-guard refusal the kernel no longer reproduces leaves its plan waiting',
    find: 'if (!check) return failPlan(s, out, { plan, reason: `sign refused: ${reason}` })',
    replace: 'if (!check) return',
  },
  {
    id: 'a revoking entry whose withdrawal the node rejected is not owed one',
    find: "entry.state === 'revoking' || ",
    replace: '',
  },
  {
    id: 'an accepted withdrawal counts as one that executed',
    find: '          record.resolution !== undefined &&\n          executedBy(record.resolution, c)',
    replace:
      "          (record.resolution === undefined\n            ? c.sent === 'accepted'\n            : executedBy(record.resolution, c))",
  },
  {
    id: 'a reverted winner counts as a withdrawal that executed',
    find: '          executedBy(record.resolution, c)',
    replace: '          record.resolution.winner === c.hash',
  },
  {
    id: 'a plan that fails while its commitment is revoking leaves it uncompensated',
    find: 'entry.intentId === plan.intentId && isHeld(entry.state)) entry.compensate = true',
    replace:
      'entry.intentId === plan.intentId && OPEN_ENTRY.has(entry.state)) entry.compensate = true',
  },
  {
    id: 'an executed withdrawal leaves the withdrawal clock running',
    find: '      else delete entry.owedSince',
    replace: '      else void 0',
  },
  {
    id: 'a withdrawal owed past the recovery bound leaves the kernel running',
    find: "if (overdue && s.lifecycle.kind === 'running')",
    replace: 'if (false)',
  },
  {
    id: 'a timed-out broadcast counts as rejected',
    find: 'if (found && answerable(found[1])) markUnknown(s, found[1])',
    replace: "if (found && answerable(found[1])) found[1].sent = 'rejected'",
  },
  {
    id: 'dispatch ignores an orphaned simulation',
    find: "(plan.sim && !canonical(s, plan.sim) ? 'simulation orphaned by a reorg' : undefined) ??",
    replace: 'undefined ??',
  },
  {
    id: 'dispatch ignores its time bound',
    find: 's.now - (plan.committedAt ?? s.now) > config.maxDispatchLagMs',
    replace: 'false',
  },
  {
    id: 'dispatch runs before its flush is acknowledged',
    find: '      if (!waitsOn(plan, event.seq)) continue;\n      const payload = plan.steps[plan.cursor]?.payload',
    replace:
      "      if (plan.status !== 'executing' || plan.phase !== 'commit') continue\n      const payload = plan.steps[plan.cursor]?.payload",
  },
  {
    id: 'recovery ignores its time bound',
    find: 'if (s.now - s.lifecycle.since >= config.recoveryBoundMs)',
    replace: 'if (false)',
  },
  {
    id: 'recovery ignores its attempt bound',
    find: '      if (!continued && entry.recoveryAttempts >= config.maxRecoveryAttempts)\n        return markExhausted(s, out, entry);\n',
    replace: '',
  },
  {
    id: 'a stuck nonce is never bid again',
    find: 'if (s.head.number - sent < config.stuckBlocks) continue',
    replace: 'continue',
  },
  {
    id: 'a failed recovery fill retries without a later head',
    find: 'record.failedFillHead !== undefined && (s.head?.number ?? 0) <= record.failedFillHead',
    replace: 'false',
  },
  {
    id: 'the reducer keeps references to its caller’s event',
    find: 'cloned = structuredClone(event)',
    replace: 'cloned = event',
  },
  {
    id: 'an inherited property is accepted as an id',
    find: '(id) => id !== undefined && id in Object.prototype',
    replace: '() => false',
  },
  {
    id: 'a foreign winner is not recorded as foreign',
    find: '    record.foreign = true;\n',
    replace: '',
  },
  {
    id: 'admission ignores our own final effects',
    find: 'capacityRefusal(trial, admitted) ??\n      staleBasis(',
    replace: 'capacityRefusal(trial, admitted) ??\n      ((..._: unknown[]) => undefined)(',
  },
  {
    id: 'a later step ignores our own final effects',
    find: 'return staleBasis(s, plan, specs)',
    replace: 'return void (s, plan, specs)',
  },
  {
    id: 'a decision is held to our own final effects by its latest read alone',
    find: 'const oldest = Math.min(plan.basisBlock, ...chainBlocks(plan.evidence))',
    replace: 'const oldest = plan.basisBlock',
  },
  {
    id: 'a commit that changes nothing durable is never flushed',
    find: 'if (digest === s.lastDurable && !awaited) return',
    replace: 'if (digest === s.lastDurable) return',
    coveredBy: {
      find: '    else s.releases[plan.intentId] = releaseOf(s, plan);\n',
      replace: '',
      why: 'a release records the conflict ids it owes, so its commit changes the ledger whenever a head has marked the last one',
    },
  },
  {
    id: 'startup suspends the dead-man switch',
    find: "if (lapsed) return enterRecovering(s, out, 'affirmation lapsed during startup');",
    replace: '',
  },
  {
    id: 'admission accepts a malformed basis or expiry',
    find: 'if (![input.basisBlock, input.notAfter, input.validUntil ?? 0].every(isBlockOrTime))',
    replace: 'if (false)',
  },
  {
    id: 'an advance accepts a malformed basis or expiry',
    find: 'if (!times.every(isBlockOrTime))',
    replace: 'if (false)',
  },
  {
    id: 'the clock accepts a malformed reading',
    find: 'if (!isBlockOrTime(event.now)) {',
    replace: 'if (false) {',
  },
  {
    id: 'headers are never pruned',
    find: '      pruneHeaders(s);\n',
    replace: '',
  },
  {
    id: 'headers above finality are pruned',
    find: 'Math.min(\n      s.finalized.number,\n      (s.head?.number ?? 0) - Math.max(config.maxSimLagBlocks, config.maxEvidenceAgeBlocks),\n    )',
    replace: '(s.head?.number ?? 0)',
  },
  {
    id: 'a vouched header from beyond the head is kept',
    find: ' || event.number > s.head.number)\n      return',
    replace: ') return',
  },
  {
    id: 'a header that contradicts a known one is not a reorg',
    find: 'if (known !== undefined && known !== hash) reorg(',
    replace: 'if (false) reorg(',
  },
  {
    id: 'a header stored evidence names is pruned',
    find: 'if (block < below && !pinned.has(block))',
    replace: 'if (block < below)',
  },
  {
    id: 'a retired entry keeps its headers',
    find: "        e.state === 'retired'\n          ? []",
    replace: '        false\n          ? []',
  },
  {
    id: 'retired entries are never dropped',
    find: '      pruneRetired(s);\n',
    replace: '',
  },
  {
    id: 'a retired entry is dropped before its retention window passes',
    find: 'head - (entry.retiredAt ?? head) < window',
    replace: 'false',
  },
  {
    id: 'a retired entry is dropped in the transition that retires it under a zero window',
    find: 'const window = Math.max(config.retiredRetentionBlocks, 1)',
    replace: 'const window = config.retiredRetentionBlocks',
  },
  {
    id: 'a retired entry is dropped while its own plan executes',
    find: 'if (namedIntents.has(entry.intentId) || namedIds.has(id)) continue',
    replace: 'if (namedIds.has(id)) continue',
  },
  {
    id: 'a retired entry is dropped while a recovery plan names it',
    find: '      ...working.flatMap((p) => (p.recovery?.entry === undefined ? [] : [p.recovery.entry])),\n',
    replace: '',
  },
  {
    id: 'a retired entry is dropped while a nonce candidate names it',
    find: 'r.candidates.flatMap((c) => [...c.creates, ...c.exposes, ...c.retires])',
    replace: '[]',
  },
  {
    id: 'finished plans are never pruned',
    find: '    pruneFinished(s);\n',
    replace: '',
  },
  {
    id: 'a plan an open nonce record names is pruned',
    find: '      ...candidates.map((c) => c.intentId),\n',
    replace: '',
  },
  {
    id: 'a self-call carrying calldata is read as a nonce fill',
    find: "mode === 'recovery' && payload.value === 0n && payload.data === '0x'",
    replace: "mode === 'recovery' && payload.value === 0n",
    coveredBy: {
      find: '!reading?.ok || !reading.retires.includes(id)',
      replace: '!reading?.ok',
      why: 'a fill reading retires nothing, so a stored neutralizer that is a self-call is refused for not retiring its entry',
    },
  },
  {
    id: 'the kernel starts on an account that has code',
    find: "if (event.accountCode !== '0x')",
    replace: 'if (false)',
  },
  {
    id: 'the account spelled in another case escapes the self-call rule',
    find: 'sameAddress(payload.to, config.account)',
    replace: 'payload.to === config.account',
  },
  {
    id: 'calldata that is not whole bytes of hex is read',
    find: "if (payload.kind === 'tx' && !isCalldata(payload.data))",
    replace: 'if (false)',
  },
  {
    id: 'digests distinguish hex case',
    find: '          data: step.payload.data.toLowerCase()',
    replace: '          data: step.payload.data',
  },
  {
    id: 'an observed expiry never lowers a deadline',
    find: '          ? Math.min(plan.notAfter, ...seen)',
    replace: '          ? plan.notAfter',
  },
  {
    id: 'an observed expiry relaxes a deadline',
    find: '          ? Math.min(plan.notAfter, ...seen)',
    replace: '          ? Math.max(plan.notAfter, ...seen)',
  },
  {
    id: 'an observed expiry lowers the deadline of a plan not resting on it',
    find: "      if (plan.status !== 'executing' || plan.evidence === undefined) continue;\n      const seen = plan.evidence.flatMap((fact) => expiries.get(fact.id) ?? []);\n      if (seen.length === 0) continue;\n      const settled = !plan.evidence.some((fact) => seenTwice.has(fact.id))",
    replace:
      "      if (plan.status !== 'executing') continue\n      const seen = [...expiries.values()]\n      if (seen.length === 0) continue\n      const settled = !plan.evidence?.some(fact => seenTwice.has(fact.id))",
  },
  {
    id: 'an expiry that is not a safe integer is trusted',
    find: "if (typeof expiry !== 'number' || !isBlockOrTime(expiry)) {",
    replace: "if (typeof expiry !== 'number') {",
  },
  {
    id: 'a malformed expiry leaves the last observation standing',
    find: "s.observations[id] = { id, unavailable: 'failed' }",
    replace: 'void id',
  },
  {
    id: 'a new plan ignores the expiries observed with it',
    find: 'notAfter: withDeadline(s, Math.min(input.notAfter, input.validUntil ?? NEVER), input.evidence),',
    replace: 'notAfter: Math.min(input.notAfter, input.validUntil ?? NEVER),',
  },
  {
    id: 'a new stage ignores the expiries observed with it',
    find: 'notAfter: withDeadline(s, Math.min(event.notAfter, validUntil ?? NEVER), event.evidence),',
    replace: 'notAfter: Math.min(event.notAfter, validUntil ?? NEVER),',
  },
  {
    id: 'a fact read below the evidence floor is admitted',
    find: "      if (chain && fact.basis.block < floor)\n        return asRefusal('evidence_too_old'",
    replace: "      if (false)\n        return asRefusal('evidence_too_old'",
  },
  {
    id: 'a pruned mark leaves the durable floor below it',
    find: '      s.evidenceFloor = Math.max(s.evidenceFloor, mark);\n',
    replace: '',
  },
  {
    id: 'marks are pruned after the flush that should record the floor',
    find: '    pruneConflictMarks(s);\n    flushIfChanged(s, out)',
    replace: '    flushIfChanged(s, out)\n    pruneConflictMarks(s)',
  },
  {
    id: 'a restart forgets the durable floor',
    find: '      s.evidenceFloor = ledger.evidenceFloor;\n',
    replace: '',
  },
  {
    id: 'a restored release is marked as if the restart missed no head',
    find: '        s.releases[intentId] = { ...release, restored: true }',
    replace: '        s.releases[intentId] = release',
  },
  {
    id: 'headers inside the evidence age bound are dropped below finality',
    find: 'Math.max(config.maxSimLagBlocks, config.maxEvidenceAgeBlocks)',
    replace: 'config.maxSimLagBlocks',
  },
  {
    id: 'an unknown send is rebroadcast past its deadline',
    find: "plan?.status === 'executing' && s.now < plan.notAfter && s.lifecycle.kind === 'running'",
    replace: "plan?.status === 'executing' && s.lifecycle.kind === 'running'",
  },
  {
    id: 'a plan that parks past its deadline waits for an advance',
    find: '      return lapsed ? failPlan(s, out, { plan, reason: lapsed }) : undefined',
    replace: '      return void lapsed',
    coveredBy: {
      find: '      if (reason && occupiesNonce(s, plan)) cancel(s, out, { plan, reason });\n',
      replace: '      if (reason && occupiesNonce(s, plan)) void 0\n',
      why: 'the clock cancels a step waiting in include at its deadline, before it can park',
    },
  },
  {
    id: 'an advance revives a plan parked past its deadline',
    find: '    if (lapsed) return failPlan(s, out, { plan, reason: lapsed });\n',
    replace: '',
  },
  {
    id: 'an equal re-read never keeps a resting plan alive',
    find: '      const refreshed = settled && resting(s, plan) ? reread(s, plan) : undefined',
    replace: '      const refreshed = undefined',
  },
  {
    id: 'an observation batch is judged before all of it is in',
    find: '      s.observations[id] = { id, version, expiry };\n',
    replace:
      "      s.observations[id] = { id, version, expiry }\n      for (const plan of Object.values(s.plans)) if (plan.status === 'executing' && plan.evidence?.some(f => f.id === id) && resting(s, plan)) plan.notAfter = reread(s, plan) ?? plan.notAfter\n",
  },
  {
    id: 'a batch reading a fact twice extends on its last reading',
    find: '      const settled = !plan.evidence.some((fact) => seenTwice.has(fact.id))',
    replace: '      const settled = true',
  },
  {
    id: 'a step landing again leaves its stage floor at the orphaned block',
    find: '    plan.lastInclusion = Math.max(plan.lastInclusion ?? 0, block);\n',
    replace: '',
  },
  {
    id: 'an equal re-read revives a resting plan past its deadline',
    find: "(plan.phase === 'include' || plan.phase === 'awaiting-advance') && s.now < plan.notAfter",
    replace: "plan.phase === 'include' || plan.phase === 'awaiting-advance'",
  },
  {
    id: 'a changed re-read keeps a resting plan alive',
    find: "seen && 'version' in seen && seen.version === fact.version ? seen.expiry : undefined",
    replace: "seen && 'version' in seen ? seen.expiry : undefined",
  },
  {
    id: 'the clock ends no plan at its deadline',
    find: '      if (reason && occupiesNonce(s, plan)) cancel(s, out, { plan, reason });\n      else if (reason) failPlan(s, out, { plan, reason })',
    replace: '      void reason',
  },
  {
    id: 'a new deadline starts at the latest expiry',
    find: 'deadline = Math.min(deadline, seen.expiry)',
    replace: 'deadline = Math.max(deadline, seen.expiry)',
  },
  {
    id: 'a plan bidding at its nonce reserves another fee',
    find: 'const committed = occupiesNonce(state, plan) ? plan.cursor + 1 : plan.cursor',
    replace: 'const committed = plan.cursor',
  },
  {
    id: 'a plan bidding again at its nonce is superseded',
    find: 'if (replaced && (occupiesNonce(s, replaced) || !biddingUncommitted(replaced)))',
    replace: 'if (replaced && !biddingUncommitted(replaced))',
  },
  {
    id: 'a resolved record is pruned before its plan reads the winner',
    find: '((p.terms?.nonce === record.nonce && occupiesNonce(s, p)) ||',
    replace: '(false ||',
    coveredBy: {
      find: '    progressPlans(s, out);\n    settleNonces(s)',
      replace: '    settleNonces(s)',
      why: 'plans read their winners before the records are settled, in the same transition',
    },
  },
  {
    id: 'a stop ends clean with a plan out at its nonce',
    find: "Object.values(s.plans).some((p) => p.status === 'executing' && occupiesNonce(s, p))",
    replace: 'false',
    coveredBy: {
      find: 'const openNonces = Object.keys(s.nonces).length > 0',
      replace: 'const openNonces = false',
      why: 'a plan out at a nonce keeps that nonce record open',
    },
  },
  {
    id: 'a re-bid escapes its decision deadline',
    find: 'if (plan.recovery || !biddingUncommitted(plan)) return undefined',
    replace: 'if (plan.recovery || occupiesNonce(s, plan)) return undefined',
    coveredBy: {
      find: '      if (reason && occupiesNonce(s, plan)) cancel(s, out, { plan, reason });\n',
      replace: '      if (reason && occupiesNonce(s, plan)) void 0\n',
      why: 'the clock cancels a plan out at its nonce at its deadline, before any re-bid',
    },
  },
  {
    id: 'a neutral re-bid escapes its evidence',
    find: 'if (!biddingUncommitted(plan) && !riskIncreasing(plan)) return undefined',
    replace: 'if (occupiesNonce(s, plan) && !riskIncreasing(plan)) return undefined',
  },
  {
    id: 'a stop leaves a re-bid bidding',
    find: "if (plan.status !== 'executing' || !biddingUncommitted(plan) || lifecycleAllows(s, plan))",
    replace:
      "if (plan.status !== 'executing' || occupiesNonce(s, plan) || lifecycleAllows(s, plan))",
    coveredBy: {
      find: '      cancel(s, out, { plan: step, reason: `recovering: ${s.lifecycle.reason}` });\n',
      replace: '',
      why: 'a re-bid only runs at a stuck nonce, which recovery cancels the step at in the same transition',
    },
  },
  {
    id: 'a stop fails a plan waiting in include',
    find: "if (plan.status !== 'executing' || !biddingUncommitted(plan) || lifecycleAllows(s, plan))",
    replace: "if (plan.status !== 'executing' || lifecycleAllows(s, plan))",
  },
  {
    id: 'a re-bid skips the checks of its first bid',
    find: "  const rebid = (s: KernelState, out: Command[], plan: Plan) => {\n    plan.phase = 'ready';\n    advance(s, out, plan)",
    replace:
      "  const rebid = (s: KernelState, out: Command[], plan: Plan) => {\n    plan.phase = 'await-slot'",
  },
  {
    id: 'a step bids before its predecessor executed',
    find: "    if (!predecessorsExecuted(s, plan)) return 'ready';\n",
    replace: '',
    coveredBy: {
      find: '      if (!predecessorsExecuted(s, plan)) return;\n',
      replace: '',
      why: 'a step waiting on its predecessor never simulates, so never reaches the slot',
    },
  },
  {
    id: 'a covered unknown still counts as uncertain',
    find: "  !record.candidates.some((d) => d.feeLevel > c.feeLevel && d.sent === 'accepted')",
    replace: '  true',
  },
  {
    id: 'an uncertain nonce is re-sent more than once',
    find: '!record.resent?.includes(c.hash)',
    replace: 'true',
  },
  {
    id: 'an uncertain nonce is bid over while its re-send is out',
    find: '    if (sending(s, record)) return false;\n',
    replace: '',
  },
  {
    id: 'a step re-bids while latched',
    find: "step.phase === 'include' && step.terms !== undefined && !step.terms.capped && !latched(s)",
    replace: "step.phase === 'include' && step.terms !== undefined && !step.terms.capped",
    coveredBy: {
      find: "return !plan.recovery && occupiesNonce(s, plan) && latched(s) ? 'include' : undefined",
      replace: 'return undefined',
      why: 'the slot holds a latched re-bid back too',
    },
  },
  {
    id: 'an acceptance keeps the age of an earlier uncertainty',
    find: '    delete candidate.unknownSince;\n',
    replace: '',
  },
  {
    id: 'the bytes of a recovery bid at a resolved nonce are handed off',
    find: "    if (resent?.[0].resolution) return 'its nonce resolved';\n",
    replace: '',
  },
  {
    id: 'a step at its cap bids again',
    find: '    terms.capped = true;\n',
    replace: '',
  },
  {
    id: 'a plan waiting in ready bids before its resolved nonce settles it',
    find: "      if (record && resolution) settleByWinner(s, out, { plan, record, resolution });\n      else if (plan.phase === 'ready') advance(s, out, plan)",
    replace:
      "      if (plan.phase === 'ready') advance(s, out, plan)\n      else if (record && resolution) settleByWinner(s, out, { plan, record, resolution })",
  },
  {
    id: 'hand-off ignores the deadline of a plan its evidence does not bind',
    find: '    expired(s, plan) ??\n    stillAuthorized(s, plan) ??',
    replace: '    stillAuthorized(s, plan) ??',
  },
  {
    id: 'a cancel whose step executed still ends cancelled',
    find: '&& !plan.neutralized && included.length === 0)',
    replace: '&& !plan.neutralized)',
  },
  {
    id: 'a compensating notice says cancelled',
    find: "    notify(out, plan.intentId, { notice: 'compensating', reason });\n",
    replace:
      "    emit(out, { type: 'notify', intentId: plan.intentId, notice: 'compensating', reason, ...(plan.cancelled && { code: 'cancelled' }) })\n",
  },
  {
    id: 'the fee ceiling fails its recovery',
    find: '    terms.capped = true;\n',
    replace:
      "    if (plan.recovery) return failPlan(s, out, { plan, reason: 'ceiling' })\n    terms.capped = true\n",
  },
  {
    id: 'a rejected candidate re-sent at the ceiling stays rejected',
    find: "candidate.sent === 'unsent' || candidate.sent === 'rejected'",
    replace: "candidate.sent === 'unsent'",
  },
  {
    id: 'a cancel whose compensation acted ends cancelled',
    find: '    if (owner) owner.neutralized = true;\n',
    replace: '',
  },
  {
    id: 'a refreshed observation outlives what the decision is valid until',
    find: '          : Math.min(refreshed, plan.validUntil ?? NEVER)',
    replace: '          : refreshed',
  },
  {
    id: 'recovery fills a step it never cancelled',
    find: '      cancel(s, out, { plan: step, reason: `recovering: ${s.lifecycle.reason}` });\n',
    replace: '',
  },
  {
    id: 'an advance that names no validity drops the one its plan was decided with',
    find: 'const validUntil = event.validUntil ?? plan.validUntil',
    replace: 'const validUntil = event.validUntil',
  },
  {
    id: 'a recovery bid rejected at its own nonce waits there forever',
    find: '      if (rejectedOnly(record)) {\n        rebidRejected(s, out, record);\n        continue;\n      }',
    replace: '      if (rejectedOnly(record)) continue',
  },
  {
    id: 'a restart revives the age of an unknown that was covered',
    find: 'const aged = unknownSince !== undefined && uncovered(record, c)',
    replace: 'const aged = unknownSince !== undefined',
  },
  {
    id: 'an out-of-range maxSimLagBlocks is trusted as given',
    file: 'src/validation.ts',
    find: '  maxSimLagBlocks: [0, MAX_BLOCKS],\n',
    replace: '',
  },
  {
    id: 'an out-of-range stuckBlocks is trusted as given',
    file: 'src/validation.ts',
    find: '  stuckBlocks: [1, MAX_BLOCKS],\n',
    replace: '',
  },
  {
    id: 'an out-of-range latchBoundBlocks is trusted as given',
    file: 'src/validation.ts',
    find: '  latchBoundBlocks: [0, MAX_BLOCKS],\n',
    replace: '',
  },
  {
    id: 'an out-of-range recoveryBoundMs is trusted as given',
    file: 'src/validation.ts',
    find: '  recoveryBoundMs: [1, MAX_INTEGER],\n',
    replace: '',
  },
  {
    id: 'an out-of-range revokeAfterStaleMs is trusted as given',
    file: 'src/validation.ts',
    find: '  revokeAfterStaleMs: [1, MAX_INTEGER],\n',
    replace: '',
  },
  {
    id: 'an out-of-range maxRecoveryAttempts is trusted as given',
    file: 'src/validation.ts',
    find: '  maxRecoveryAttempts: [1, MAX_INTEGER],\n',
    replace: '',
  },
  {
    id: 'an out-of-range maxDispatchLagMs is trusted as given',
    file: 'src/validation.ts',
    find: '  maxDispatchLagMs: [1, MAX_INTEGER],\n',
    replace: '',
  },
  {
    id: 'an out-of-range pollMs is trusted as given',
    file: 'src/validation.ts',
    find: '  pollMs: [1, MAX_TIMER_MS],\n',
    replace: '',
  },
  {
    id: 'an out-of-range effectTimeoutMs is trusted as given',
    file: 'src/validation.ts',
    find: '  effectTimeoutMs: [1, MAX_TIMER_MS],\n',
    replace: '',
  },
  {
    id: 'an out-of-range reorgDepth is trusted as given',
    file: 'src/validation.ts',
    find: '  reorgDepth: [1, MAX_BLOCKS],\n',
    replace: '',
  },
  {
    id: 'a fee reserve that funds nothing is trusted as given',
    file: 'src/validation.ts',
    find: "typeof config.feeReserve === 'bigint' && config.feeReserve > 0n",
    replace: 'true',
  },
  {
    id: 'live evidence may rest on offchain facts alone',
    file: 'src/validation.ts',
    find: "  if (!evidence.some(isChainFact)) return 'evidence names no block';\n",
    replace: '',
  },
  {
    id: 'a dependent step creates a commitment outside its envelope',
    find: 'if (!plan.envelope.ids.includes(c.id) || admitted?.intentId !== plan.intentId) {',
    replace: 'if (!admitted) {',
  },
  {
    id: "a dependent step creates another plan's commitment in its envelope",
    find: 'if (!plan.envelope.ids.includes(c.id) || admitted?.intentId !== plan.intentId) {',
    replace: 'if (!plan.envelope.ids.includes(c.id) || !admitted) {',
  },
  {
    id: 'a dependent step creates its own commitment outside its envelope',
    find: 'if (!plan.envelope.ids.includes(c.id) || admitted?.intentId !== plan.intentId) {',
    replace: 'if (admitted?.intentId !== plan.intentId) {',
  },
  {
    id: "a dependent step's later creations go unchecked",
    find: 'for (const c of reading.creates) {\n      const admitted = s.entries[c.id]',
    replace:
      'for (const c of reading.creates.slice(0, 1)) {\n      const admitted = s.entries[c.id]',
  },
  {
    id: 'a dependent step re-creates a commitment that is already out',
    find: "if (admitted.state !== 'intended') return",
    replace: 'if (false) return',
  },
  {
    id: 'a dependent step creates a commitment past its admitted expiry',
    find: 'c.expiry > admitted.spec.expiry || ',
    replace: '',
  },
  {
    id: 'a dependent step creates a commitment beyond its admitted cap',
    find: ' || c.cap > admitted.spec.cap',
    replace: '',
  },
  {
    id: 'a dependent step creates a commitment beyond its admitted resources',
    find: 'c.cap > admitted.spec.cap || larger',
    replace: 'c.cap > admitted.spec.cap',
  },
  {
    id: 'a dependent step adds a resource its plan never reserved',
    find: '(admitted.spec.resources[key] ?? 0n)',
    replace: '(admitted.spec.resources[key] ?? amount)',
  },
  {
    id: "a dependent step's reserved resources count as none",
    find: '(admitted.spec.resources[key] ?? 0n)',
    replace: '0n',
  },
  {
    id: 'a plan takes the slot while another holds it',
    find: '    if (s.slot !== undefined) return;\n',
    replace: '',
  },
  {
    id: 'a plan that stopped executing takes the slot',
    find: ".filter((p) => p.status === 'executing' && p.phase === 'await-slot')",
    replace: ".filter(p => p.phase === 'await-slot')",
  },
  {
    id: 'a plan in another phase takes the slot',
    find: ".filter((p) => p.status === 'executing' && p.phase === 'await-slot')",
    replace: ".filter(p => p.status === 'executing' && p.phase !== 'include')",
  },
  {
    id: 'a step parked in ready takes the slot',
    find: ".filter((p) => p.status === 'executing' && p.phase === 'await-slot')",
    replace: ".filter(p => p.status === 'executing' && ['await-slot', 'ready'].includes(p.phase))",
  },
  {
    id: 'a plan awaiting its flush takes the slot',
    find: ".filter((p) => p.status === 'executing' && p.phase === 'await-slot')",
    replace: ".filter(p => p.status === 'executing' && ['await-slot', 'commit'].includes(p.phase))",
  },
  {
    id: 'a plan awaiting its broadcast answer takes the slot',
    find: ".filter((p) => p.status === 'executing' && p.phase === 'await-slot')",
    replace: ".filter(p => p.status === 'executing' && ['await-slot', 'expose'].includes(p.phase))",
  },
  {
    id: 'a step takes the slot ahead of recovery',
    find: '\n      .toSorted((a, b) => Number(b.recovery !== undefined) - Number(a.recovery !== undefined))',
    replace: '',
  },
  {
    id: 'the slot skips the decision checks',
    find: '      const refusal = stillAuthorized(s, plan) ?? reauthorized(s, plan);\n      if (refusal) {',
    replace: '      const refusal = reauthorized(s, plan)\n      if (refusal) {',
  },
  {
    id: 'the slot skips the policy in force',
    find: '      const refusal = stillAuthorized(s, plan) ?? reauthorized(s, plan);\n      if (refusal) {',
    replace: '      const refusal = stillAuthorized(s, plan)\n      if (refusal) {',
  },
  {
    id: 'a release at the slot follows the transaction path',
    find: "      if (step.kind === 'release') {\n        commit(s, out, { plan })",
    replace: '      if (false) {\n        commit(s, out, { plan })',
  },
  {
    id: 'a release that takes the slot leaves it open to the next plan',
    find: '        commit(s, out, { plan });\n        return;\n',
    replace: '        commit(s, out, { plan })\n        continue\n',
  },
  {
    id: 'a stale simulation is asked to sign',
    find: "      if (!simFresh(s, plan)) {\n        plan.phase = 'ready'",
    replace: "      if (false) {\n        plan.phase = 'ready'",
  },
  {
    id: 'the slot skips the check of a recorded nonce',
    find: 'const unbound = targetRefusal(s, plan, plan.terms?.generation)',
    replace: 'const unbound = undefined',
  },
  {
    id: 'the slot asks a step that must wait to sign',
    find: '      const wait = waitingPhase(s, plan);\n',
    replace: '      const wait = undefined\n',
  },
  {
    id: 'a first bid starts above the first fee level',
    find: 's.nonces[nonce]?.candidates.map((c) => c.feeLevel) ?? []',
    replace: 's.nonces[nonce]?.candidates.map(c => c.feeLevel) ?? [1]',
  },
  {
    id: 'a bid is asked for before the next nonce is known',
    find: '      if (nonce === undefined) continue;\n',
    replace: '',
  },
  {
    id: 'a replacement bids at the first fee level',
    find: 'const feeLevel =\n        1 + Math.max(0, ...(s.nonces[nonce]?.candidates.map((c) => c.feeLevel) ?? []))',
    replace: 'const feeLevel = 1',
  },
  {
    id: 'a bid is asked for without a usable fee',
    find: 'if (fee === undefined) {',
    replace: 'if (false) {',
  },
  {
    id: 'the slot asks a second plan to sign in one pass',
    find: 'return askToSign(s, out, { plan, terms: { nonce, feeLevel, fee } })',
    replace: 'askToSign(s, out, { plan, terms: { nonce, feeLevel, fee } })',
  },
  {
    id: 'a recovery candidate is priced as a step',
    find: "const kind: CandidateKind = plan.recovery?.kind ?? 'step'",
    replace: "const kind: CandidateKind = 'step'",
  },
  {
    id: 'a step is priced as recovery',
    find: "const kind: CandidateKind = plan.recovery?.kind ?? 'step'",
    replace: "const kind: CandidateKind = plan.recovery?.kind ?? 'neutralizer'",
  },
  {
    id: 'the fee policy is told head zero',
    find: 'head: s.head?.number ?? 0,',
    replace: 'head: 0,',
  },
  {
    id: 'the fee policy is told its plan was admitted at head zero',
    find: 'admittedHead: plan.admittedHead ?? 0',
    replace: 'admittedHead: 0',
  },
  {
    id: 'a recovery candidate is told the current head as its admission head',
    find: 'admittedHead: plan.admittedHead ?? 0',
    replace: 'admittedHead: plan.admittedHead ?? s.head?.number ?? 0',
  },
  {
    id: 'the fee policy is told the current head as the admission head',
    find: 'admittedHead: plan.admittedHead ?? 0',
    replace: 'admittedHead: s.head?.number ?? 0',
  },
  {
    id: 'the fee policy is told the admission head as the current head',
    find: 'head: s.head?.number ?? 0,',
    replace: 'head: plan.admittedHead ?? 0,',
  },
  {
    id: 'a plan ceiling above the policy ceiling raises it',
    find: ' && plan.maxSpendWei < config.feeReserve',
    replace: '',
  },
  {
    id: 'a plan ceiling below the policy ceiling is ignored',
    find: "kind === 'step' && plan.maxSpendWei !== undefined && plan.maxSpendWei < config.feeReserve",
    replace: 'false',
  },
  {
    id: 'a fee policy that throws prices a step at the ceiling',
    find: "    } catch {\n      return kind === 'step' ? undefined : ceiling",
    replace: '    } catch {\n      return ceiling',
  },
  {
    id: 'a fee policy that throws leaves recovery unpriced',
    find: "    } catch {\n      return kind === 'step' ? undefined : ceiling",
    replace: '    } catch {\n      return undefined',
  },
  {
    id: 'a non-positive fee is signed',
    find: "    if (proposed <= 0n) return kind === 'step' ? undefined : ceiling;\n",
    replace: '',
  },
  {
    id: 'a non-positive fee prices a step at the ceiling',
    find: "if (proposed <= 0n) return kind === 'step' ? undefined : ceiling",
    replace: 'if (proposed <= 0n) return ceiling',
  },
  {
    id: 'a non-positive fee leaves recovery unpriced',
    find: "if (proposed <= 0n) return kind === 'step' ? undefined : ceiling",
    replace: 'if (proposed <= 0n) return undefined',
  },
  {
    id: 'the fee policy is told every candidate is a step',
    find: '    const context = {\n      kind,\n',
    replace: "    const context = {\n      kind: 'step' as CandidateKind,\n",
  },
  {
    id: 'the fee policy is told nonce zero',
    find: '      kind,\n      nonce,\n',
    replace: '      kind,\n      nonce: 0,\n',
  },
  {
    id: 'the fee policy is told the first level',
    find: '      nonce,\n      level,\n',
    replace: '      nonce,\n      level: 1,\n',
  },
  {
    id: 'every fee is priced at the ceiling',
    find: 'return proposed < ceiling ? proposed : ceiling',
    replace: 'return ceiling',
  },
  {
    id: 'a fee above the ceiling is signed',
    find: 'return proposed < ceiling ? proposed : ceiling',
    replace: 'return proposed',
  },
  {
    id: 'the commit point carries a signature the plan never produced',
    find: 'if (reading.carries.some((signature) => !plan.signatures.includes(signature))) {',
    replace: 'if (false) {',
  },
  {
    id: 'the commit point exposes a commitment the plan has not signed',
    find: "if (!reading.exposes.every((id) => ours(id, ['signed', 'exposed', 'live']))) {",
    replace: 'if (false) {',
  },
  {
    id: 'the commit point re-creates a commitment that is already out',
    find: "if (!reading.creates.every((c) => ours(c.id, ['intended', 'signed']) || recreates(c.id))) {",
    replace: 'if (false) {',
  },
  {
    id: 'the commit point lets a first bid create only through the creator re-bid',
    find: "reading.creates.every((c) => ours(c.id, ['intended', 'signed']) || recreates(c.id))",
    replace: 'reading.creates.every(c => recreates(c.id))',
  },
  {
    id: 'the commit point refuses every creator re-bid',
    find: "reading.creates.every((c) => ours(c.id, ['intended', 'signed']) || recreates(c.id))",
    replace: "reading.creates.every(c => ours(c.id, ['intended', 'signed']))",
  },
  {
    id: 'a creator re-bids a commitment that is no longer only exposed',
    find: "        ours(id, ['exposed']) &&\n",
    replace: '',
  },
  {
    id: 'a creator re-bid counts every candidate at its nonce as a creator',
    find: 'candidates.filter((c) => c.creates.includes(id))',
    replace: 'candidates',
  },
  {
    id: 'a step that has created nothing at its nonce passes as a creator re-bid',
    find: '        creating.length > 0 &&\n',
    replace: '',
  },
  {
    id: 'the commit point refuses to expose a signed commitment',
    find: "ours(id, ['signed', 'exposed', 'live'])",
    replace: "ours(id, ['exposed', 'live'])",
  },
  {
    id: 'the commit point refuses to expose an exposed commitment again',
    find: "ours(id, ['signed', 'exposed', 'live'])",
    replace: "ours(id, ['signed', 'live'])",
  },
  {
    id: 'the commit point refuses to release a live commitment',
    find: "ours(id, ['signed', 'exposed', 'live'])",
    replace: "ours(id, ['signed', 'exposed'])",
  },
  {
    id: 'the commit point exposes a retired commitment',
    find: "ours(id, ['signed', 'exposed', 'live'])",
    replace: "ours(id, ['signed', 'exposed', 'live', 'retired'])",
  },
  {
    id: 'a first bid cannot create an intended commitment',
    find: "ours(c.id, ['intended', 'signed'])",
    replace: "ours(c.id, ['signed'])",
  },
  {
    id: 'a first bid cannot create a commitment its plan signed',
    find: "ours(c.id, ['intended', 'signed'])",
    replace: "ours(c.id, ['intended'])",
  },
  {
    id: 'a first bid re-creates a live commitment',
    find: "ours(c.id, ['intended', 'signed'])",
    replace: "ours(c.id, ['intended', 'signed', 'live'])",
  },
  {
    id: 'a first bid re-creates a commitment being revoked',
    find: "ours(c.id, ['intended', 'signed'])",
    replace: "ours(c.id, ['intended', 'signed', 'revoking'])",
  },
  {
    id: 'a first bid re-creates a retired commitment',
    find: "ours(c.id, ['intended', 'signed'])",
    replace: "ours(c.id, ['intended', 'signed', 'retired'])",
  },
  {
    id: 'a creator re-bids a commitment being revoked',
    find: "ours(id, ['exposed'])",
    replace: "ours(id, ['exposed', 'revoking'])",
  },
  {
    id: 'a creator re-bids a retired commitment',
    find: "ours(id, ['exposed'])",
    replace: "ours(id, ['exposed', 'retired'])",
  },
  {
    id: 'the commit point checks only the first signature a reading carries',
    find: 'reading.carries.some((signature) => !plan.signatures.includes(signature))',
    replace: 'reading.carries.slice(0, 1).some(signature => !plan.signatures.includes(signature))',
  },
  {
    id: 'the commit point checks only the first commitment a reading exposes',
    find: "reading.exposes.every((id) => ours(id, ['signed', 'exposed', 'live']))",
    replace: "reading.exposes.slice(0, 1).every(id => ours(id, ['signed', 'exposed', 'live']))",
  },
  {
    id: 'the commit point checks only the first commitment a reading creates',
    find: "reading.creates.every((c) => ours(c.id, ['intended', 'signed']) || recreates(c.id))",
    replace:
      "reading.creates.slice(0, 1).every(c => ours(c.id, ['intended', 'signed']) || recreates(c.id))",
  },
  {
    id: 'the commit point checks only the first commitment a reading retires',
    find: 'reading.retires.every((id) => owned(s, id))',
    replace: 'reading.retires.slice(0, 1).every(id => owned(s, id))',
  },
  {
    id: 'a creator re-bid checks only the first creator at its nonce',
    find: 'creating.every((c) => c.intentId === plan.intentId && c.step === plan.cursor)',
    replace:
      'creating.slice(0, 1).every(c => c.intentId === plan.intentId && c.step === plan.cursor)',
  },
  {
    id: 'a creator re-bid checks only the first nonce that created its commitment',
    find: 'creators.every((n) => n === nonce)',
    replace: 'creators.slice(0, 1).every(n => n === nonce)',
  },
  {
    id: 'a dependent step checks only the first resource it creates',
    find: 'Object.entries(c.resources).some(',
    replace: 'Object.entries(c.resources).slice(0, 1).some(',
  },
  {
    id: 'live evidence checks only its first fact for a basis',
    file: 'src/validation.ts',
    find: 'evidence.some((fact) => fact.basis === undefined)',
    replace: 'evidence.slice(0, 1).some(fact => fact.basis === undefined)',
  },
  {
    id: 'live evidence looks for a block only in its first fact',
    file: 'src/validation.ts',
    find: 'evidence.some(isChainFact)',
    replace: 'evidence.slice(0, 1).some(isChainFact)',
  },
  {
    id: "a replacement's fee level counts only the first candidate at its nonce",
    find: 's.nonces[nonce]?.candidates.map((c) => c.feeLevel)',
    replace: 's.nonces[nonce]?.candidates.slice(0, 1).map(c => c.feeLevel)',
  },
  {
    id: "a creation's expiry is bounded by its admitted cap",
    find: 'c.expiry > admitted.spec.expiry || ',
    replace: 'c.expiry > admitted.spec.cap || ',
  },
  {
    id: "a creation's cap is bounded by its admitted expiry",
    find: ' || c.cap > admitted.spec.cap',
    replace: ' || c.cap > admitted.spec.expiry',
  },
  {
    id: "a creation's resource is bounded by its admitted cap",
    find: '(admitted.spec.resources[key] ?? 0n)',
    replace: 'admitted.spec.cap',
  },
  {
    id: 'the fee policy is told the level as the nonce and the nonce as the level',
    find: '      nonce,\n      level,\n      head: s.head?.number ?? 0,',
    replace: '      nonce: level,\n      level: nonce,\n      head: s.head?.number ?? 0,',
  },
  {
    id: 'the slot prices a bid with its nonce and level swapped',
    find: 'feeFor(s, plan, { nonce, level: feeLevel })',
    replace: 'feeFor(s, plan, { nonce: feeLevel, level: nonce })',
  },
  {
    id: 'the commit point compares the envelope against the committed total the wrong way round',
    find: 'if (exceeds(plan.envelope.consumes, committed))',
    replace: 'if (exceeds(committed, plan.envelope.consumes))',
  },
  {
    id: 'the slot considers only the first waiting plan',
    find: 'for (const plan of waiting) {',
    replace: 'for (const plan of waiting.slice(0, 1)) {',
  },
  {
    id: 'recovery takes the slot behind a step',
    find: 'Number(b.recovery !== undefined) - Number(a.recovery !== undefined)',
    replace: 'Number(a.recovery !== undefined) - Number(b.recovery !== undefined)',
  },
  {
    id: 'the commit point exposes an unsigned commitment',
    find: "ours(id, ['signed', 'exposed', 'live'])",
    replace: "ours(id, ['intended', 'signed', 'exposed', 'live'])",
  },
  {
    id: 'the commit point exposes a commitment being revoked',
    find: "ours(id, ['signed', 'exposed', 'live'])",
    replace: "ours(id, ['signed', 'exposed', 'live', 'revoking'])",
  },
  {
    id: 'a first bid re-creates an exposed commitment',
    find: "ours(c.id, ['intended', 'signed'])",
    replace: "ours(c.id, ['intended', 'signed', 'exposed'])",
  },
  {
    id: 'a creator re-bids a commitment already live',
    find: "ours(id, ['exposed'])",
    replace: "ours(id, ['exposed', 'live'])",
  },
  {
    id: "the commit point takes another plan's commitment as its own",
    find: 'return entry?.intentId === plan.intentId && states.includes(entry.state)',
    replace: 'return entry !== undefined && states.includes(entry.state)',
  },
  {
    id: 'the commit point takes its commitment as its own in any state',
    find: 'return entry?.intentId === plan.intentId && states.includes(entry.state)',
    replace: 'return entry?.intentId === plan.intentId',
  },
  {
    id: 'a creator re-bid passes beside a creator of another plan at its nonce',
    find: 'creating.every((c) => c.intentId === plan.intentId && c.step === plan.cursor)',
    replace: 'creating.every(c => c.step === plan.cursor)',
  },
  {
    id: 'a creator re-bid passes beside a creator of another step at its nonce',
    find: 'creating.every((c) => c.intentId === plan.intentId && c.step === plan.cursor)',
    replace: 'creating.every(c => c.intentId === plan.intentId)',
  },
  {
    id: 'a creator re-bid passes for a commitment created at another nonce',
    find: "required(s.entries[id], 's.entries[id]').creators.every((n) => n === nonce)",
    replace: 'true',
  },
  {
    id: 'the commit point retires a commitment the kernel does not own',
    find: "if (!reading.retires.every((id) => owned(s, id)))\n      return 'neutralizes",
    replace: "if (false)\n      return 'neutralizes",
  },
  {
    id: 'a re-bid counts its step consumption twice at the commit point',
    find: 'if (stepCandidates(s, plan).length === 0) addTo(committed, reading.consumes)',
    replace: 'addTo(committed, reading.consumes)',
  },
  {
    id: 'the commit point lets committed consumption exceed the envelope',
    find: "if (exceeds(plan.envelope.consumes, committed)) return 'consumes beyond the admitted envelope'",
    replace: "if (false) return 'consumes beyond the admitted envelope'",
    coveredBy: {
      find: 'if (exceeds(unallocated(plan), reading.consumes)) {',
      replace: 'if (false) {',
      why: 'known steps sum to the envelope, and a dependent step is built within what they leave unallocated',
    },
  },
  {
    id: 'the commit point forgets the consumption its plan already committed',
    find: 'const committed: Record<string, bigint> = { ...plan.committedConsumes }',
    replace: 'const committed: Record<string, bigint> = {}',
    coveredBy: {
      find: 'if (exceeds(unallocated(plan), reading.consumes)) {',
      replace: 'if (false) {',
      why: 'a dependent step is built within what the plan has not yet committed or allocated',
    },
  },
  {
    id: "the commit point leaves a first bid's consumption uncounted",
    find: '    if (stepCandidates(s, plan).length === 0) addTo(committed, reading.consumes);\n',
    replace: '',
    coveredBy: {
      find: 'if (exceeds(unallocated(plan), reading.consumes)) {',
      replace: 'if (false) {',
      why: 'a dependent step is built within what the plan has not yet committed or allocated',
    },
  },
  {
    id: 'an event that is not a record reaches its handler',
    find: 'known && Object.hasOwn(handlers, received.type) ? received : UNKNOWN',
    replace: 'received',
  },
  {
    id: 'an event typed as an inherited property reaches a prototype method',
    find: 'Object.hasOwn(handlers, received.type)',
    replace: 'received.type in handlers',
  },
  {
    id: 'an event with a malformed envelope reaches its handler',
    find: 'if (cloned && defect) refuseMalformed',
    replace: 'if (false) refuseMalformed',
  },
  {
    id: 'a malformed submission is ignored instead of refused',
    find: "      return refuse(out, event.plan.intentId, asRefusal('malformed', reason));\n",
    replace: '',
  },
  {
    id: 'a malformed advance naming an inherited property is answered',
    find: "      typeof event.intentId === 'string' &&\n      !(event.intentId in Object.prototype)\n",
    replace: "      typeof event.intentId === 'string'\n",
  },
  {
    id: 'an uncloneable submission reads the intent id of a missing plan',
    find: "typeof event.plan?.intentId === 'string')\n      return refuse(out, event.plan.intentId, asRefusal('malformed', UNSTORABLE))",
    replace:
      "typeof event.plan.intentId === 'string')\n      return refuse(out, event.plan.intentId, asRefusal('malformed', UNSTORABLE))",
  },
  {
    id: 'a submission without a plan record passes the envelope',
    file: 'src/validation.ts',
    find: "    return 'plan names no intent id';",
    replace: '    return undefined;',
  },
  {
    id: 'observations holding a non-record pass the envelope',
    file: 'src/validation.ts',
    find: 'isPlainList(observations) && observations.every(isObject)',
    replace: 'isPlainList(observations)',
  },
  {
    id: 'an observation batch without observations passes the envelope',
    file: 'src/validation.ts',
    find: "(event.type !== 'Observed' && observations === undefined)",
    replace: '(observations === undefined)',
  },
  {
    id: 'observe forwards a request of a type the bot may not send',
    file: 'src/observe.ts',
    find: 'if (!isObject(received) || !REQUESTS.has(received.type))',
    replace: 'if (!isObject(received))',
  },
  {
    id: 'observe reads the type of a request that is not a record',
    file: 'src/observe.ts',
    find: 'if (!isObject(received) || !REQUESTS.has(received.type))',
    replace: 'if (!REQUESTS.has(received.type))',
  },
  {
    id: 'observe seeds a request the kernel will refuse',
    file: 'src/observe.ts',
    find: '  if (!admissible(request)) return { state: unseeded(state, request), request };\n',
    replace: '',
  },
  {
    id: 'observe seeds a request whose evidence is malformed',
    file: 'src/observe.ts',
    find: 'return !rests || liveAuthorityDefect(rests.evidence, rests.decision) === undefined;',
    replace: 'return true;',
  },
  {
    id: 'observe gives a refused submission no place among the answers',
    file: 'src/observe.ts',
    find: "request.type === 'Submit' && typeof request.plan?.intentId === 'string'\n    ? {",
    replace: 'false\n    ? {',
  },
  {
    id: 'observe reads the intent id of a missing plan',
    file: 'src/observe.ts',
    find: "request.type === 'Submit' && typeof request.plan?.intentId === 'string'\n    ? {",
    replace: "request.type === 'Submit' && typeof request.plan.intentId === 'string'\n    ? {",
  },
  {
    id: 'a discriminant that is not text is coerced to a type',
    find: "isObject(received) && typeof received.type === 'string'",
    replace: 'isObject(received)',
  },
  {
    id: 'an advance whose stage is not a number reaches its handler',
    file: 'src/validation.ts',
    find: "  if (event.type === 'Advance' && typeof stage !== 'number') return 'stage is not a number';\n",
    replace: '',
  },
  {
    id: 'a halt reason that is not text is formatted',
    find: "typeof event.reason === 'string' ? event.reason : MALFORMED_HALT",
    replace: 'event.reason',
  },
  {
    id: 'a null optional id reads as omitted',
    find: '[submitted.submissionId, submitted.supersedes].filter(\n      (id) => id !== undefined,\n    )',
    replace: "[submitted.submissionId ?? '', submitted.supersedes ?? '']",
  },
  {
    id: 'an observation id that is not text is coerced',
    find: "typeof id === 'string' && id in s.observations",
    replace: 'id in s.observations',
  },
  {
    id: 'a submission naming no intent id passes the envelope',
    file: 'src/validation.ts',
    find: "!(isObject(plan) && typeof plan.intentId === 'string')",
    replace: '!isObject(plan)',
  },
  {
    id: 'an event whose type the clone drops reaches its handler',
    find: 'if (cloned && cloned.type !== event.type) {',
    replace: 'if (false) {',
  },
  {
    id: 'observe judges the request it received rather than the one the kernel reads',
    file: 'src/observe.ts',
    find: '    return structuredClone(request);',
    replace: '    return request;',
  },
  {
    id: 'observe holds an answer slot for a request whose type the clone drops',
    file: 'src/observe.ts',
    find: '  if (request.type !== received.type) return { state, request: MALFORMED };\n',
    replace: '',
  },
  {
    id: 'observe holds no answer slot for a submission the kernel refuses as uncloneable',
    file: 'src/observe.ts',
    find: 'if (!request) return { state: unseeded(state, received), request: received };',
    replace: 'if (!request) return { state, request: received };',
  },
];
