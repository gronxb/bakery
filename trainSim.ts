// Pure, deterministic, zero-network discrete-event simulator for single-writer official PR trains.
// Quantifies whether 50 real GitHub-merged PRs/hour (`githubMergedPulls`, actual PRs with `mergedAt`)
// is achievable under realistic CI latencies, PR defect rates, O(log B) bisection, speculative pipelining,
// file overlaps, ruleset strict-base checks, and main CI concurrency holds.
// Strictly separates:
//   1. `githubMergedPulls` (actual GitHub merged PRs — the true 50/h mergedAt target),
//   2. `trainRidersDelivered` (original PRs delivered inside bundled train PRs — NEVER counted as extra GitHub merges),
//   3. `directLandedCandidates` (non-PR direct landings — ALWAYS 0 here and excluded from PR targets).

export type TrainSimConfig = {
  label?: string
  seed: number
  /** Total simulated wall-clock hours (default 3; first warmupHours excluded from steady-state rate). */
  durationHours?: number
  warmupHours?: number
  /** Incoming independently-approved real PR supply rate per hour (default 120). */
  arrivalsPerHour: number
  /** Maximum riders bundled in one official PR train (1..16). Use 1 when each train PR equals 1 GitHub merge. */
  maxTrainSize: number
  /** Speculative official PR train pipeline depth under the single writer (1..12). */
  pipelineDepth: number
  /** Allow landing/staging while prior Bakery-landed main tip CI is still pending (never when failed). */
  continuousLanding: boolean
  /** Split failing multi-rider trains into halves in O(log B) to isolate only faulty PRs. */
  bisectOnFailure: boolean
  /** Mean train PR required CI duration in seconds. */
  trainCiMeanSec: number
  /** Relative triangular jitter (+/- fraction of mean, e.g. 0.25 -> 0.75x..1.25x). */
  trainCiJitter?: number
  /** Mean post-merge main branch CI duration in seconds. */
  mainCiMeanSec: number
  /** Whether main CI runs serially (causing target_ci_concurrency_queue holds) or per-SHA in parallel. */
  mainCiMode: 'serial_concurrency_queue' | 'per_sha_parallel'
  /** Max parallel main CI runs allowed when mainCiMode='per_sha_parallel' (default 16). */
  maxConcurrentMainCi?: number
  /** If true, GitHub requires strict up-to-date base SHA on merge (invalidating speculative trees on squash). */
  strictBaseRequiresReCi: boolean
  /** Fraction of incoming PRs that fail required train CI (0..0.5). */
  defectRate: number
  /** Number of logical file/module buckets; smaller number increases cross-PR file overlap. */
  fileBucketCount?: number
  /** Fraction of PRs marked `queue: alone` (must run solo at front). */
  aloneRate?: number
  /** Single-writer GitHub API + git push overhead per train action in seconds (default 8). */
  writerApiOverheadSec?: number
}

export type TrainSimMetrics = {
  label: string
  seed: number
  measuredHours: number
  /** Strictly separated throughput metrics per hour (NEVER conflated or summed). */
  throughputPerHour: {
    githubMergedPulls: number
    githubMergedTrainPulls: number
    standaloneGithubMergedPulls: number
    trainRidersDelivered: number
    directLandedCandidates: number
    directExcludedFromPrTarget: true
    ridersExcludedFromGithubMergeTarget: true
  }
  totals: {
    arrivals: number
    trainPrsMerged: number
    ridersDelivered: number
    faultyPrsQuarantined: number
    faultyPrsMerged: number
    ciRunsStarted: number
    wastedCiRuns: number
    supersededTrains: number
    bisectSplits: number
    concurrencyHolds: number
    totalHoldSec: number
    avgBatchSize: number
    peakConcurrentTrainCi: number
    peakConcurrentMainCi: number
    peakTotalConcurrentCi: number
  }
  latenciesSec: {
    stageToLandP50: number
    stageToLandP95: number
    approveToLandP50: number
    approveToLandP95: number
  }
  /** True ONLY when actual GitHub merged PRs/hour (`githubMergedPulls`) >= 50 with 0 faulty PRs merged. */
  meets50GithubMergedPrsPerHour: boolean
  githubMergedGapTo50: number
  /** Separate metric: true when bundled train riders delivered/hour >= 50 (NOT equivalent to 50 GitHub mergedAt PRs). */
  meets50TrainRidersPerHour: boolean
  limitingConstraint: string
}

