import { createHash } from 'node:crypto'
import {
  missingBatchConsumerRequirements,
  slotLabel,
  type candidates,
  type MissingConsumerRequirement,
} from './candidates.ts'
import { checks, mainChecks, partitionRequiredMainChecks } from './delivery.ts'
import { matchesTask } from './queue.ts'
import { consumerVerificationIdRe, normalizeRepoSlug, repoPolicy } from './repoPolicy.ts'
import { row } from './src/mobileData.ts'
import { moveStage, type StageIO } from './stage.ts'
import { missingRequiredTestCitations, requiredConsumersFor } from './triage.ts'

type Queue = ReturnType<typeof candidates>
type Landing = { number: number; landed: string; head: string; reverifyOnDescendant?: boolean }
type Acceptance = Landing & {
  count: number
  evidence: string
  issueDigest: string
  revalidate?: boolean
  gate?: string
  verifiedConsumers?: readonly string[]
}

export type DirectVerifyOptions = {
  repo?: string
  branch?: string
  requiredMainWorkflows?: readonly string[]
  requiredMainChecks?: readonly string[]
}

function batchBaseGatesPassed(queue: Queue, batch: ReturnType<Queue['batches']>[number], authors: Set<string>) {
  const passed = queue
    .receipts()
    .filter(
      (r) =>
        r.id === batch.id &&
        r.head === batch.head &&
        r.outcome === 'pass' &&
        (r.count ?? 0) > 0 &&
        r.evidence?.trim() &&
        !authors.has(slotLabel(r.agent)),
    )
  for (const gate of queue.gates) {
    if (!passed.some((r) => r.gate === gate)) return null
  }
  return passed
}

function batchGatesPassed(queue: Queue, batch: ReturnType<Queue['batches']>[number], authors: Set<string>) {
  const passed = batchBaseGatesPassed(queue, batch, authors)
  if (!passed) return null
  const missing = missingBatchConsumerRequirements(batch, queue.receipts(), queue.gates, queue.consumerRules, authors)
  if (missing.length) return null
  return passed
}

function formatMissingDescendantConsumersError(head: string, missing: readonly MissingConsumerRequirement[]) {
  const detail = missing
    .map((m) => {
      const parts: string[] = []
      if (m.missingConsumers.length) parts.push(`consumers=[${m.missingConsumers.join(', ')}]`)
      if (m.missingRequiredTests.length) parts.push(`requiredTests=[${m.missingRequiredTests.join(', ')}]`)
      return `${m.gate}(${parts.join('; ')})`
    })
    .join(', ')
  const gates = missing.map((m) => m.gate).join(', ')
  return (
    `Missing required consumer verification(s) on descendant SHA ${head.slice(0, 7)}: ${detail}. ` +
    `Have an independent authenticated verifier slot authorized for gate (${gates}) attest them on exact head ${head.slice(0, 7)} ` +
    `via candidate_acceptance(reverifyOnDescendant=true, gate=..., verifiedConsumers=[...]) without modifying historical receipts.`
  )
}

function proof(queue: Queue, input: Landing, agent: string) {
  const { number, landed, head } = input
  const items = queue.list().filter(c => c.claim.number === number && c.state === 'complete')
  const item = items[0]
  if (items.length !== 1 || item.landedSha !== landed || ![landed, head].every(s => /^[a-f0-9]{40}$/.test(s)))
    throw Error('Missing or ambiguous direct landing.')
  const batch = queue.batches().find(b => b.state === 'landed' && b.head === head &&
    b.candidateIds.includes(item.id) && b.commits[item.id] === landed)
  if (!batch || !batch.landedAt || batch.landedAt !== item.landedAt || batch.blockReason)
    throw Error('Missing exact landed batch.')
  const authors = new Set([...batch.authors, item.claim.owner].map(slotLabel))
  const passed = batchGatesPassed(queue, batch, authors)
  if (!passed || !passed.some((r) => r.agent === agent))
    throw Error('Require all configured gates and a participating independent verifier.')
  return item
}

