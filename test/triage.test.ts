import test from 'node:test'
import assert from 'node:assert/strict'
import { issueTrack, profile } from '../triage.ts'
import { frame } from '../swarm.ts'
import { dashboard } from '../coordinator.ts'
import { orderPulls } from '../delivery.ts'

test('risk is independent from patch size and shared-device checks belong to the same inspection',()=>{
  assert.equal(profile(['.github/workflows/release.yml'],1).risk,'Sensitive')
  assert.equal(profile(['docs/guide.md'],1300).risk,'Low risk')
  const files=['native/uikit/Host.swift','native/rust/src/render.rs']
  const pull={number:8,title:'test',author:'owner',url:'pr',head:'head',base:'base',target:'main',source:'f',labels:[],files,
    profile:profile(files,22),draft:false,ci:'SUCCESS',review:'UNKNOWN',failedChecks:[],issues:[]}
  const board=(head:string)=>dashboard('o/r','local-coordinator-only',{
    branch:'main',main:{sha:'base',state:'passed',count:1,problems:[]},truncated:false,
    pulls:orderPulls([{...pull,head}],'main'),
  },[],[],4)
  const first=frame(board('a'),4)
  assert.equal(first.briefs.length,1)
  const brief=first.briefs[0]
  assert.ok(brief.kind==='inspect_pull')
  assert.deepEqual(brief.slices.map(s=>s.check),['acceptance','regression','apple','cross-platform'])
  const changed=frame(board('b'),4).briefs[0]
  assert.ok(changed.kind==='inspect_pull')
  assert.notEqual(brief.slices[0].key,changed.slices[0].key)
})
test('triage does not dispatch unknown work or put overlapping work in the parallel lane',()=>{
  const issue={workflow:'ready' as const,assign:null,scope:{paths:['src'],devices:[],dependsOn:[]}}
  assert.equal(issueTrack(issue,'declare_scope'),'Triage')
  assert.equal(issueTrack(issue,'PR #1'),'Finish existing work')
  assert.equal(issueTrack(issue,'scope #1'),'On hold')
  assert.equal(issueTrack({...issue,assign:'verification'}),'Verification')
  assert.equal(issueTrack(issue),'Parallel candidates')
})

test('scopeCompanionRules flags missing companion paths and previews PR overlaps without auto-expanding scope', async (t) => {
  const { checkScopeCompanions } = await import('../triage.ts')
  const { clearRepoPolicyCache } = await import('../repoPolicy.ts')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'bakery-companion-rules-'))
  const policyPath = join(dir, 'policy.json')
  const prevPolicyFile = process.env.BAKERY_REPO_POLICY_FILE
  t.after(() => {
    if (prevPolicyFile === undefined) delete process.env.BAKERY_REPO_POLICY_FILE
    else process.env.BAKERY_REPO_POLICY_FILE = prevPolicyFile
    clearRepoPolicyCache()
    rmSync(dir, { recursive: true, force: true })
  })

  const rules = [
    {
      name: 'published-changeset',
      whenPathMatches: '^packages/[^/]+/src/',
      requirePathMatches: '^\\.changeset/',
      hint: 'Published package edits require a changeset entry.',
    },
    {
      name: 'public-api-inventory',
      whenPathMatches: '^packages/[^/]+/src/index\\.(?:ts|js)$',
      requirePathMatches: '^docs/api-inventory\\.json$',
      hint: 'Public re-exports require updating the API inventory.',
    },
    {
      name: 'central-device-registry',
      whenPathMatches: '^native/android/.*\\.kt$',
      requirePathMatches: '^registry/device-tests\\.json$',
      hint: 'Android feature tests must register in the central device test list.',
    },
  ]
  const openPrs = [
    { number: 1552, draft: true, mergeable: 'MERGEABLE', author: 'alice', files: ['docs/api-inventory.json', 'packages/a/src/x.ts'] },
    { number: 1609, draft: false, mergeable: 'CONFLICTING', author: 'bob', files: ['docs/api-inventory.json'] },
  ]

  // 1. Package change missing changeset + public export missing API inventory previews PR overlaps (#1552, #1609) and NEVER mutates scope.paths.
  const inputPaths = ['packages/react/src/index.ts']
  const warnings = checkScopeCompanions(inputPaths, rules, openPrs)
  assert.deepEqual(inputPaths, ['packages/react/src/index.ts'])
  assert.deepEqual(warnings.map((w) => w.rule), ['published-changeset', 'public-api-inventory'])
  assert.equal(warnings[0].autoExpanded, false)
  assert.deepEqual(warnings[0].potentialPullOverlaps, [])

  const invWarning = warnings[1]
  assert.equal(invWarning.autoExpanded, false)
  assert.deepEqual(
    invWarning.potentialPullOverlaps.map((o) => [o.pull, o.draft, o.conflicting, o.owner, o.files]),
    [
      [1609, false, true, 'bob', ['docs/api-inventory.json']],
      [1552, true, false, 'alice', ['docs/api-inventory.json']],
    ],
  )

  // 2. Once the human explicitly adds the companion paths, warnings clear cleanly.
  assert.deepEqual(
    checkScopeCompanions(
      ['packages/react/src/index.ts', '.changeset/reexport.md', 'docs/api-inventory.json'],
      rules,
      openPrs,
    ),
    [],
  )

  // 3. Dashboard attaches read-only scopeWarnings when configured in per-repo policy, and emits none when unconfigured.
  const testRepo = 'acme/widget'
  writeFileSync(policyPath, JSON.stringify({ repo: testRepo, scopeCompanionRules: rules }))
  process.env.BAKERY_REPO_POLICY_FILE = policyPath
  clearRepoPolicyCache()

  const issue1656 = {
    number: 1656,
    title: 'Intl formatting fix',
    group: 'Open',
    stage: 'Todo',
    workflow: 'ready',
    revision: 'r1',
    repo: testRepo,
    priority: 'P1',
    owners: [],
    labels: ['bakery:ready'],
    children: 0,
    scope: { paths: ['packages/core/src/intl.ts'], devices: [], dependsOn: [] },
  }
  const board = dashboard(
    testRepo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: 'b'.repeat(40), state: 'passed', count: 1, problems: [] }, truncated: false, pulls: [] } as never,
    [issue1656 as never],
    [],
    8,
  )
  assert.equal(board.ready.length, 1)
  assert.deepEqual(board.ready[0].scope.paths, ['packages/core/src/intl.ts'])
  assert.equal(board.ready[0].scopeWarnings?.length, 1)
  assert.equal(board.ready[0].scopeWarnings?.[0].rule, 'published-changeset')
  assert.equal(board.ready[0].scopeWarnings?.[0].autoExpanded, false)

  writeFileSync(policyPath, JSON.stringify({ repo: testRepo }))
  clearRepoPolicyCache()
  const boardNoRules = dashboard(
    testRepo,
    'local-coordinator-only',
    { branch: 'main', main: { sha: 'b'.repeat(40), state: 'passed', count: 1, problems: [] }, truncated: false, pulls: [] } as never,
    [issue1656 as never],
    [],
    8,
  )
  assert.equal(boardNoRules.ready[0].scopeWarnings, undefined)

  // 4. Policy loader rejects unsafe regexes in scopeCompanionRules fail-closed, and openPulls requests mergeable when rules exist.
  const { repoPolicy } = await import('../repoPolicy.ts')
  writeFileSync(
    policyPath,
    JSON.stringify({
      repo: testRepo,
      scopeCompanionRules: [
        { name: 'bad-redos', whenPathMatches: '(a+)+$', requirePathMatches: '^\\.changeset/', hint: 'bad' },
      ],
    }),
  )
  clearRepoPolicyCache()
  assert.throws(() => repoPolicy(testRepo), /Invalid repository policy/)

  const { openPulls } = await import('../delivery.ts')
  const seenQueries: string[] = []
  const pulled = await openPulls(
    assert.fail,
    testRepo,
    async (fields) => {
      seenQueries.push(fields)
      return {
        pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 1609,
              title: 'Inventory update',
              url: 'https://example.com/1609',
              author: { login: 'bob' },
              isDraft: false,
              headRefOid: 'a'.repeat(40),
              baseRefOid: 'b'.repeat(40),
              baseRefName: 'main',
              headRefName: 'inv-1609',
              isCrossRepository: false,
              labels: { nodes: [] },
              reviewDecision: 'REVIEW_REQUIRED',
              baseRef: { target: { oid: 'b'.repeat(40) } },
              mergeable: 'CONFLICTING',
              additions: 2,
              deletions: 1,
              updatedAt: '2026-12-30T10:00:00Z',
              changedFiles: 1,
              files: { nodes: [{ path: 'docs/api-inventory.json' }], pageInfo: { hasNextPage: false, endCursor: null } },
              closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
              commits: { nodes: [{ commit: { oid: 'a'.repeat(40), committedDate: '2026-12-30T10:00:00Z', statusCheckRollup: { state: 'SUCCESS', contexts: { pageInfo: { hasPreviousPage: false }, nodes: [] } } } }] },
            },
          ],
        },
      }
    },
    { policy: { scopeCompanionRules: rules } },
  )
  assert.ok(seenQueries[0].includes('mergeable'))
  assert.equal(pulled.rows[0].mergeable, 'CONFLICTING')
})

