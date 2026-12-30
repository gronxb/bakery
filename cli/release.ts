import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
const version = manifest.version
if (process.env.GITHUB_REF_NAME && process.env.GITHUB_REF_NAME !== 'v' + version)
  throw Error('Tag must match package.json')
if (process.platform !== 'darwin' || process.arch !== 'arm64')
  throw Error('Build the release on Apple silicon.')
const root = mkdtempSync(join(tmpdir(), 'bakery-release-'))
const stage = join(root, 'package')
const output = resolve('dist')
mkdirSync(output, { recursive: true })
execFileSync(
  'pnpm',
  [
    'exec',
    'tsc',
    '--target',
    'ES2024',
    '--module',
    'ESNext',
    '--moduleResolution',
    'Bundler',
    '--skipLibCheck',
    '--rewriteRelativeImportExtensions',
    '--outDir',
    stage,
    'cli/main.ts',
  ],
  { stdio: 'inherit' },
)
chmodSync(join(stage, 'cli/main.js'), 0o755)
mkdirSync(join(stage, 'dist'))
execFileSync(
  'swiftc',
  [
    '-O',
    '-target',
    'arm64-apple-macosx14.0',
    'shared/GitHubSession.swift',
    'macos/Auth.swift',
    '-o',
    join(stage, 'dist/BakeryAuth'),
  ],
  { stdio: 'inherit' },
)
const deps = [
  '@modelcontextprotocol/sdk',
  '@napi-rs/keyring',
  '@octokit/auth-app',
  '@optique/core',
  '@optique/run',
  'marked',
  'zod',
]
writeFileSync(
  join(stage, 'package.json'),
  JSON.stringify(
    {
      name: '@gronxb/bakery',
      version,
      type: 'module',
      private: true,
      bin: { bakery: 'cli/main.js' },
      engines: manifest.engines,
      os: ['darwin', 'win32', 'linux'],
      cpu: ['arm64', 'x64'],
      dependencies: Object.fromEntries(deps.map((name) => [name, manifest.dependencies[name]])),
    },
    null,
    2,
  ),
)
copyFileSync('cli/README.md', join(stage, 'README.md'))

const name = 'gronxb-bakery-' + version + '.tgz'
const file = join(output, name)
execFileSync(
  'tar',
  ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'wheel', '-czf', file, '-C', root, 'package'],
  { env: { ...process.env, COPYFILE_DISABLE: '1' } },
)
const hash = createHash('sha256').update(readFileSync(file)).digest('hex')
writeFileSync(file + '.sha256', hash + '  ' + name + '\n')