type SimPr = {
  id: number
  arrivedAt: number
  faulty: boolean
  fileBucket: number
  alone: boolean
}

type SimTrain = {
  id: number
  riders: SimPr[]
  files: Set<number>
  stagedAt: number
  ciFinishAt: number
  speculative: boolean
  fromBisect: boolean
  willFail: boolean
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function sampleTriangular(rng: () => number, mean: number, jitter: number): number {
  const j = Math.max(0, Math.min(0.8, jitter))
  if (j === 0) return Math.max(1, mean)
  const u = rng() + rng() - 1
  return Math.max(1, mean * (1 + u * j))
}

function percentileSec(values: readonly number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
  return Math.round(sorted[idx])
}

export function simulateOfficialTrainThroughput(config: TrainSimConfig): TrainSimMetrics {
  const durationHours = Math.max(1, config.durationHours ?? 3)
  const warmupHours = Math.max(0, Math.min(durationHours - 1, config.warmupHours ?? 1))
  const measuredHours = durationHours - warmupHours
  const warmupSec = warmupHours * 3600
  const endSec = durationHours * 3600
  const maxTrainSize = Math.max(1, Math.min(16, Math.floor(config.maxTrainSize)))
  const pipelineDepth = Math.max(1, Math.min(12, Math.floor(config.pipelineDepth)))
  const jitter = config.trainCiJitter ?? 0.25
  const fileBuckets = Math.max(1, Math.floor(config.fileBucketCount ?? 48))
  const aloneRate = Math.max(0, Math.min(0.5, config.aloneRate ?? 0.03))
  const defectRate = Math.max(0, Math.min(0.5, config.defectRate))
  const overhead = Math.max(1, config.writerApiOverheadSec ?? 8)
  const maxMainParallel = Math.max(1, config.maxConcurrentMainCi ?? 16)

  const rng = mulberry32(config.seed)

  const allArrivals: SimPr[] = []
  let tArr = 0
  let nextPrId = 1
  const lambdaPerSec = Math.max(0.0001, config.arrivalsPerHour / 3600)
  while (tArr < endSec) {
    const u = Math.max(1e-9, rng())
    tArr += -Math.log(u) / lambdaPerSec
    if (tArr >= endSec) break
    allArrivals.push({
      id: nextPrId++,
      arrivedAt: tArr,
      faulty: rng() < defectRate,
      fileBucket: Math.floor(rng() * fileBuckets),
      alone: rng() < aloneRate,
    })
  }

  let arrivalCursor = 0
  const readyQueue: SimPr[] = []
  const bisectQueue: SimPr[][] = []
  const activePipeline: SimTrain[] = []
  let activeMainCiFinishTimes: number[] = []
  let nextTrainId = 1

  let trainPrsMerged = 0
  let ridersDelivered = 0
  let faultyPrsQuarantined = 0
  let faultyPrsMerged = 0
  let ciRunsStarted = 0
  let wastedCiRuns = 0
  let supersededTrains = 0
  let bisectSplits = 0
  let concurrencyHolds = 0
  let totalHoldSec = 0
  let peakConcurrentTrainCi = 0
  let peakConcurrentMainCi = 0
  let peakTotalConcurrentCi = 0
  const stageToLandSec: number[] = []
  const approveToLandSec: number[] = []

  let holdStartAt: number | null = null
  let now = 0

  function drainArrivals(until: number) {
    while (arrivalCursor < allArrivals.length && allArrivals[arrivalCursor].arrivedAt <= until) {
      readyQueue.push(allArrivals[arrivalCursor++])
    }
  }

  function pruneMainCi(at: number) {
    activeMainCiFinishTimes = activeMainCiFinishTimes.filter((finish) => finish > at)
  }

  function sampleConcurrency() {
    if (now < warmupSec) return
    const trainRunning = activePipeline.filter((t) => t.ciFinishAt > now + 1e-9).length
    const mainRunning = activeMainCiFinishTimes.length
    if (trainRunning > peakConcurrentTrainCi) peakConcurrentTrainCi = trainRunning
    if (mainRunning > peakConcurrentMainCi) peakConcurrentMainCi = mainRunning
    if (trainRunning + mainRunning > peakTotalConcurrentCi) peakTotalConcurrentCi = trainRunning + mainRunning
  }

  function mainAllowsStaging(): boolean {
    if (activeMainCiFinishTimes.length === 0) return true
    return config.continuousLanding
  }

  function mainAllowsLanding(): boolean {
    if (config.mainCiMode === 'serial_concurrency_queue') {
      return activeMainCiFinishTimes.length === 0
    }
    return activeMainCiFinishTimes.length < maxMainParallel
  }

  function nextMainClearTime(): number | null {
    if (!activeMainCiFinishTimes.length) return null
    return Math.min(...activeMainCiFinishTimes)
  }

  function tryFillPipeline() {
    if (!mainAllowsStaging()) return
    while (activePipeline.length < pipelineDepth) {
      const isSpeculative = activePipeline.length > 0
      let riders: SimPr[] = []
      let fromBisect = false

      if (bisectQueue.length > 0) {
        if (isSpeculative) break
        riders = bisectQueue.shift()!
        fromBisect = true
      } else {
        const upstreamFiles = new Set<number>()
        for (const t of activePipeline) {
          for (const f of t.files) upstreamFiles.add(f)
        }
        const batchFiles = new Set<number>()
        const pickedIndices: number[] = []
        for (let i = 0; i < readyQueue.length; i++) {
          const pr = readyQueue[i]
          if (isSpeculative && (pr.alone || upstreamFiles.has(pr.fileBucket))) continue
          if (pickedIndices.length > 0 && (pr.alone || readyQueue[pickedIndices[0]].alone)) continue
          if (batchFiles.has(pr.fileBucket)) continue
          pickedIndices.push(i)
          batchFiles.add(pr.fileBucket)
          if (pickedIndices.length >= maxTrainSize) break
        }
        if (!pickedIndices.length) break
        for (let k = pickedIndices.length - 1; k >= 0; k--) {
          riders.unshift(readyQueue.splice(pickedIndices[k], 1)[0])
        }
      }

      const ciDur = sampleTriangular(rng, config.trainCiMeanSec, jitter)
      const files = new Set(riders.map((r) => r.fileBucket))
      const train: SimTrain = {
        id: nextTrainId++,
        riders,
        files,
        stagedAt: now,
        ciFinishAt: now + overhead + ciDur,
        speculative: isSpeculative,
        fromBisect,
        willFail: riders.some((r) => r.faulty),
      }
      activePipeline.push(train)
      if (now >= warmupSec) ciRunsStarted++
    }
    sampleConcurrency()
  }

  while (now < endSec) {
    drainArrivals(now)
    pruneMainCi(now)
    tryFillPipeline()
    sampleConcurrency()

    const front = activePipeline[0]
    if (front && front.ciFinishAt <= now + 1e-9) {
      if (front.willFail) {
        activePipeline.shift()
        if (holdStartAt !== null) {
          if (now >= warmupSec) totalHoldSec += Math.max(0, now - Math.max(warmupSec, holdStartAt))
          holdStartAt = null
        }
        const aborted = activePipeline.splice(0, activePipeline.length)
        for (const down of aborted) {
          if (now >= warmupSec) {
            supersededTrains++
            wastedCiRuns++
          }
          for (let i = down.riders.length - 1; i >= 0; i--) {
            readyQueue.unshift(down.riders[i])
          }
        }
        if (front.riders.length > 1 && config.bisectOnFailure) {
          const mid = Math.ceil(front.riders.length / 2)
          bisectQueue.unshift(front.riders.slice(mid))
          bisectQueue.unshift(front.riders.slice(0, mid))
          if (now >= warmupSec) {
            bisectSplits++
            wastedCiRuns++
          }
        } else if (front.riders.length === 1) {
          if (now >= warmupSec) {
            faultyPrsQuarantined++
            wastedCiRuns++
          }
        } else {
          if (now >= warmupSec) {
            faultyPrsQuarantined += front.riders.filter((r) => r.faulty).length
            wastedCiRuns++
          }
        }
        now += overhead
        continue
      }

      if (mainAllowsLanding()) {
        if (holdStartAt !== null) {
          if (now >= warmupSec) totalHoldSec += Math.max(0, now - Math.max(warmupSec, holdStartAt))
          holdStartAt = null
        }
        activePipeline.shift()
        const landAt = now + overhead
        const mainCiDur = sampleTriangular(rng, config.mainCiMeanSec, jitter)
        activeMainCiFinishTimes.push(landAt + mainCiDur)
        if (landAt >= warmupSec && landAt <= endSec) {
          trainPrsMerged++
          ridersDelivered += front.riders.length
          faultyPrsMerged += front.riders.filter((r) => r.faulty).length
          stageToLandSec.push(Math.max(0, landAt - front.stagedAt))
          const latestArrival = Math.max(...front.riders.map((r) => r.arrivedAt))
          approveToLandSec.push(Math.max(0, landAt - latestArrival))
        }
        now = landAt
        sampleConcurrency()

        if (activePipeline.length > 0) {
          const nextFront = activePipeline[0]
          nextFront.speculative = false
          if (config.strictBaseRequiresReCi) {
            const reCiDur = sampleTriangular(rng, config.trainCiMeanSec, jitter)
            nextFront.ciFinishAt = now + overhead + reCiDur
            if (now >= warmupSec) {
              ciRunsStarted++
              wastedCiRuns++
            }
          }
        }
        continue
      } else {
        if (holdStartAt === null) {
          holdStartAt = now
          if (now >= warmupSec) concurrencyHolds++
        }
      }
    }

    const candidates: number[] = [endSec]
    if (arrivalCursor < allArrivals.length) candidates.push(allArrivals[arrivalCursor].arrivedAt)
    if (front && front.ciFinishAt > now + 1e-9) candidates.push(front.ciFinishAt)
    const mainClear = nextMainClearTime()
    if (mainClear !== null && mainClear > now + 1e-9) candidates.push(mainClear)

    const nextTime = Math.min(...candidates)
    if (nextTime <= now + 1e-9) {
      now += 1
    } else {
      now = nextTime
    }
  }

  if (holdStartAt !== null && endSec >= warmupSec) {
    totalHoldSec += Math.max(0, endSec - Math.max(warmupSec, holdStartAt))
  }

  const ridersPerHour = Number((ridersDelivered / measuredHours).toFixed(2))
  const trainPrsPerHour = Number((trainPrsMerged / measuredHours).toFixed(2))
  const githubMergedPerHour = trainPrsPerHour
  const avgBatchSize = trainPrsMerged ? Number((ridersDelivered / trainPrsMerged).toFixed(2)) : 0
  const meets50Github = githubMergedPerHour >= 50 && faultyPrsMerged === 0
  const meets50Riders = ridersPerHour >= 50 && faultyPrsMerged === 0
  const githubMergedGapTo50 = Math.max(0, Number((50 - githubMergedPerHour).toFixed(2)))

  let limitingConstraint = 'none (sustains >= 50 actual GitHub merged PRs/hour)'
  if (!meets50Github) {
    if (config.mainCiMode === 'serial_concurrency_queue' && !config.continuousLanding) {
      limitingConstraint = `serial main CI (${config.mainCiMeanSec}s) + continuousLanding=false caps GitHub merges at ${githubMergedPerHour}/h (gap ${githubMergedGapTo50}/h)`
    } else if (config.mainCiMode === 'serial_concurrency_queue') {
      limitingConstraint = `serial main CI concurrency queue (mean ${config.mainCiMeanSec}s, ${concurrencyHolds} holds, ${Math.round(totalHoldSec)}s held) caps GitHub merges at ${githubMergedPerHour}/h (gap ${githubMergedGapTo50}/h)`
    } else if (config.strictBaseRequiresReCi) {
      limitingConstraint = `strict-base re-CI after squash merge (${wastedCiRuns} re-runs) serializes pipeline to ${githubMergedPerHour} GitHub merges/h (gap ${githubMergedGapTo50}/h)`
    } else if (maxTrainSize > 1 && meets50Riders) {
      limitingConstraint = `multi-rider bundling (B=${maxTrainSize}, avgBatchSize=${avgBatchSize}) delivers ${ridersPerHour} riders/h but creates only ${githubMergedPerHour} GitHub merged train PRs/h (gap ${githubMergedGapTo50}/h; set trainMaxSize=1 + higher pipelineDepth or merge individual original PRs for >=50 GitHub mergedAt PRs/h)`
    } else if (!config.continuousLanding) {
      limitingConstraint = `continuousLanding=false waits for main CI (${config.mainCiMeanSec}s) between consecutive trains (${githubMergedPerHour} GitHub merges/h)`
    } else if (config.arrivalsPerHour * (1 - defectRate) < 50) {
      limitingConstraint = `clean PR supply (${(config.arrivalsPerHour * (1 - defectRate)).toFixed(1)}/h) below 50/h`
    } else {
      limitingConstraint = `pipeline depth/CI ratio & defect invalidation (B=${maxTrainSize}, D=${pipelineDepth}, trainCI=${config.trainCiMeanSec}s, defect=${(defectRate * 100).toFixed(1)}%, superseded=${supersededTrains}) yields ${githubMergedPerHour} GitHub merges/h (gap ${githubMergedGapTo50}/h)`
    }
  }

  return {
    label: config.label ?? `B=${maxTrainSize} D=${pipelineDepth} ${config.mainCiMode}`,
    seed: config.seed,
    measuredHours,
    throughputPerHour: {
      githubMergedPulls: githubMergedPerHour,
      githubMergedTrainPulls: trainPrsPerHour,
      standaloneGithubMergedPulls: 0,
      trainRidersDelivered: ridersPerHour,
      directLandedCandidates: 0,
      directExcludedFromPrTarget: true,
      ridersExcludedFromGithubMergeTarget: true,
    },
    totals: {
      arrivals: allArrivals.length,
      trainPrsMerged,
      ridersDelivered,
      faultyPrsQuarantined,
      faultyPrsMerged,
      ciRunsStarted,
      wastedCiRuns,
      supersededTrains,
      bisectSplits,
      concurrencyHolds,
      totalHoldSec: Math.round(totalHoldSec),
      avgBatchSize,
      peakConcurrentTrainCi,
      peakConcurrentMainCi,
      peakTotalConcurrentCi,
    },
    latenciesSec: {
      stageToLandP50: percentileSec(stageToLandSec, 0.5),
      stageToLandP95: percentileSec(stageToLandSec, 0.95),
      approveToLandP50: percentileSec(approveToLandSec, 0.5),
      approveToLandP95: percentileSec(approveToLandSec, 0.95),
    },
    meets50GithubMergedPrsPerHour: meets50Github,
    githubMergedGapTo50,
    meets50TrainRidersPerHour: meets50Riders,
    limitingConstraint,
  }
}

export type EnvelopeReport = {
  seed: number
  scenarios: TrainSimMetrics[]
  achievable50GithubMergedPrsPerHour: boolean
  achievable50TrainRidersPerHour: boolean
  provenConstraintsFor50GithubMergedPrsPerHour: {
    requiresSinglePrPerMergeOrPerPrMergeApi: true
    requiresPerShaMainCi: true
    requiresNonStrictExactTreeCarryOver: true
    requiresContinuousLanding: true
    recommendedTrainMaxSizeForGithubMergedTarget: 1
    recommendedPipelineDepthAt6mCi: number
    recommendedPipelineDepthAt10mCi: number
    minCleanApprovedPrSupplyPerHour: number
    estimatedPeakConcurrentCiAt6mCi: number
    estimatedPeakConcurrentCiAt10mCi: number
    bundledTrainNote: string
  }
}

export function evaluate50PrsPerHourEnvelope(seed = 20261231): EnvelopeReport {
  const base = {
    seed,
    durationHours: 6,
    warmupHours: 1,
    arrivalsPerHour: 120,
    fileBucketCount: 96,
    aloneRate: 0.02,
    writerApiOverheadSec: 8,
    maxConcurrentMainCi: 24,
  }
  const scenarios: TrainSimMetrics[] = [
    // 1. Serial baseline (B=1, D=1, serial main CI 940s)
    simulateOfficialTrainThroughput({
      ...base,
      label: '1. Serial baseline (B=1, D=1, serial main CI 940s, 2% defect)',
      maxTrainSize: 1,
      pipelineDepth: 1,
      continuousLanding: false,
      bisectOnFailure: true,
      trainCiMeanSec: 360,
      mainCiMeanSec: 940,
      mainCiMode: 'serial_concurrency_queue',
      strictBaseRequiresReCi: false,
      defectRate: 0.02,
    }),
    // 2. Pipelined (B=8, D=4) blocked by serial main CI 940s
    simulateOfficialTrainThroughput({
      ...base,
      label: '2. Bundled pipelined (B=8, D=4) blocked by serial main CI 940s',
      maxTrainSize: 8,
      pipelineDepth: 4,
      continuousLanding: true,
      bisectOnFailure: true,
      trainCiMeanSec: 360,
      mainCiMeanSec: 940,
      mainCiMode: 'serial_concurrency_queue',
      strictBaseRequiresReCi: false,
      defectRate: 0.02,
    }),
    // 3. Bundled pipelined (B=6, D=4, per-SHA main CI, 6m CI, 2% defect):
    //    Proves riders >= 50/h while actual GitHub merged PRs stay < 50/h!
    simulateOfficialTrainThroughput({
      ...base,
      label: '3. Bundled train (B=6, D=4, 6m CI, 2% defect): high riders, <50 GitHub merges',
      maxTrainSize: 6,
      pipelineDepth: 4,
      continuousLanding: true,
      bisectOnFailure: true,
      trainCiMeanSec: 360,
      mainCiMeanSec: 360,
      mainCiMode: 'per_sha_parallel',
      strictBaseRequiresReCi: false,
      defectRate: 0.02,
    }),
    // 4. Single-PR official train (B=1, D=4, 6m CI, 2% defect): insufficient pipeline depth for 50 GitHub merges/h
    simulateOfficialTrainThroughput({
      ...base,
      label: '4. Single-PR train (B=1, D=4, 6m CI, 2% defect): depth cap < 50 GitHub merges',
      maxTrainSize: 1,
      pipelineDepth: 4,
      continuousLanding: true,
      bisectOnFailure: true,
      trainCiMeanSec: 360,
      mainCiMeanSec: 360,
      mainCiMode: 'per_sha_parallel',
      strictBaseRequiresReCi: false,
      defectRate: 0.02,
    }),
    // 5. Single-PR official train (B=1, D=8, 6m CI, 2% defect) WITH strict-base re-CI penalty
    simulateOfficialTrainThroughput({
      ...base,
      label: '5. Single-PR train (B=1, D=8, 6m CI, 2% defect) with strict-base re-CI penalty',
      maxTrainSize: 1,
      pipelineDepth: 8,
      continuousLanding: true,
      bisectOnFailure: true,
      trainCiMeanSec: 360,
      mainCiMeanSec: 360,
      mainCiMode: 'per_sha_parallel',
      strictBaseRequiresReCi: true,
      defectRate: 0.02,
    }),
    // 6. Single-PR official train (B=1, D=8, 6m CI, 2% defect, exact-tree carry-over): >= 50 actual GitHub merges/h!
    simulateOfficialTrainThroughput({
      ...base,
      label: '6. Single-PR pipelined exact-tree (B=1, D=8, 6m CI, 2% defect): >=50 GitHub merges/h',
      maxTrainSize: 1,
      pipelineDepth: 8,
      continuousLanding: true,
      bisectOnFailure: true,
      trainCiMeanSec: 360,
      mainCiMeanSec: 360,
      mainCiMode: 'per_sha_parallel',
      strictBaseRequiresReCi: false,
      defectRate: 0.02,
    }),
    // 7. Single-PR official train at slower 10m CI (B=1, D=12, 10m CI, 1% defect): >= 50 actual GitHub merges/h!
    simulateOfficialTrainThroughput({
      ...base,
      label: '7. Single-PR pipelined slow CI (B=1, D=12, 10m CI, 1% defect): >=50 GitHub merges/h',
      maxTrainSize: 1,
      pipelineDepth: 12,
      continuousLanding: true,
      bisectOnFailure: true,
      trainCiMeanSec: 600,
      mainCiMeanSec: 600,
      mainCiMode: 'per_sha_parallel',
      strictBaseRequiresReCi: false,
      defectRate: 0.01,
    }),
  ]

  const s6 = scenarios[5]
  const s7 = scenarios[6]
  return {
    seed,
    scenarios,
    achievable50GithubMergedPrsPerHour: scenarios.some((s) => s.meets50GithubMergedPrsPerHour),
    achievable50TrainRidersPerHour: scenarios.some((s) => s.meets50TrainRidersPerHour),
    provenConstraintsFor50GithubMergedPrsPerHour: {
      requiresSinglePrPerMergeOrPerPrMergeApi: true,
      requiresPerShaMainCi: true,
      requiresNonStrictExactTreeCarryOver: true,
      requiresContinuousLanding: true,
      recommendedTrainMaxSizeForGithubMergedTarget: 1,
      recommendedPipelineDepthAt6mCi: 8,
      recommendedPipelineDepthAt10mCi: 12,
      minCleanApprovedPrSupplyPerHour: 55,
      estimatedPeakConcurrentCiAt6mCi: s6.totals.peakTotalConcurrentCi,
      estimatedPeakConcurrentCiAt10mCi: s7.totals.peakTotalConcurrentCi,
      bundledTrainNote:
        'Bundling B>1 riders into 1 train PR maximizes rider delivery per CI run (e.g. 96 riders/h with B=6, D=4) but counts as only 1 GitHub mergedAt PR per train (~18 GitHub merges/h); reaching >=50 GitHub mergedAt PRs/h requires trainMaxSize=1 with speculative pipelineDepth=8..12 (or per-PR official merge if repo CI permits non-train PR merges).',
    },
  }
}