test('scopeCompanionRules supports excludePathMatches and per-package requirePathGlob and surfaces warnings in swarm before assignment', async (t) => {
  const { checkScopeCompanions } = await import('../triage.ts')
  const { scope: parseScope } = await import('../src/workflow.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')
  const { clearRepoPolicyCache, repoPolicy } = await import('../repoPolicy.ts')
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const rules = [
    {
      name: 'published-package-changeset',
      whenPathMatches: '^packages/([^/]+)/src(?:/|$)',
      excludePathMatches: '(?:^|/)__tests__/|\\.(?:test|spec)\\.[cm]?[jt]sx?$',
      requirePathGlob: '.changeset/$1-*.md',
      hint: 'Published package source changes require a matching concrete per-package changeset file in scope.paths.',
    },
  ]

  // 1. Excluded test-only paths under a published package emit zero warnings.
  assert.deepEqual(
    checkScopeCompanions(['packages/alpha/src/foo.test.ts', 'packages/alpha/src/__tests__/bar.ts'], rules),
    [],
  )

  // 2. Round-trip with real src/workflow.ts scope() parser: directory-scoped ("packages/alpha/src") and
  //    file-scoped ("packages/alpha/src/runtime.ts") issues both trigger the warning, and concrete files
  //    (".changeset/alpha-1615.md") or bare directory prefixes (".changeset") clear it.
  const parsedDirScope = parseScope('```bakery\n{"paths":["packages/alpha/src"]}\n```')
  assert.ok(parsedDirScope)
  assert.equal(checkScopeCompanions(parsedDirScope.paths, rules)[0]?.requiredGlob, '.changeset/alpha-*.md')
  const parsedConcreteFix = parseScope('```bakery\n{"paths":["packages/alpha/src/runtime.ts",".changeset/alpha-1615.md"]}\n```')
  assert.ok(parsedConcreteFix)
  assert.deepEqual(checkScopeCompanions(parsedConcreteFix.paths, rules), [])
  const parsedDirFix = parseScope('```bakery\n{"paths":["packages/alpha/src",".changeset"]}\n```')
  assert.ok(parsedDirFix)
  assert.deepEqual(checkScopeCompanions(parsedDirFix.paths, rules), [])

  // 3. Per-package capture glob catches missing alpha changeset even when beta changeset exists,
  //    rejects wildcard-all / probe-collision bypasses (**/*, */*, alpha-?.md, *x.md), and previews PR overlaps.
  const missingAlpha = checkScopeCompanions(
    ['packages/alpha/src/index.ts', 'packages/beta/src/index.ts', '.changeset/beta-fix.md'],
    rules,
    [{ number: 700, files: ['.changeset/alpha-other.md'], draft: false, mergeable: 'MERGEABLE', author: 'alice' }],
  )
  assert.equal(missingAlpha.length, 1)
  assert.equal(missingAlpha[0].requiredGlob, '.changeset/alpha-*.md')
  assert.deepEqual(missingAlpha[0].matchedPaths, ['packages/alpha/src/index.ts'])
  assert.equal(missingAlpha[0].autoExpanded, false)
  assert.equal(missingAlpha[0].potentialPullOverlaps[0]?.pull, 700)

  // Wildcard-all and narrow probe-collision globs must NOT satisfy .changeset/alpha-*.md.
  for (const badScope of ['**/*', '*/*', '*/**', '.changeset/alpha-?.md', '.changeset/*x.md']) {
    assert.equal(
      checkScopeCompanions(['packages/alpha/src/index.ts', badScope], rules).length,
      1,
      `expected ${badScope} NOT to satisfy .changeset/alpha-*.md`,
    )
  }

  // Unexpandable capture segment (e.g. @scoped package name) fails closed by emitting a warning rather than silently dropping the rule.
  const unexpandable = checkScopeCompanions(['packages/@org/src/index.ts'], rules)
  assert.equal(unexpandable.length, 1)
  assert.equal(unexpandable[0].requiredGlob, '.changeset/$1-*.md')

  // 4. Swarm frame() surfaces scopeWarnings on ready candidate briefs, held items, and recommendation-only triage briefs
  //    while keeping central-registry PR overlap strictly held (never relaxing serialization or auto-expanding scope).
  const testRepo = 'acme/pkg-glob-test'
  const tempDir = mkdtempSync(join(tmpdir(), 'bakery-glob-policy-'))
  const policyPath = join(tempDir, 'policy.json')
  const prevPolicyEnv = process.env.BAKERY_REPO_POLICY_FILE
  process.env.BAKERY_REPO_POLICY_FILE = policyPath
  t.after(() => {
    if (prevPolicyEnv === undefined) delete process.env.BAKERY_REPO_POLICY_FILE
    else process.env.BAKERY_REPO_POLICY_FILE = prevPolicyEnv
    rmSync(tempDir, { recursive: true, force: true })
    clearRepoPolicyCache()
  })
  writeFileSync(policyPath, JSON.stringify({ repo: testRepo, scopeCompanionRules: rules }))
  clearRepoPolicyCache()

  const readyIssue = {
    number: 1615,
    title: 'Fix alpha runtime',
    revision: 'r1',
    url: 'https://example.com/1615',
    group: 'Open' as const,
    stage: 'Todo',
    workflow: 'ready' as const,
    priority: 'P1',
    labels: ['bakery:ready'],
    owners: [],
    assign: null,
    children: 0,
    blockedBy: [],
    scope: { paths: ['packages/alpha/src/runtime.ts'], devices: [], dependsOn: [] },
  }
  const heldIssue = {
    number: 1614,
    title: 'Fix beta runtime + central registry',
    revision: 'r1',
    url: 'https://example.com/1614',
    group: 'Open' as const,
    stage: 'Todo',
    workflow: 'ready' as const,
    priority: 'P1',
    labels: ['bakery:ready'],
    owners: [],
    assign: null,
    children: 0,
    blockedBy: [],
    scope: { paths: ['packages/beta/src/runtime.ts', 'tools/central-registry.json'], devices: [], dependsOn: [] },
  }
  const delivery = {
    branch: 'main',
    main: { sha: 'a'.repeat(40), state: 'passed', count: 1, problems: [] },
    truncated: false,
    pulls: [
      {
        number: 479,
        title: 'Other PR touching central registry',
        url: 'https://example.com/pr/479',
        author: 'carol',
        draft: true,
        head: 'b'.repeat(40),
        base: 'a'.repeat(40),
        target: 'main',
        source: 'carol-pr',
        labels: [],
        files: ['tools/central-registry.json'],
        issues: [],
        ci: 'SUCCESS',
        review: 'REVIEW_REQUIRED',
        failedChecks: [],
        mergeable: 'MERGEABLE',
        dependsOn: [],
        overlaps: [],
        waitingHours: 1,
        blocker: false,
        nextAction: 'Finish draft',
      },
    ],
  }
  const board = dashboard(
    testRepo,
    'local-coordinator-only',
    delivery as never,
    [readyIssue, heldIssue] as never,
    [],
    4,
  )
  const swarmed = frame(board, 4)
  if (swarmed.stale !== false || !('held' in swarmed)) assert.fail('expected live swarm frame')
  const cand1615 = swarmed.briefs.find((b) => b.kind === 'candidate' && b.number === 1615)
  assert.ok(cand1615 && cand1615.kind === 'candidate')
  assert.equal(cand1615.scopeWarnings?.[0]?.requiredGlob, '.changeset/alpha-*.md')
  assert.equal(cand1615.scopeWarnings?.[0]?.autoExpanded, false)
  assert.deepEqual(cand1615.scope?.paths, ['packages/alpha/src/runtime.ts'])
  const held1614 = swarmed.held.find((h) => h.number === 1614)
  assert.ok(held1614)
  assert.ok(held1614.reason.includes('PR #479'))
  assert.equal(held1614.scopeWarnings?.[0]?.requiredGlob, '.changeset/beta-*.md')

  // Recommendation-only observer mode also surfaces scopeWarnings on triage briefs.
  const obsBoard = dashboard(testRepo, 'recommendation-only', delivery as never, [readyIssue] as never, [], 4)
  const obsSwarm = frame(obsBoard, 4)
  const triage1615 = obsSwarm.briefs.find((b) => b.kind === 'triage' && b.number === 1615)
  assert.ok(triage1615 && triage1615.kind === 'triage')
  assert.equal(triage1615.scopeWarnings?.[0]?.requiredGlob, '.changeset/alpha-*.md')

  // 5. Policy validation rejects traversal, wildcard-only (**/*), repeated **/**, and invalid $N placeholders fail-closed.
  for (const badRule of [
    { name: 'bad-traversal', whenPathMatches: '^packages/', requirePathGlob: '../secret/*.md', hint: 'bad' },
    { name: 'bad-wildcard-all', whenPathMatches: '^packages/', requirePathGlob: '**/*', hint: 'bad' },
    { name: 'bad-repeat-star', whenPathMatches: '^packages/', requirePathGlob: 'a/**/**/b.md', hint: 'bad' },
    { name: 'bad-placeholder-oob', whenPathMatches: '^packages/[^/]+/src', requirePathGlob: '.changeset/$1-*.md', hint: 'bad' },
    { name: 'bad-placeholder-zero', whenPathMatches: '^packages/([^/]+)/src', requirePathGlob: '.changeset/$0-*.md', hint: 'bad' },
  ]) {
    writeFileSync(policyPath, JSON.stringify({ repo: testRepo, scopeCompanionRules: [badRule] }))
    clearRepoPolicyCache()
    assert.throws(() => repoPolicy(testRepo), /Invalid repository policy/, `expected ${badRule.name} to fail closed`)
  }
})

