export const definitions = [
  ['ready', '4876D3', 'Scoped and ready for scheduling after dependency and resource checks'],
  ['running', 'D4A72C', 'Work is assigned and in progress'],
  ['blocked', 'CF424A', 'Waiting for a dependency, resource or decision'],
  ['review', '8957E5', 'Implementation is awaiting review or fast checks'],
  ['train', '5865A6', 'Candidate for integration testing and merge ordering'],
  ['verify', '168090', 'Merged and awaiting verification on the default branch'],
  ['verified', '238636', 'Post-merge verification passed on the default branch'],
  [
    'assign:verification',
    '287FAD',
    'Verification requested. An orchestrator selects the worker after claiming the task.',
  ],
  [
    'manual',
    '6E7781',
    'Manual maintainer workflow; exclude pull request from agent assignment',
  ],
].map(([stage, color, description]) => ({ name: 'bakery:' + stage, color, description }))

type Get = (path: string) => Promise<any>
type Post = (path: string, body: object) => Promise<unknown>
export async function inventory(repo: string, get: Get) {
  const path = 'repos/' + repo + '/labels'
  const names = new Set<string>()
  for (let page = 1; ; page++) {
    const batch = await get(path + '?per_page=100&page=' + page)
    for (const label of batch) names.add(label.name.toLowerCase())
    if (batch.length < 100) break
  }
  return names
}
export async function designated(repo: string, get: Get, local: string | null) {
  if (!local) return false
  const markers = [...(await inventory(repo, get))].filter((n) => n.startsWith('bakery:coordinator:'))
  return markers.length === 1 && markers[0] === local
}
export async function ensureLabels(repo: string, get: Get, post?: Post) {
  const path = 'repos/' + repo + '/labels'
  const names = await inventory(repo, get)
  const missing = definitions.filter((label) => !names.has(label.name))
  if (post && missing.length) {
    for (const label of missing) {
      try {
        await post(path, label)
      } catch (error) {
        if (!String(error).includes('422')) throw error
        const existing = await get(path + '/' + encodeURIComponent(label.name))
        if (existing.name.toLowerCase() !== label.name) throw error
      }
    }
    const checked = await ensureLabels(repo, get)
    if (checked.missing.length) throw Error('Refresh the label inventory before retrying.')
  }
  return {
    repo,
    dryRun: !post,
    missing: post ? [] : missing,
    ensured: post ? missing.map((l) => l.name) : [],
  }
}