function descendantProof(
  queue: Queue,
  input: Landing,
  agent: string,
  options?: { allowMissingAudit?: boolean; requireConsumerCompliance?: boolean },
) {
  const allowMissingAudit = options?.allowMissingAudit ?? false
  const requireConsumerCompliance = options?.requireConsumerCompliance ?? true
  const { number, landed, head } = input
  if (![landed, head].every((s) => /^[a-f0-9]{40}$/.test(s)) || head === landed)
    throw Error('Descendant re-verification requires a distinct 40-hex descendant head SHA.')
  const items = queue.list().filter((c) => c.claim.number === number && c.state === 'complete')
  const item = items[0]
  if (items.length !== 1 || item.landedSha !== landed)
    throw Error('Missing or ambiguous direct landing.')
  const audit = item.postMergeAudit
  if (!allowMissingAudit && (!audit || audit.originalLandedSha !== landed || !['failed', 'cancelled'].includes(audit.originalState)))
    throw Error('Original landed SHA must be recorded failed or cancelled before separate descendant re-verification.')
  const batch = queue
    .batches()
    .find((b) => b.state === 'landed' && b.candidateIds.includes(item.id) && b.commits[item.id] === landed)
  if (!batch || !batch.landedAt || batch.landedAt !== item.landedAt || batch.blockReason)
    throw Error('Missing exact landed batch.')
  if (head === batch.head)
    throw Error('Descendant re-verification requires a distinct 40-hex descendant head SHA.')
  const authors = new Set([...batch.authors, item.claim.owner].map(slotLabel))
  if (authors.has(slotLabel(agent)))
    throw Error('Independent non-author verifier required for descendant re-verification.')
  if (!batchBaseGatesPassed(queue, batch, authors))
    throw Error('Require all configured pre-landing gates on the original landed batch before descendant re-verification.')
  const missingConsumers = missingBatchConsumerRequirements(
    batch,
    queue.receipts(),
    queue.gates,
    queue.consumerRules,
    authors,
    {
      landed,
      head,
      verifications: audit?.descendantConsumerVerifications,
    },
  )
  if (requireConsumerCompliance && missingConsumers.length) {
    throw Error(formatMissingDescendantConsumersError(head, missingConsumers))
  }
  return { item, batch, audit, authors, missingConsumers }
}

function issueKey(raw: any, item: ReturnType<typeof proof>, expectedRepo: string) {
  const ticket = row(raw)
  if (raw.pull_request || ticket.repo.toLowerCase() !== expectedRepo || ticket.group !== 'Closed' ||
      ticket.stateReason !== 'COMPLETED' || ticket.stage !== 'Done' || !matchesTask(ticket, item.claim) ||
      !(Date.parse(raw.closed_at) >= item.landedAt! - 1000))
    throw Error('Closed issue does not match the delivered work.')
  return createHash('sha256').update(JSON.stringify([raw.title, raw.body, raw.closed_at])).digest('hex')
}

export type AcceptDirectResult = {
  number: number
  landed: string
  head: string
  accepted: boolean
  originalShaState?: 'failed' | 'cancelled'
  separateDescendantProof?: true
  gate?: string
  verifiedConsumers?: string[]
  consumerVerificationRecorded?: true
  pendingDescendantAcceptance?: true
  pendingDescendantConsumerVerifications?: MissingConsumerRequirement[]
}