test('existing PR briefs (inspect_pull, edit_pull, verify_pull) include head-bound toolPreflight with isolated-only rebuild and repo toolCacheRules', async (t) => {
  const { buildPullToolPreflight } = await import('../triage.ts')
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')
  const { clearRepoPolicyCache, repoPolicy } = await import('../repoPolicy.ts')
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const testRepo = 'acme/tool-preflight'
  const tempDir = mkdtempSync(join(tmpdir(), 'bakery-tool-preflight-'))
  const policyPath = join(tempDir, 'policy.json')
  const prevPolicyEnv = process.env.BAKERY_REPO_POLICY_FILE
  process.env.BAKERY_REPO_POLICY_FILE = policyPath
  t.after(() => {
    if (prevPolicyEnv === undefined) delete process.env.BAKERY_REPO_POLICY_FILE
    else process.env.BAKERY_REPO_POLICY_FILE = prevPolicyEnv
    rmSync(tempDir, { recursive: true, force: true })
    clearRepoPolicyCache()
  })
  const toolCacheRules = [
    {
      name: 'css-tool',
      manifestPath: 'tools/css-tool/Cargo.toml',
      cacheKeyScope: 'head_manifest' as const,
      hint: 'Verify cached binary matches PR head manifest; rebuild only inside isolated worktree on mismatch.',
    },
    {
      name: 'bytecode-compiler',
      manifestPath: 'packages/runtime/package.json',
      cacheKeyScope: 'lockfile' as const,
      whenPathMatches: '^packages/runtime/',
      hint: 'Verify bytecode compiler version matches PR head lockfile.',
    },
    {
      name: 'toolchain-versions',
      manifestPath: '.tool-versions',
      cacheKeyScope: 'toolchain' as const,
      hint: 'Verify pinned root dotfile toolchain matches PR head.',
    },
    {
      name: 'cargo-config',
      manifestPath: '.cargo/config.toml',
      cacheKeyScope: 'toolchain' as const,
      hint: 'Verify nested dotdir config matches PR head.',
    },
  ]
  writeFileSync(policyPath, JSON.stringify({ repo: testRepo, toolCacheRules }))
  clearRepoPolicyCache()
  // Root dotfiles and nested dotdirs are valid repository-relative manifest paths.
  assert.equal(repoPolicy(testRepo).toolCacheRules?.length, 4)

  const headSha = '1'.repeat(40)
  const oldBaseSha = '2'.repeat(40)
  const currentMainSha = '3'.repeat(40)

  // 1. Direct buildPullToolPreflight flags diverged PR base, uses full target head in cacheKeyDimension,
  //    narrows whenPathMatches when full PR paths are provided, and always enforces isolated_worktree_only.
  const narrowed = buildPullToolPreflight(headSha, toolCacheRules, {
    paths: ['docs/guide.md'],
    prBaseSha: oldBaseSha,
    targetSha: currentMainSha,
  })
  assert.equal(narrowed.targetHead, headSha)
  assert.equal(narrowed.cacheKeyDimension, 'head:' + headSha)
  assert.equal(narrowed.divergedFromTarget, true)
  assert.equal(narrowed.verifyBeforeRun, true)
  assert.equal(narrowed.recomputeShardsFromHead, true)
  assert.equal(narrowed.rebuildPolicy, 'isolated_worktree_only')
  assert.equal(narrowed.noGlobalEnvMutation, true)
  assert.equal(narrowed.noCheckWeakening, true)
  assert.deepEqual(
    narrowed.requiredChecks?.map((c) => c.name),
    ['css-tool', 'toolchain-versions', 'cargo-config'],
  )
  assert.ok(narrowed.guidance.includes('isolated worktree'))
  assert.ok(narrowed.guidance.includes('prebuilt target-branch caches'))
  assert.ok(narrowed.guidance.includes('Recompute any test/shard assignments against checked-out PR head'))
  assert.ok(!narrowed.guidance.includes('main-branch'))

  // Without paths (e.g. inspect_pull/edit_pull/verify_pull brief where full PR file list is omitted), rules fail closed.
  const failClosedAll = buildPullToolPreflight(headSha, toolCacheRules, {
    prBaseSha: oldBaseSha,
    targetSha: currentMainSha,
  })
  assert.deepEqual(
    failClosedAll.requiredChecks?.map((c) => c.name),
    ['css-tool', 'bytecode-compiler', 'toolchain-versions', 'cargo-config'],
  )

  // 2. Swarm frame() attaches toolPreflight to inspect_pull, edit_pull, AND verify_pull briefs.
  const pullInspect = {
    number: 1578,
    title: 'Old PR with diverged base',
    url: 'https://example.com/pr/1578',
    author: 'alice',
    draft: false,
    head: headSha,
    base: currentMainSha,
    prBaseSha: oldBaseSha,
    target: 'main',
    source: 'fix/1578',
    labels: [],
    files: ['docs/guide.md'],
    issues: [],
    ci: 'FAILURE',
    review: 'REVIEW_REQUIRED',
    failedChecks: ['lint'],
    mergeable: 'MERGEABLE',
    dependsOn: [],
    overlaps: [],
    waitingHours: 10,
    blocker: false,
    nextAction: 'Inspect checks',
  }
  const pullEdit = { ...pullInspect, number: 1644, source: 'fix/1644', url: 'https://example.com/pr/1644' }
  const pullVerify = {
    ...pullInspect,
    number: 1645,
    source: 'fix/1645',
    url: 'https://example.com/pr/1645',
    ci: 'SUCCESS',
    failedChecks: [],
    nextAction: 'Needs review',
  }
  const blockedInspection = {
    id: 1,
    number: 1644,
    head: headSha,
    base: currentMainSha,
    target: 'main',
    owner: 'reviewer-1',
    request: 'req-1',
    fence: 'f-1',
    expires: Date.now() + 600_000,
    outcome: 'blocked' as const,
    evidence: 'stale exception',
    mode: 'inspect' as const,
  }
  const verifyRoster = {
    members: [],
    awaitingMain: [],
    work: [
      {
        number: 1645,
        next: 'Verify changes',
        missing: ['verify'],
      },
    ],
    checks: [],
  } as unknown as Parameters<typeof dashboard>[7]
  const board = dashboard(
    testRepo,
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: currentMainSha, state: 'passed', count: 1, problems: [] },
      truncated: false,
      pulls: [pullInspect, pullEdit, pullVerify],
    } as never,
    [],
    [],
    6,
    [blockedInspection],
    verifyRoster,
  )
  const swarmed = frame(board, 6)
  const inspectBrief = swarmed.briefs.find((b) => b.kind === 'inspect_pull' && b.number === 1578)
  assert.ok(inspectBrief && inspectBrief.kind === 'inspect_pull')
  assert.equal(inspectBrief.toolPreflight.targetHead, headSha)
  assert.equal(inspectBrief.toolPreflight.cacheKeyDimension, 'head:' + headSha)
  assert.equal(inspectBrief.toolPreflight.divergedFromTarget, true)
  assert.equal(inspectBrief.toolPreflight.rebuildPolicy, 'isolated_worktree_only')
  assert.deepEqual(
    inspectBrief.toolPreflight.requiredChecks?.map((c) => c.name),
    ['css-tool', 'bytecode-compiler', 'toolchain-versions', 'cargo-config'],
  )

  const editBrief = swarmed.briefs.find((b) => b.kind === 'edit_pull' && b.number === 1644)
  assert.ok(editBrief && editBrief.kind === 'edit_pull')
  assert.equal(editBrief.toolPreflight.targetHead, headSha)
  assert.equal(editBrief.toolPreflight.noGlobalEnvMutation, true)
  assert.equal(editBrief.toolPreflight.noCheckWeakening, true)
  assert.deepEqual(
    editBrief.toolPreflight.requiredChecks?.map((c) => c.name),
    ['css-tool', 'bytecode-compiler', 'toolchain-versions', 'cargo-config'],
  )

  const verifyBrief = swarmed.briefs.find((b) => b.kind === 'verify_pull' && b.number === 1645)
  assert.ok(verifyBrief && verifyBrief.kind === 'verify_pull')
  assert.equal(verifyBrief.toolPreflight.targetHead, headSha)
  assert.equal(verifyBrief.toolPreflight.cacheKeyDimension, 'head:' + headSha)
  assert.equal(verifyBrief.toolPreflight.divergedFromTarget, true)
  assert.equal(verifyBrief.toolPreflight.rebuildPolicy, 'isolated_worktree_only')
  assert.deepEqual(
    verifyBrief.toolPreflight.requiredChecks?.map((c) => c.name),
    ['css-tool', 'bytecode-compiler', 'toolchain-versions', 'cargo-config'],
  )

  // 3. Policy rejects traversal, absolute, empty, and dot-segment manifestPath values fail-closed.
  for (const badPath of [
    '../outside.toml',
    '/etc/passwd',
    'tools//double.toml',
    'dir/',
    '.',
    '..',
    './Cargo.toml',
    'tools/./Cargo.toml',
    'tools/.',
    'tools/../Cargo.toml',
  ]) {
    writeFileSync(
      policyPath,
      JSON.stringify({
        repo: testRepo,
        toolCacheRules: [{ name: 'bad', manifestPath: badPath, hint: 'bad' }],
      }),
    )
    clearRepoPolicyCache()
    assert.throws(() => repoPolicy(testRepo), /Invalid repository policy/, `expected ${badPath} to fail closed`)
  }
})

test('inheritedFailureWaitlist groups verified inherited main failures without relaxing checks or hiding non-inherited PR failures', async () => {
  const { dashboard } = await import('../coordinator.ts')
  const { frame } = await import('../swarm.ts')
  const { inheritedFailureSchema } = await import('../inspection.ts')

  const failingMainSha = 'b'.repeat(40)
  const recoveredMainSha = 'c'.repeat(40)
  const prHead1 = 'd'.repeat(40)
  const prHead2 = 'e'.repeat(40)
  const newPrHead1 = 'f'.repeat(40)
  const blobSha = '7'.repeat(40)
  const prMergeSha = '9'.repeat(40)

  // Schema rejects missing repair link and traversal locations fail-closed.
  assert.throws(() =>
    inheritedFailureSchema.parse({
      failingMainSha,
      checkName: 'Scaffold smoke',
      location: 'templates/starter/src/App.tsx:33-34',
      diagnostic: 'rejected CSS transform',
      blobSha,
    }),
  )
  assert.throws(() =>
    inheritedFailureSchema.parse({
      failingMainSha,
      checkName: 'Scaffold smoke',
      location: '../outside/App.tsx:10',
      diagnostic: 'rejected CSS transform',
      blobSha,
      repairIssue: 1668,
    }),
  )

  const attestation = inheritedFailureSchema.parse({
    failingMainSha,
    checkName: 'Scaffold smoke',
    location: 'templates/starter/src/App.tsx:33-34',
    diagnostic: 'rejected CSS transform',
    blobSha,
    prMergeSha,
    repairIssue: 1668,
    repairPull: 1673,
  })

  const makePull = (number: number, head: string, base: string, failedChecks: string[], deferred = false) => ({
    number,
    title: `PR #${number}`,
    url: `https://example.com/pr/${number}`,
    author: 'alice',
    draft: false,
    head,
    base,
    prBaseSha: base,
    target: 'main',
    source: `fix/${number}`,
    labels: [],
    files: ['src/feature.ts'],
    issues: [],
    ci: failedChecks.length ? 'FAILURE' : 'SUCCESS',
    review: 'REVIEW_REQUIRED',
    failedChecks,
    mergeable: 'MERGEABLE',
    dependsOn: [],
    overlaps: [],
    waitingHours: 2,
    blocker: false,
    nextAction: failedChecks.length ? 'Inspect checks' : 'Needs review',
    ...(deferred ? { train: { deferred: true, label: 'policy gate' } } : {}),
  })

  const records = [
    {
      number: 1578,
      head: prHead1,
      base: failingMainSha,
      target: 'main',
      owner: 'inspector-1',
      expires: Date.now() + 600_000,
      outcome: 'blocked' as const,
      evidence: 'Verified blob 7777777 matches failing main bbbbbbb; tracked by #1668/#1673',
      inheritedFailure: attestation,
    },
    {
      number: 1579,
      head: prHead2,
      base: failingMainSha,
      target: 'main',
      owner: 'inspector-2',
      expires: Date.now() + 600_000,
      outcome: 'blocked' as const,
      evidence: 'Scaffold smoke inherited, plus own unit-tests failure',
      inheritedFailure: attestation,
    },
  ]

  // 1. While main is failing on failingMainSha:
  //    - #1578 (only inherited failure) is marked waiting_for_main_recovery, doNotDuplicateFixOnPull=true,
  //      grouped into inheritedFailureWaitlist, and suppressed from duplicate edit_pull briefs —
  //      while its ci='FAILURE', failedChecks, canMerge=false, and approvals=[] stay strictly unrelaxed.
  //    - #1579 (inherited + own unit-tests failure) keeps additionalNonInheritedFailures=['unit-tests'],
  //      doNotDuplicateFixOnPull=false, and STILL gets edit_pull so its own failure is never hidden.
  const failingBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      main: {
        sha: failingMainSha,
        state: 'failed',
        count: 2,
        problems: [{ kind: 'check', name: 'Scaffold smoke', result: 'failure', url: 'https://example.com/c/1', id: 1 }],
      },
      truncated: false,
      pulls: [
        makePull(1578, prHead1, failingMainSha, ['Scaffold smoke']),
        makePull(1579, prHead2, failingMainSha, ['Scaffold smoke', 'unit-tests']),
      ],
    } as never,
    [],
    [],
    6,
    records,
  )
  assert.equal(failingBoard.canMerge, false)
  assert.equal(failingBoard.canApprove, false)
  assert.deepEqual(failingBoard.approvals, [])
  const pr1578 = failingBoard.pulls.find((p) => p.number === 1578)!
  assert.equal(pr1578.ci, 'FAILURE')
  assert.deepEqual(pr1578.failedChecks, ['Scaffold smoke'])
  assert.equal(pr1578.inheritedFailure?.advisoryOnly, true)
  assert.equal(pr1578.inheritedFailure?.status, 'waiting_for_main_recovery')
  assert.equal(pr1578.inheritedFailure?.doNotDuplicateFixOnPull, true)
  assert.deepEqual(pr1578.inheritedFailure?.additionalNonInheritedFailures, [])

  const pr1579 = failingBoard.pulls.find((p) => p.number === 1579)!
  assert.equal(pr1579.inheritedFailure?.doNotDuplicateFixOnPull, false)
  assert.deepEqual(pr1579.inheritedFailure?.additionalNonInheritedFailures, ['unit-tests'])

  assert.equal(failingBoard.inheritedFailureWaitlist?.length, 1)
  assert.deepEqual(failingBoard.inheritedFailureWaitlist?.[0].pulls, [1578, 1579])
  assert.deepEqual(failingBoard.inheritedFailureWaitlist?.[0].doNotDuplicateFixOnPulls, [1578])
  assert.equal(failingBoard.inheritedFailureWaitlist?.[0].status, 'waiting_for_main_recovery')

  const failingSwarm = frame(failingBoard, 6)
  assert.equal(failingSwarm.stale, false)
  // During failing main, mutating edit_pull stays strictly held for ALL normal PRs (including #1578 and #1579),
  // while inheritedFailure still distinguishes doNotDuplicateFixOnPull (#1578=true vs #1579=false) on the board.
  assert.equal(failingSwarm.briefs.some((b) => b.kind === 'edit_pull'), false)
  assert.equal(failingBoard.recovery.nextPermittedActions.some((a) => a.action === 'edit_pull'), false)
  assert.ok('inheritedFailureWaitlist' in failingSwarm && failingSwarm.inheritedFailureWaitlist?.length === 1)

  // 2. Once main recovers at recoveredMainSha (even after inspection expiry), grouped PRs transition
  //    to ready_to_reverify_after_main_recovery until their checks actually pass on the recovered main.
  const expiredRecords = records.map((r) => ({ ...r, expires: Date.now() - 10_000 }))
  const recoveredBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: recoveredMainSha, state: 'passed', count: 2, problems: [] },
      truncated: false,
      pulls: [
        makePull(1578, prHead1, recoveredMainSha, ['Scaffold smoke']),
        makePull(1579, newPrHead1, recoveredMainSha, ['Scaffold smoke']), // new head must NOT inherit old attestation!
      ],
    } as never,
    [],
    [],
    6,
    expiredRecords,
  )
  const recovered1578 = recoveredBoard.pulls.find((p) => p.number === 1578)!
  assert.equal(recovered1578.inheritedFailure?.status, 'ready_to_reverify_after_main_recovery')
  assert.equal(recovered1578.inheritedFailure?.doNotDuplicateFixOnPull, false)
  assert.equal(recovered1578.ci, 'FAILURE')
  // PR #1579 moved to a new head SHA -> old attestation does NOT bleed onto new head.
  const recovered1579 = recoveredBoard.pulls.find((p) => p.number === 1579)!
  assert.equal(recovered1579.inheritedFailure, undefined)
  assert.equal(recoveredBoard.inheritedFailureWaitlist?.length, 1)
  assert.deepEqual(recoveredBoard.inheritedFailureWaitlist?.[0].pulls, [1578])
  assert.equal(recoveredBoard.inheritedFailureWaitlist?.[0].status, 'ready_to_reverify_after_main_recovery')

  // 3. Once #1578 is re-verified and passes CI, it automatically clears from inheritedFailureWaitlist.
  const greenBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: recoveredMainSha, state: 'passed', count: 2, problems: [] },
      truncated: false,
      pulls: [makePull(1578, prHead1, recoveredMainSha, [])],
    } as never,
    [],
    [],
    6,
    expiredRecords,
  )
  assert.equal(greenBoard.inheritedFailureWaitlist, undefined)
  assert.equal(greenBoard.pulls[0].inheritedFailure, undefined)

  // 4. Stacked PR targeting non-default branch, conflicting/changes-requested PR, and main moving to another
  //    failing SHA all behave fail-closed without suppressing PR-owned fixes or falsely claiming recovery.
  const changesRequestedPr = {
    ...makePull(1578, prHead1, failingMainSha, ['Scaffold smoke']),
    review: 'CHANGES_REQUESTED',
  }
  const stackedPr = { ...makePull(1579, prHead2, failingMainSha, ['Scaffold smoke']), target: 'feat/parent' }
  const edgeBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      main: {
        sha: failingMainSha,
        state: 'failed',
        count: 2,
        problems: [{ kind: 'check', name: 'Scaffold smoke', result: 'failure', url: 'https://example.com/c/1', id: 1 }],
      },
      truncated: false,
      pulls: [changesRequestedPr, stackedPr],
    } as never,
    [],
    [],
    6,
    records,
  )
  assert.equal(edgeBoard.pulls.find((p) => p.number === 1578)?.inheritedFailure?.doNotDuplicateFixOnPull, false)
  assert.equal(edgeBoard.pulls.find((p) => p.number === 1579)?.inheritedFailure, undefined)
  const edgeSwarm = frame(edgeBoard, 6)
  assert.equal(edgeSwarm.briefs.some((b) => b.kind === 'edit_pull'), false, 'normal mutating edit_pull remains held while main is failed')
  // Once main is passed, PR-owned failure (CHANGES_REQUESTED) immediately allows edit_pull on the PR branch.
  const passedEdgeBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: failingMainSha, state: 'passed', count: 2, problems: [] },
      truncated: false,
      pulls: [changesRequestedPr, stackedPr],
    } as never,
    [],
    [],
    6,
    records,
  )
  assert.equal(frame(passedEdgeBoard, 6).briefs.some((b) => b.kind === 'edit_pull' && b.number === 1578), true)

  const movedStillFailingBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      main: {
        sha: recoveredMainSha,
        state: 'failed',
        count: 2,
        problems: [{ kind: 'check', name: 'other', result: 'failure', url: 'https://example.com/c/2', id: 2 }],
      },
      truncated: false,
      pulls: [makePull(1578, prHead1, recoveredMainSha, ['Scaffold smoke'])],
    } as never,
    [],
    [],
    6,
    expiredRecords,
  )
  assert.equal(movedStillFailingBoard.pulls[0].inheritedFailure, undefined)
  assert.equal(movedStillFailingBoard.inheritedFailureWaitlist, undefined)
})