export async function acceptDirect(
  queue: Queue,
  input: Acceptance,
  agent: string,
  get: StageIO['get'],
  options?: {
    repo?: string
    branch?: string
    requiredMainWorkflows?: readonly string[]
    requiredMainChecks?: readonly string[]
    allowedGates?: readonly string[]
  },
): Promise<AcceptDirectResult> {
  const { number, landed, head, count, evidence, reverifyOnDescendant } = input
  if (!Number.isSafeInteger(count) || count < 1 || !evidence.trim()) throw Error('Empty acceptance.')
  const requestedGate = input.gate?.trim() || undefined
  const cleanConsumers = input.verifiedConsumers?.length
    ? [...new Set(input.verifiedConsumers.map((c) => c.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b))
    : []
  if (cleanConsumers.length > 32 || cleanConsumers.some((c) => !consumerVerificationIdRe.test(c)))
    throw Error('Invalid verifiedConsumers identifier.')
  if (!reverifyOnDescendant && (requestedGate || cleanConsumers.length > 0))
    throw Error('gate and verifiedConsumers on candidate_acceptance require reverifyOnDescendant=true.')
  const targetRepo = normalizeRepoSlug(options?.repo ?? queue.repo)
  const root = 'repos/' + targetRepo
  if (reverifyOnDescendant) {
    const { item, batch, audit: existingAudit, authors, missingConsumers } = descendantProof(queue, input, agent, {
      allowMissingAudit: true,
      requireConsumerCompliance: false,
    })
    const batchPaths = batch.files?.length ? batch.files : batch.paths
    const allowedGates = options?.allowedGates ?? []
    const validateGateConsumers = (gate: string) => {
      if (!queue.gates.includes(gate))
        throw Error(`Unknown verification gate "${gate}" for descendant consumer verification.`)
      if (!allowedGates.includes(gate))
        throw Error(`Authenticated verifier slot is not authorized for gate "${gate}".`)
      const req = queue.consumerRules.length
        ? requiredConsumersFor(batchPaths, queue.consumerRules, gate)
        : { consumers: [], requiredTests: [] }
      if (!req.consumers.length && !req.requiredTests.length)
        throw Error(`No consumerVerificationRules apply to gate "${gate}" for this landed batch.`)
      if (req.consumers.length) {
        const attested = new Set(cleanConsumers.map((c) => c.toLowerCase()))
        const missing = req.consumers.filter((c) => !attested.has(c.toLowerCase()))
        if (missing.length) {
          throw Error(
            `Missing required consumer verification(s) for descendant ${gate} gate on ${head.slice(0, 7)}: ${missing.join(', ')}.`,
          )
        }
      }
      if (req.requiredTests.length) {
        const missingTests = missingRequiredTestCitations([evidence], req.requiredTests)
        if (missingTests.length) {
          throw Error(
            `Missing required consumer test evidence for descendant ${gate} gate on ${head.slice(0, 7)}: ${missingTests.join(', ')}.`,
          )
        }
      }
    }

    // Fail-fast local authorization & consumer validation before performing GitHub API calls or recording audit state.
    let combinedTargetGate: string | undefined
    if (requestedGate) {
      validateGateConsumers(requestedGate)
    } else if (cleanConsumers.length > 0) {
      const authorizedMissing = missingConsumers.filter((m) => allowedGates.includes(m.gate))
      if (authorizedMissing.length > 1) {
        throw Error(
          `Multiple authorized gates have pending consumer requirements (${authorizedMissing.map((m) => m.gate).join(', ')}); specify gate explicitly.`,
        )
      }
      if (authorizedMissing.length === 1) {
        combinedTargetGate = authorizedMissing[0].gate
      } else {
        // Support idempotent retries and revalidations after this slot already recorded descendant consumer verification.
        const historicalMissing = missingBatchConsumerRequirements(
          batch,
          queue.receipts(),
          queue.gates,
          queue.consumerRules,
          authors,
        )
        const historicalAuthorized = historicalMissing.filter((m) => allowedGates.includes(m.gate))
        const ownPriorOnHead = (existingAudit?.descendantConsumerVerifications ?? []).filter(
          (v) => v.landed === landed && v.head === head && v.agent === agent && allowedGates.includes(v.gate),
        )
        if (ownPriorOnHead.length === 1) {
          combinedTargetGate = ownPriorOnHead[0].gate
        } else if (historicalAuthorized.length === 1) {
          combinedTargetGate = historicalAuthorized[0].gate
        } else if (historicalAuthorized.length > 1) {
          throw Error(
            `Multiple authorized gates have consumer requirements (${historicalAuthorized.map((m) => m.gate).join(', ')}); specify gate explicitly.`,
          )
        } else {
          throw Error(
            'Authenticated verifier slot is not authorized for any gate with pending consumer requirements; specify gate on an authorized verifier slot.',
          )
        }
      }
      validateGateConsumers(combinedTargetGate)
    }

    let audit = existingAudit
    if (!audit || audit.originalLandedSha !== landed || !['failed', 'cancelled'].includes(audit.originalState)) {
      // If main advanced before a coordinator poll observed the failure, verify live GitHub CI on
      // the original landed batch tip directly and record the failure fail-closed (never fabricate).
      const policy = repoPolicy(targetRepo)
      const branchName = options?.branch ?? policy.branch ?? 'main'
      const liveOriginalCi = await mainChecks(get, root, batch.head, targetRepo, branchName, {
        requiredMainWorkflows: options?.requiredMainWorkflows ?? policy.requiredMainWorkflows,
        requiredMainChecks: options?.requiredMainChecks ?? policy.requiredMainChecks,
      })
      if (liveOriginalCi.state !== 'failed' && liveOriginalCi.state !== 'cancelled') {
        throw Error(
          'Original landed SHA must be confirmed failed or cancelled on default-branch CI before separate descendant re-verification.',
        )
      }
      audit = queue.recordOriginalShaFailure(
        item.id,
        landed,
        liveOriginalCi.state,
        liveOriginalCi.problems.filter((p) => p.result !== 'pending').map((p) => p.name),
      )
    }
    // Prove landed <= batch.head < head so an intermediate commit inside the failing batch cannot pass.
    await Promise.all([ancestor(get, root, landed, batch.head), ancestor(get, root, batch.head, head)])
    const raw = await get(root + '/issues/' + number)
    const issue = issueKey(raw, item, targetRepo)
    if (issue !== input.issueDigest) throw Error('Recheck the current acceptance criteria.')

    if (requestedGate) {
      const updatedAudit = queue.recordDescendantConsumerVerification(
        item.id,
        {
          gate: requestedGate,
          head,
          landed,
          agent,
          count,
          evidence,
          verifiedConsumers: cleanConsumers,
        },
        input.revalidate,
      )
      const remaining = missingBatchConsumerRequirements(
        batch,
        queue.receipts(),
        queue.gates,
        queue.consumerRules,
        authors,
        { landed, head, verifications: updatedAudit.descendantConsumerVerifications },
      )
      const hasDescendantAcceptance = Boolean(
        updatedAudit.descendantAcceptance &&
          updatedAudit.descendantAcceptance.head === head &&
          updatedAudit.descendantAcceptance.landed === landed,
      )
      return {
        number,
        landed,
        originalShaState: audit.originalState,
        head,
        gate: requestedGate,
        verifiedConsumers: cleanConsumers,
        accepted: hasDescendantAcceptance,
        consumerVerificationRecorded: true as const,
        separateDescendantProof: true as const,
        ...(hasDescendantAcceptance ? {} : { pendingDescendantAcceptance: true as const }),
        ...(remaining.length ? { pendingDescendantConsumerVerifications: remaining } : {}),
      }
    }

    if (combinedTargetGate) {
      const updatedAudit = queue.recordDescendantAcceptance(
        item.id,
        { agent, count, evidence, issue, head, landed },
        input.revalidate,
        {
          gate: combinedTargetGate,
          head,
          landed,
          agent,
          count,
          evidence,
          verifiedConsumers: cleanConsumers,
        },
      )
      const remaining = missingBatchConsumerRequirements(
        batch,
        queue.receipts(),
        queue.gates,
        queue.consumerRules,
        authors,
        { landed, head, verifications: updatedAudit.descendantConsumerVerifications },
      )
      return {
        number,
        landed,
        originalShaState: audit.originalState,
        head,
        gate: combinedTargetGate,
        verifiedConsumers: cleanConsumers,
        accepted: true,
        consumerVerificationRecorded: true as const,
        separateDescendantProof: true as const,
        ...(remaining.length ? { pendingDescendantConsumerVerifications: remaining } : {}),
      }
    }

    queue.recordDescendantAcceptance(item.id, { agent, count, evidence, issue, head, landed }, input.revalidate)
    return {
      number,
      landed,
      originalShaState: audit.originalState,
      head,
      accepted: true,
      separateDescendantProof: true as const,
      ...(missingConsumers.length ? { pendingDescendantConsumerVerifications: missingConsumers } : {}),
    }
  }
  const raw = await get(root + '/issues/' + number)
  const item = proof(queue, input, agent)
  const issue = issueKey(raw, item, targetRepo)
  if (issue !== input.issueDigest) throw Error('Recheck the current acceptance criteria.')
  queue.recordAcceptance(item.id, { agent, count, evidence, issue, head, landed }, input.revalidate)
  return { number, landed, head, accepted: true }
}

async function ancestor(get: StageIO['get'], root: string, from: string, to: string) {
  if (from === to) return
  const result = await get(root + '/compare/' + from + '...' + to + '?per_page=1')
  if (result.status !== 'ahead' || result.merge_base_commit?.sha !== from)
    throw Error('Direct commit is outside the tested history.')
}

export async function verifyDirect(
  queue: Queue,
  input: Landing,
  io: StageIO,
  options?: DirectVerifyOptions,
) {
  const { number, landed, head, reverifyOnDescendant } = input
  const targetRepo = normalizeRepoSlug(options?.repo ?? queue.repo)
  const policy = repoPolicy(targetRepo)
  const branchName = options?.branch ?? policy.branch ?? 'main'
  const requiredWorkflows = options?.requiredMainWorkflows ?? policy.requiredMainWorkflows ?? []
  const requiredChecks = options?.requiredMainChecks ?? policy.requiredMainChecks ?? []
  const root = 'repos/' + targetRepo
  const candidate = queue.list().find((c) => c.claim.number === number && c.landedSha === landed)
  const receipt = reverifyOnDescendant ? candidate?.postMergeAudit?.descendantAcceptance : candidate?.acceptance
  if (
    !receipt ||
    receipt.head !== head ||
    receipt.landed !== landed ||
    !receipt.evidence.trim() ||
    !(receipt.count > 0)
  ) {
    throw Error(
      reverifyOnDescendant
        ? 'Independent descendant-SHA acceptance required before post-recovery re-verification.'
        : 'Independent post-landing acceptance required.',
    )
  }
  const descCheck = reverifyOnDescendant
    ? descendantProof(queue, input, receipt.agent, { requireConsumerCompliance: true })
    : null
  const item = descCheck ? descCheck.item : proof(queue, input, receipt.agent)
  const tip = async () => (await io.get(root + '/branches/' + encodeURIComponent(branchName))).commit.sha
  const main = await tip()
  if (descCheck) {
    await Promise.all([
      ancestor(io.get, root, landed, descCheck.batch.head),
      ancestor(io.get, root, descCheck.batch.head, head),
      ancestor(io.get, root, head, main),
    ])
  } else {
    await Promise.all([ancestor(io.get, root, landed, head), ancestor(io.get, root, head, main)])
  }
  async function confirmCI() {
    const [ci, runs] = await Promise.all([
      checks(io.get, root, head, { defaultBranch: { repo: targetRepo, branch: branchName } }),
      io.get(
        root +
          '/actions/runs?event=push&branch=' +
          encodeURIComponent(branchName) +
          '&head_sha=' +
          head +
          '&per_page=100',
      ),
    ])
    const recordFailureIfOriginal = (state: 'failed' | 'cancelled', failing?: string[]) => {
      if (!reverifyOnDescendant) {
        queue.recordOriginalShaFailure(item.id, landed, state, failing)
      }
    }
    if (ci.state !== 'passed') {
      if (ci.state === 'failed' || ci.state === 'cancelled') {
        recordFailureIfOriginal(
          ci.state,
          ci.problems.filter((p) => p.result !== 'pending').map((p) => p.name),
        )
      }
      throw Error('Successful default-branch push CI required for the exact batch.')
    }
    const workflowRuns: {
      id?: number
      check_suite_id?: number
      path?: string
      event?: string
      head_branch?: string
      head_sha?: string
      status?: string
      conclusion?: string | null
    }[] = Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : []
    if (runs?.total_count !== workflowRuns.length)
      throw Error('Successful default-branch push CI required for the exact batch.')
    if (requiredChecks.length) {
      const { missingRequiredChecks } = partitionRequiredMainChecks({
        repo: targetRepo,
        branch: branchName,
        sha: head,
        requiredChecks,
        passed: ci.passed ?? [],
        problems: ci.problems,
        skippedChecks: ci.skippedChecks,
        workflowRuns,
      })
      if (missingRequiredChecks.length) {
        throw Error(
          `Missing required default-branch CI check(s) for ${head.slice(0, 7)}: ${missingRequiredChecks.join(', ')}.`,
        )
      }
    }
    if (!requiredWorkflows.length && !workflowRuns.length) return
    const matchingRuns = workflowRuns.filter(
      (r) => r.event === 'push' && r.head_branch === branchName && r.head_sha === head,
    )
    if (matchingRuns.length !== workflowRuns.length)
      throw Error('Successful default-branch push CI required for the exact batch.')
    const runsByWorkflow = new Map<string, typeof workflowRuns>()
    for (const r of matchingRuns) {
      const key = r.path ?? ''
      if (!key) throw Error('Successful default-branch push CI required for the exact batch.')
      const list = runsByWorkflow.get(key) ?? []
      list.push(r)
      runsByWorkflow.set(key, list)
    }
    for (const list of runsByWorkflow.values()) list.sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))

    const winningRuns: typeof workflowRuns = []
    const winningSuccessRuns: typeof workflowRuns = []
    for (const path of requiredWorkflows) {
      const wfRuns = runsByWorkflow.get(path) ?? []
      const latest = wfRuns[0]
      if (!latest) throw Error(`Missing default-branch push CI workflow ${path} for ${head.slice(0, 7)}.`)
      if (latest.status === 'completed' && latest.conclusion === 'cancelled') {
        recordFailureIfOriginal('cancelled', [path])
        throw Error(
          `Default-branch push CI workflow ${path} run ${latest.id ?? 'unknown'} was cancelled for ${head.slice(0, 7)}; never mark verified without an approved rerun.`,
        )
      }
      if (latest.status !== 'completed' || latest.conclusion !== 'success') {
        if (latest.status === 'completed' && ['failure', 'timed_out', 'startup_failure'].includes(String(latest.conclusion))) {
          recordFailureIfOriginal('failed', [path])
        }
        throw Error('Successful default-branch push CI required for the exact batch.')
      }
      winningRuns.push(latest)
      winningSuccessRuns.push(latest)
    }
    for (const [path, wfRuns] of runsByWorkflow) {
      if (requiredWorkflows.includes(path)) continue
      const latest = wfRuns[0]
      if (latest.status === 'completed' && latest.conclusion === 'cancelled') {
        recordFailureIfOriginal('cancelled', [path])
        throw Error(
          `Default-branch push CI workflow ${path} run ${latest.id ?? 'unknown'} was cancelled for ${head.slice(0, 7)}; never mark verified without an approved rerun.`,
        )
      }
      if (
        latest.status !== 'completed' ||
        (latest.conclusion !== 'success' && latest.conclusion !== 'skipped' && latest.conclusion !== 'neutral')
      ) {
        if (latest.status === 'completed' && ['failure', 'timed_out', 'startup_failure'].includes(String(latest.conclusion))) {
          recordFailureIfOriginal('failed', [path])
        }
        throw Error('Successful default-branch push CI required for the exact batch.')
      }
      winningRuns.push(latest)
      if (latest.conclusion === 'success') winningSuccessRuns.push(latest)
    }
    const otherOk = matchingRuns.every((r) => {
      if (
        r.status === 'completed' &&
        (r.conclusion === 'success' ||
          (!requiredWorkflows.includes(r.path ?? '') && (r.conclusion === 'skipped' || r.conclusion === 'neutral')))
      ) {
        return true
      }
      // Allow a superseded older cancelled attempt ONLY when a newer run for the exact same push workflow succeeded.
      if (
        r.status === 'completed' &&
        r.conclusion === 'cancelled' &&
        winningSuccessRuns.some((w) => w.path === r.path && Number(w.id ?? 0) > Number(r.id ?? 0))
      ) {
        return true
      }
      return false
    })
    if (!otherOk) throw Error('Successful default-branch push CI required for the exact batch.')
    for (const latest of winningSuccessRuns) {
      if (!(typeof latest.id === 'number' && latest.id > 0)) {
        throw Error(
          `Missing numeric run ID for default-branch push CI workflow ${latest.path} on ${head.slice(0, 7)}; cannot verify jobs > 0.`,
        )
      }
      const jobs = await io.get(root + '/actions/runs/' + latest.id + '/jobs?per_page=1')
      const totalJobs = Number(jobs?.total_count ?? (Array.isArray(jobs?.jobs) ? jobs.jobs.length : 0))
      if (!(totalJobs > 0)) {
        throw Error(
          `Default-branch push CI workflow ${latest.path} run ${latest.id} had 0 jobs for ${head.slice(0, 7)}; cannot mark verified.`,
        )
      }
    }
  }
  let freshDesc = descCheck
  await confirmCI()
  await moveStage(targetRepo, number, 'ready', 'verified', {
    ...io,
    async get(path) {
      const raw = await io.get(path)
      if (issueKey(raw, item, targetRepo) !== receipt.issue) throw Error('Accepted issue changed.')
      return raw
    },
    async guard() {
      await io.guard()
      await confirmCI()
      if (issueKey(await io.get(root + '/issues/' + number), item, targetRepo) !== receipt.issue)
        throw Error('Accepted issue changed.')
      if (await tip() !== main) throw Error('Refresh after main moved.')
      if (reverifyOnDescendant) {
        freshDesc = descendantProof(queue, input, receipt.agent, { requireConsumerCompliance: true })
        const liveAcc = freshDesc.audit?.descendantAcceptance
        if (!liveAcc || liveAcc.head !== receipt.head || liveAcc.agent !== receipt.agent || liveAcc.issue !== receipt.issue)
          throw Error('Descendant acceptance changed.')
      } else {
        proof(queue, input, receipt.agent)
      }
    },
  })
  if (reverifyOnDescendant) {
    const activeDesc = freshDesc ?? descCheck!
    const matchingConsumerVerifications = (activeDesc.item.postMergeAudit?.descendantConsumerVerifications ?? []).filter(
      (v) =>
        v.head === head &&
        v.landed === landed &&
        (v.count ?? 0) > 0 &&
        Boolean(v.evidence?.trim()) &&
        !activeDesc.authors.has(slotLabel(v.agent)),
    )
    const audit = queue.recordDescendantReverification(item.id, {
      head,
      agent: receipt.agent,
      count: receipt.count,
      evidence: receipt.evidence,
      issue: receipt.issue,
      verifiedAt: Date.now(),
      mainAtVerify: main,
      ...(matchingConsumerVerifications.length ? { consumerVerifications: matchingConsumerVerifications } : {}),
    })
    return {
      number,
      landed,
      originalShaState: audit.originalState,
      head,
      main,
      workflow: 'verified',
      separateDescendantProof: true as const,
    }
  }
  return { number, landed, head, main, workflow: 'verified' }
}