test('scopeCompanionRules suggestedPathTemplate proposes 1 non-overlapping companion path in triage/dispatch without auto-expanding scope or blocking dispatch', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { clearRepoPolicyCache, repoPolicySchema } = await import('../repoPolicy.ts')
  const { checkScopeCompanions } = await import('../triage.ts')

  const rule = {
    name: 'shipped-package-changeset',
    whenPathMatches: '^packages/(?!testing/)([a-z0-9-]+)/(?:package\\.json|src/|bin/|dist/|index\\.[cm]?[jt]s)',
    excludePathMatches: '(?:^|/)(?:CHANGELOG\\.md|[^/]*\\.test\\.[cm]?[jt]sx?|tests?/.*|__tests__/.*)$',
    requirePathMatches: '^\\.changeset/(?!README\\.md$)[^/]+\\.md$',
    suggestedPathTemplate: '.changeset/$1-change-{number}.md',
    hint: 'Add a non-overlapping changeset path to scope.paths before claiming (never auto-expanded).',
  }
  const parsed = repoPolicySchema.parse({ scopeCompanionRules: [rule] })
  assert.equal(parsed.scopeCompanionRules?.[0].suggestedPathTemplate, '.changeset/$1-change-{number}.md')

  // Reject unsafe path traversal or invalid placeholder in suggestedPathTemplate.
  assert.throws(() =>
    repoPolicySchema.parse({
      scopeCompanionRules: [{ ...rule, suggestedPathTemplate: '../escape-{number}.md' }],
    }),
  )
  assert.throws(() =>
    repoPolicySchema.parse({
      scopeCompanionRules: [{ ...rule, suggestedPathTemplate: '.changeset/$2-{number}.md' }],
    }),
  )
  assert.throws(() =>
    repoPolicySchema.parse({
      scopeCompanionRules: [{ ...rule, suggestedPathTemplate: '.changeset/${number}1.md' }],
    }),
  )

  // 1. Shipping file without changeset proposes 1 conflict-free path alongside matchedPaths; test-only file does not trigger.
  const warningsClean = checkScopeCompanions(
    ['packages/cli/src/package.ts', 'packages/cli/src/package.test.ts'],
    parsed.scopeCompanionRules,
    [],
    { issueNumber: 1679, occupiedPaths: [] },
  )
  assert.equal(warningsClean.length, 1)
  assert.deepEqual(warningsClean[0].matchedPaths, ['packages/cli/src/package.ts'])
  assert.equal(warningsClean[0].suggestedPath, '.changeset/cli-change-1679.md')
  assert.equal(warningsClean[0].suggestedPathConflictFree, true)
  assert.equal(warningsClean[0].autoExpanded, false)

  // 2. When the default suggestedPath collides with an open PR or occupied sibling scope, pick next non-overlapping suffix (-2).
  const warningsCollision = checkScopeCompanions(
    ['packages/cli/src/package.ts'],
    parsed.scopeCompanionRules,
    [{ number: 500, files: ['.changeset/cli-change-1679.md'] }],
    { issueNumber: 1679, occupiedPaths: ['.changeset/cli-change-1679-2.md'] },
  )
  assert.equal(warningsCollision.length, 1)
  assert.equal(warningsCollision[0].suggestedPath, '.changeset/cli-change-1679-3.md')
  assert.equal(warningsCollision[0].suggestedPathConflictFree, true)

  // 3. When an entire directory lock (`.changeset`) blocks every candidate, never emit a colliding suggestedPath!
  const warningsBlockedDir = checkScopeCompanions(
    ['packages/cli/src/package.ts'],
    parsed.scopeCompanionRules,
    [],
    { issueNumber: 1679, occupiedPaths: ['.changeset'] },
  )
  assert.equal(warningsBlockedDir.length, 1)
  assert.equal(warningsBlockedDir[0].suggestedPath, undefined)
  assert.equal(warningsBlockedDir[0].suggestedPathConflictFree, false)

  // 4. End-to-end through dashboard() + frame(): issue remains runnable (no global block, no auto-expansion)
  //    while both ready[] and swarm brief[] surface matchedPaths + non-overlapping suggestedPath!
  const tmp = mkdtempSync(join(tmpdir(), 'bakery-companion-suggest-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const policyFile = join(tmp, 'policy.json')
  writeFileSync(policyFile, JSON.stringify({ repo: 'acme/widget', scopeCompanionRules: [rule] }))
  const prevEnv = process.env.BAKERY_REPO_POLICY_FILE
  process.env.BAKERY_REPO_POLICY_FILE = policyFile
  clearRepoPolicyCache()
  t.after(() => {
    if (prevEnv === undefined) delete process.env.BAKERY_REPO_POLICY_FILE
    else process.env.BAKERY_REPO_POLICY_FILE = prevEnv
    clearRepoPolicyCache()
  })

  const issue1679 = {
    repo: 'acme/widget',
    number: 1679,
    url: 'https://github.com/acme/widget/issues/1679',
    title: 'fix(cli): packaging check',
    revision: 'rev-1679',
    stage: 'Todo',
    githubStatus: 'Todo',
    stateReason: null,
    workflow: 'ready' as const,
    assign: null,
    scope: { paths: ['packages/cli/src/package.ts'], devices: [], dependsOn: [] },
    group: 'Open' as const,
    labels: ['bakery:ready'],
    priority: 'P1',
    owners: [],
    parent: null,
    children: 0,
  }
  const siblingOccupying = {
    ...issue1679,
    number: 1680,
    url: 'https://github.com/acme/widget/issues/1680',
    revision: 'rev-1680',
    scope: { paths: ['packages/core/src/other.ts', '.changeset/cli-change-1679.md'], devices: [], dependsOn: [] },
  }
  const board = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: 'a'.repeat(40), state: 'passed', count: 1, problems: [] },
      truncated: false,
      pulls: [],
    } as never,
    [issue1679, siblingOccupying] as never,
    [],
    4,
  )
  const ready1679 = board.ready.find((r) => r.number === 1679)
  assert.ok(ready1679, 'advisory companion warning must NEVER globally block normal dispatch')
  assert.deepEqual(ready1679.scope?.paths, ['packages/cli/src/package.ts'], 'scope.paths must NEVER be auto-expanded')
  assert.equal(ready1679.scopeWarnings?.[0]?.suggestedPath, '.changeset/cli-change-1679-2.md')
  assert.equal(ready1679.scopeWarnings?.[0]?.suggestedPathConflictFree, true)
  const wave = frame(board, 4)
  const brief1679 = wave.briefs.find((b) => b.kind === 'candidate' && b.number === 1679)
  assert.ok(brief1679 && brief1679.kind === 'candidate')
  assert.deepEqual(brief1679.scopeWarnings?.[0]?.matchedPaths, ['packages/cli/src/package.ts'])
  assert.equal(brief1679.scopeWarnings?.[0]?.suggestedPath, '.changeset/cli-change-1679-2.md')

  // 5. Blocker 1 regression: two sibling open issues on the same board with a template omitting {number}
  //    must receive distinct non-overlapping suggestedPath values (invariant across ready/held splits)!
  const noNumRule = { ...rule, suggestedPathTemplate: '.changeset/$1-change.md' }
  writeFileSync(policyFile, JSON.stringify({ repo: 'acme/widget', scopeCompanionRules: [noNumRule] }))
  clearRepoPolicyCache()
  const sibA = {
    ...issue1679,
    number: 1681,
    url: 'https://github.com/acme/widget/issues/1681',
    revision: 'rev-1681',
    scope: { paths: ['packages/cli/src/a.ts'], devices: [], dependsOn: [] },
  }
  const sibB = {
    ...issue1679,
    number: 1682,
    url: 'https://github.com/acme/widget/issues/1682',
    revision: 'rev-1682',
    scope: { paths: ['packages/cli/src/b.ts'], devices: [], dependsOn: [] },
  }
  const sibBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: 'a'.repeat(40), state: 'passed', count: 1, problems: [] },
      truncated: false,
      pulls: [],
    } as never,
    [sibA, sibB] as never,
    [],
    1,
  )
  assert.equal(sibBoard.ready[0]?.number, 1681)
  assert.equal(sibBoard.held[0]?.number, 1682)
  assert.equal(sibBoard.ready[0]?.scopeWarnings?.[0]?.suggestedPath, '.changeset/cli-change.md')
  assert.equal(sibBoard.held[0]?.scopeWarnings?.[0]?.suggestedPath, '.changeset/cli-change-2.md')
  assert.equal(sibBoard.held[0]?.scopeWarnings?.[0]?.suggestedPathConflictFree, true)

  // 6. Blocker 2 regression: truncated delivery snapshot must NEVER claim suggestedPathConflictFree: true!
  const truncBoard = dashboard(
    'acme/widget',
    'local-coordinator-only',
    {
      branch: 'main',
      main: { sha: 'a'.repeat(40), state: 'passed', count: 1, problems: [] },
      truncated: true,
      pulls: [],
    } as never,
    [sibA] as never,
    [],
    4,
  )
  assert.equal(truncBoard.held[0]?.scopeWarnings?.[0]?.suggestedPath, '.changeset/cli-change.md')
  assert.equal(truncBoard.held[0]?.scopeWarnings?.[0]?.suggestedPathConflictFree, false)
})
