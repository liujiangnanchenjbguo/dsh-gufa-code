#!/usr/bin/env node
/**
 * Host 半自测：不启动 Harness、不走 HTTP，直接调用各 host 模块注册的 handler。
 * 覆盖：项目打开/新建、文件读写/新建/重命名/删除、Git 状态/暂存/提交、SSH 配置解析、静态资产解析。
 * 用法：node scripts/selftest-host.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as assets from '../host/assets.js'
import * as floatPlatform from '../host/float-platform.js'
import * as chat from '../host/chat.js'
import * as code from '../host/code.js'
import * as fs from '../host/fs.js'
import * as git from '../host/git.js'
import * as project from '../host/project.js'
import { ProjectRegistry, authenticatedUrlOf, requestRejection } from '../host/context.js'
import * as ssh from '../host/ssh.js'
import * as terminal from '../host/terminal.js'

let passed = 0
let failed = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.error(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

function makeRouter() {
  const router = {
    methods: new Map(),
    streams: new Map(),
    sockets: [],
    assets: [],
    disposers: [],
    method(name, fn) {
      router.methods.set(name, fn)
    },
    stream(name, fn) {
      router.streams.set(name, fn)
    },
    ws(channel, handler) {
      router.sockets.push({ channel, handler })
    },
    asset(prefix, resolver) {
      router.assets.push({ prefix, resolver })
    },
    onDispose(fn) {
      router.disposers.push(fn)
    },
  }
  return router
}

async function call(router, name, body = {}) {
  const fn = router.methods.get(name)
  if (fn === undefined) throw new Error(`method not registered: ${name}`)
  return await fn(body, {})
}

const sandbox = mkdtempSync(join(tmpdir(), 'gufa-selftest-'))
const projectDir = join(sandbox, 'demo-project')
const router = makeRouter()
const env = { ctx: { get: () => undefined }, projects: new ProjectRegistry() }
for (const module of [assets, project, fs, git, ssh, terminal, chat, code]) module.register(router, env)

try {
  console.log('project.create / project.open')
  const created = await call(router, 'project.create', { parent: sandbox, name: 'demo-project' })
  const root = created.root
  check('new project root', created.root.split('/').at(-1) === 'demo-project', created.root)
  check('project name', created.name === 'demo-project')
  check('registered in registry', env.projects.list().length === 1)

  console.log('fs.create / fs.list / fs.read / fs.write')
  await call(router, 'fs.create', { root, path: 'src', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'src/main.ts', kind: 'file' })
  const listing = await call(router, 'fs.list', { root, path: '' })
  check('root lists src dir', listing.entries.some((entry) => entry.name === 'src' && entry.kind === 'dir'))
  const doc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('read empty file', doc.content === '')
  check('language detected', doc.language === 'typescript', doc.language)
  const saved = await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'const answer = 42\n', expectedRevision: doc.revision })
  check('write returns revision', typeof saved.revision === 'string' && saved.revision.length > 0)
  const reread = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('content persisted', reread.content === 'const answer = 42\n')
  let conflict = false
  try {
    await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'x', expectedRevision: doc.revision })
  } catch (error) {
    conflict = error.code === 'revision-conflict'
  }
  check('stale revision rejected', conflict)
  let outside = false
  try {
    await call(router, 'fs.read', { root, path: '../../../etc/passwd' })
  } catch (error) {
    outside = error.code === 'path-outside' || error.code === 'not-found'
  }
  check('path traversal rejected', outside)
  await call(router, 'fs.create', { root, path: 'src/util.ts', kind: 'file' })
  await call(router, 'fs.rename', { root, path: 'src/util.ts', nextPath: 'src/helper.ts' })
  const afterRename = await call(router, 'fs.list', { root, path: 'src' })
  check('rename applied', afterRename.entries.some((entry) => entry.name === 'helper.ts'))
  await call(router, 'fs.delete', { root, path: 'src/helper.ts' })
  const afterDelete = await call(router, 'fs.list', { root, path: 'src' })
  check('delete applied', !afterDelete.entries.some((entry) => entry.name === 'helper.ts'))

  console.log('fs.languageOf (Monaco 语言映射)')
  const languageCases = [
    ['a.ejs', 'ejs'], ['a.eta', 'ejs'], ['a.erb', 'erb'], ['a.html.erb', 'erb'],
    ['a.njk', 'jinja'], ['a.jinja2', 'jinja'], ['a.hbs', 'handlebars'], ['a.mustache', 'handlebars'],
    ['a.pug', 'pug'], ['a.twig', 'twig'], ['a.liquid', 'liquid'], ['a.blade.php', 'blade'],
    ['a.haml', 'haml'], ['a.slim', 'slim'], ['a.mdx', 'mdx'],
    ['a.abap', 'abap'], ['a.cls', 'apex'], ['a.bat', 'bat'], ['a.clj', 'clojure'],
    ['a.coffee', 'coffeescript'], ['a.graphql', 'graphql'], ['a.tf', 'hcl'], ['a.jl', 'julia'],
    ['a.m', 'objective-c'], ['a.pas', 'pascal'], ['a.pl', 'perl'], ['a.proto', 'proto'],
    ['a.r', 'r'], ['a.rst', 'restructuredtext'], ['a.sol', 'sol'], ['a.sv', 'systemverilog'],
    ['a.tcl', 'tcl'], ['a.tsp', 'typespec'], ['a.vb', 'vb'], ['a.wgsl', 'wgsl'],
    ['.babelrc', 'json'], ['.gitconfig', 'ini'],
  ]
  for (const [file, expected] of languageCases) check(`languageOf ${file} -> ${expected}`, fs.languageOf(file) === expected, fs.languageOf(file))
  console.log('fs.mtimes')
  const mtimes = await call(router, 'fs.mtimes', { root, paths: ['src/main.ts', 'missing-file.txt'] })
  check('fs.mtimes returns mtime/size', typeof mtimes.files['src/main.ts']?.mtimeMs === 'number' && mtimes.files['src/main.ts']?.size > 0)
  check('fs.mtimes marks missing file', mtimes.files['missing-file.txt']?.missing === true)
  const missingMtimes = await call(router, 'fs.mtimes', { root, paths: [] })
  check('fs.mtimes handles empty list', missingMtimes.files !== null && typeof missingMtimes.files === 'object' && Object.keys(missingMtimes.files).length === 0)

  const resolvedPath = await call(router, 'code.resolvePath', { root, path: 'main.ts' })
  check('code.resolvePath resolves basename', resolvedPath.path === 'src/main.ts', JSON.stringify(resolvedPath))
  const resolvedMissing = await call(router, 'code.resolvePath', { root, path: 'not-exist-file.ts' })
  check('code.resolvePath returns null for missing', resolvedMissing.path === null, JSON.stringify(resolvedMissing))

  console.log('lint.javascript')
  await call(router, 'fs.create', { root, path: 'src/lint-sample.js', kind: 'file' })
  const lintResult = await call(router, 'lint.javascript', {
    root,
    path: 'src/lint-sample.js',
    language: 'javascript',
    content: 'const lintValue = undefinedVariable\n',
  })
  check('lint reports undefined variable', lintResult.diagnostics.some((item) => item.code === 'no-undef' && item.line === 1 && String(item.message).includes('not defined')), JSON.stringify(lintResult.diagnostics))
  const lintSyntax = await call(router, 'lint.javascript', {
    root,
    path: 'src/lint-sample.js',
    language: 'javascript',
    content: 'const = 1\n',
  })
  check('lint reports syntax error', lintSyntax.diagnostics.some((item) => item.severity === 1 && item.code === 'parsing-error'), JSON.stringify(lintSyntax.diagnostics))
  const lintNoisy = await call(router, 'lint.javascript', {
    root,
    path: 'src/lint-sample.js',
    language: 'javascript',
    content: 'const someObject = {}\nsomeObject.missingProperty\n',
  })
  check('lint suppresses dynamic property warnings', lintNoisy.diagnostics.length === 0, JSON.stringify(lintNoisy.diagnostics))
  await call(router, 'fs.create', { root, path: '.eslintrc.json', kind: 'file' })
  await call(router, 'fs.write', { root, path: '.eslintrc.json', content: JSON.stringify({ globals: { zzConfiguredGlobal: 'readonly' } }) })
  const lintConfigured = await call(router, 'lint.javascript', {
    root,
    path: 'src/lint-sample.js',
    language: 'javascript',
    content: 'zzConfiguredGlobal\n',
  })
  check('lint respects project eslint globals', lintConfigured.diagnostics.length === 0, JSON.stringify(lintConfigured.diagnostics))
  await call(router, 'fs.delete', { root, path: '.eslintrc.json' }).catch(() => {})
  await call(router, 'fs.delete', { root, path: 'src/lint-sample.js' }).catch(() => {})

  const pkgJson = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))
  check('eslint is not in runtime dependencies (issue #19 punycode closure)', !Object.prototype.hasOwnProperty.call(pkgJson.dependencies ?? {}, 'eslint'), JSON.stringify(pkgJson.dependencies))
  const lintSrc = readFileSync(join(process.cwd(), 'host/lint.js'), 'utf8')
  check('host/lint.js does not statically import eslint', !/^\s*import\b[^\n]*['"]eslint['"]/m.test(lintSrc), 'found static eslint import')

  console.log('code.tsDefinition')
  await call(router, 'fs.create', { root, path: 'src/tsdef-sample.js', kind: 'file' })
  await call(router, 'fs.write', {
    root,
    path: 'src/tsdef-sample.js',
    content: 'function zzDefinitionTarget() {\n  return 1\n}\nzzDefinitionTarget()\n',
  })
  const tsDefResult = await call(router, 'code.tsDefinition', {
    root,
    path: 'src/tsdef-sample.js',
    line: 4,
    column: 1,
    content: 'function zzDefinitionTarget() {\n  return 1\n}\nzzDefinitionTarget()\n',
  })
  check('tsDefinition resolves local function', tsDefResult.matches.length > 0 && tsDefResult.matches[0].path === 'src/tsdef-sample.js' && tsDefResult.matches[0].line === 1, JSON.stringify(tsDefResult.matches))
  check('tsDefinition lands on function name column', tsDefResult.matches[0].column === 10, JSON.stringify(tsDefResult.matches))
  const tsLibResult = await call(router, 'code.tsDefinition', {
    root,
    path: 'src/tsdef-sample.js',
    line: 1,
    column: 18,
    content: 'const zzParsed = parseInt("42", 10)\n',
  })
  check('tsDefinition resolves builtin to TS lib', tsLibResult.matches.some((item) => item.external === true && String(item.absolutePath || '').includes('/typescript/lib/lib.')), JSON.stringify(tsLibResult.matches))
  const tsLibApi = await call(router, 'code.readTsLib', { absolutePath: tsLibResult.matches.find((item) => item.external === true)?.absolutePath ?? '' })
  check('readTsLib returns d.ts content', typeof tsLibApi.content === 'string' && tsLibApi.content.includes('parseInt') && tsLibApi.language === 'typescript')
  const tsLibByName = await call(router, 'code.readTsLib', { libName: 'lib.es5.d.ts' })
  check('readTsLib by libName', typeof tsLibByName.content === 'string' && tsLibByName.content.includes('parseInt'), String(tsLibByName.content?.length))
  let badLibName = false
  try {
    await call(router, 'code.readTsLib', { libName: '../package.json' })
  } catch (error) {
    badLibName = error.code === 'forbidden'
  }
  check('readTsLib rejects traversal', badLibName)
  await call(router, 'fs.delete', { root, path: 'src/tsdef-sample.js' }).catch(() => {})

  console.log('fs.search')
  await call(router, 'fs.create', { root, path: 'search.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'search.txt', content: 'Alpha beta\nBETA gamma\nbeta BETA\n' })
  await call(router, 'fs.create', { root, path: 'node_modules', kind: 'dir' }).catch(() => {})
  await call(router, 'fs.create', { root, path: 'node_modules/hidden.txt', kind: 'file' }).catch(() => {})
  await call(router, 'fs.write', { root, path: 'node_modules/hidden.txt', content: 'beta hidden\n' }).catch(() => {})
  const searchAll = await call(router, 'fs.search', { root, query: 'beta' })
  check('search finds file', searchAll.files.some((file) => file.path === 'search.txt'))
  check('search total (case-insensitive)', searchAll.total === 4, String(searchAll.total))
  check('search excludes node_modules', !searchAll.files.some((file) => file.path.startsWith('node_modules/')))
  const searchFile = searchAll.files.find((file) => file.path === 'search.txt')
  check('search line numbers', searchFile.matches[0].line === 1 && searchFile.matches[0].column === 7, JSON.stringify(searchFile.matches[0]))
  const searchCased = await call(router, 'fs.search', { root, query: 'beta', options: { caseSensitive: true } })
  check('search case sensitive', searchCased.total === 2, String(searchCased.total))
  const searchRegex = await call(router, 'fs.search', { root, query: 'b(eta|ETA)', options: { regex: true } })
  check('search regex', searchRegex.total === 4, String(searchRegex.total))
  let badRegex = false
  try {
    await call(router, 'fs.search', { root, query: '([', options: { regex: true } })
  } catch (error) {
    badRegex = error.code === 'bad-regex'
  }
  check('search invalid regex rejected', badRegex)
  await call(router, 'fs.delete', { root, path: 'search.txt' }).catch(() => {})
  await call(router, 'fs.delete', { root, path: 'node_modules' }).catch(() => {})

  console.log('git.status / stage / commit')
  execFileSync('git', ['init', '-q'], { cwd: projectDir })
  execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: projectDir })
  execFileSync('git', ['config', 'user.name', 'gufa selftest'], { cwd: projectDir })
  const status0 = await call(router, 'git.status', { root })
  check('git repo detected', status0.isGit === true)
  check('untracked change listed', status0.changes.some((change) => change.path === 'src/main.ts'), JSON.stringify(status0.changes))
  await call(router, 'git.stage', { root, paths: ['src/main.ts'] })
  const staged = await call(router, 'git.status', { root })
  check('change staged', staged.changes.some((change) => change.path === 'src/main.ts' && change.staged === true), JSON.stringify(staged.changes))
  await call(router, 'git.commit', { root, message: 'feat: selftest' })
  const clean = await call(router, 'git.status', { root })
  check('working tree clean after commit', clean.changes.length === 0, JSON.stringify(clean.changes))
  const log = await call(router, 'git.log', { root, limit: 5 })
  check('commit in log', log.commits.length === 1 && log.commits[0].subject === 'feat: selftest')
  const headShow = await call(router, 'git.show', { root, path: 'src/main.ts', rev: 'head' })
  check('git.show HEAD content', headShow.text === 'const answer = 42\n', JSON.stringify(headShow.text))
  const indexShow = await call(router, 'git.show', { root, path: 'src/main.ts', rev: 'index' })
  check('git.show index content', indexShow.text === 'const answer = 42\n', JSON.stringify(indexShow.text))
  /* 只提交已暂存改动：未暂存文件不能进 commit */
  await call(router, 'fs.create', { root, path: 'src/staged.ts', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/staged.ts', content: 'export const stagedOnly = 1\n' })
  await call(router, 'fs.create', { root, path: 'src/unstaged.ts', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/unstaged.ts', content: 'export const unstagedOnly = 2\n' })
  await call(router, 'git.stage', { root, paths: ['src/staged.ts'] })
  await call(router, 'git.commit', { root, message: 'feat: staged only' })
  const afterStagedOnly = await call(router, 'git.status', { root })
  check('commit keeps unstaged file out', afterStagedOnly.changes.some((change) => change.path === 'src/unstaged.ts' && change.staged !== true), JSON.stringify(afterStagedOnly.changes))
  check('commit includes staged file', !afterStagedOnly.changes.some((change) => change.path === 'src/staged.ts'), JSON.stringify(afterStagedOnly.changes))
  const stagedOnlyHead = await call(router, 'git.show', { root, path: 'src/staged.ts', rev: 'head' })
  check('staged file in commit', stagedOnlyHead.text === 'export const stagedOnly = 1\n', JSON.stringify(stagedOnlyHead.text))
  const unstagedHead = await call(router, 'git.show', { root, path: 'src/unstaged.ts', rev: 'head' })
  check('unstaged file not in commit', unstagedHead.missing === true)

  /* 多仓库：工作区根目录仓库 + 子目录仓库分别检测、分别提交 */
  const nestedRepo = join(projectDir, 'nested-lib')
  mkdirSync(nestedRepo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: nestedRepo })
  execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: nestedRepo })
  execFileSync('git', ['config', 'user.name', 'gufa selftest'], { cwd: nestedRepo })
  writeFileSync(join(nestedRepo, 'index.ts'), 'export const nested = 1\n')
  execFileSync('git', ['add', '.'], { cwd: nestedRepo })
  execFileSync('git', ['commit', '-qm', 'init nested'], { cwd: nestedRepo })
  const repoList = await call(router, 'git.repos', { root })
  check('git.repos lists root repo', repoList.repos.some((repo) => repo.rel === '' && repo.isRoot === true), JSON.stringify(repoList.repos.map((repo) => repo.rel)))
  check('git.repos lists direct child repo', repoList.repos.some((repo) => repo.rel === 'nested-lib'), JSON.stringify(repoList.repos.map((repo) => repo.rel)))
  const nested = repoList.repos.find((repo) => repo.rel === 'nested-lib')
  const nestedStatus = await call(router, 'git.status', { root, repo: nested.path })
  check('nested repo status isolated', nestedStatus.isGit === true && nestedStatus.changes.length === 0, JSON.stringify(nestedStatus.changes))
  writeFileSync(join(nestedRepo, 'index.ts'), 'export const nested = 2\n')
  const nestedDirty = await call(router, 'git.status', { root, repo: nested.path })
  check('nested repo shows own change', nestedDirty.changes.some((change) => change.path === 'index.ts'), JSON.stringify(nestedDirty.changes))
  await call(router, 'git.stage', { root, repo: nested.path, paths: ['index.ts'] })
  await call(router, 'git.commit', { root, repo: nested.path, message: 'nested change' })
  const nestedClean = await call(router, 'git.status', { root, repo: nested.path })
  check('nested repo commits independently', nestedClean.changes.length === 0, JSON.stringify(nestedClean.changes))
  const rootStillDirty = await call(router, 'git.status', { root })
  check('root repo unaffected by nested commit', rootStillDirty.isGit === true && !rootStillDirty.changes.some((change) => change.path === 'nested-lib/index.ts'), JSON.stringify(rootStillDirty.changes))
  let outsideRepoRejected = false
  try {
    await call(router, 'git.status', { root, repo: join(sandbox, 'outside-repo') })
  } catch (error) {
    outsideRepoRejected = error.code === 'bad-request'
  }
  check('git rejects repo outside workspace', outsideRepoRejected)

  /* 未跟踪新文件：还原 = 删除文件；已跟踪文件：还原 = 恢复 HEAD 内容 */
  await call(router, 'fs.create', { root, path: 'src/temp-untracked.ts', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/temp-untracked.ts', content: 'temporary\n' })
  const untrackedBefore = await call(router, 'git.status', { root })
  check('untracked file listed', untrackedBefore.changes.some((change) => change.path === 'src/temp-untracked.ts' && change.untracked === true), JSON.stringify(untrackedBefore.changes))
  const discardedUntracked = await call(router, 'git.discard', { root, paths: ['src/temp-untracked.ts'] })
  check('discard reports removed untracked', Array.isArray(discardedUntracked.removed) && discardedUntracked.removed.includes('src/temp-untracked.ts'), JSON.stringify(discardedUntracked.removed))
  let untrackedGone = false
  try {
    await call(router, 'fs.read', { root, path: 'src/temp-untracked.ts' })
  } catch {
    untrackedGone = true
  }
  const untrackedAfter = await call(router, 'git.status', { root })
  check('discard deletes untracked file', untrackedGone && !untrackedAfter.changes.some((change) => change.path === 'src/temp-untracked.ts'))
  const trackedDoc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'changed locally\n', expectedRevision: trackedDoc.revision })
  await call(router, 'git.discard', { root, paths: ['src/main.ts'] })
  const restoredDoc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('discard restores tracked file to HEAD', restoredDoc.content === 'const answer = 42\n', JSON.stringify(restoredDoc.content))

  /* 撤销全部：未跟踪新文件删除 + 已跟踪改动还原 */
  await call(router, 'fs.create', { root, path: 'src/temp-all.ts', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'src/temp-all.ts', content: 'to be removed\n' })
  const allDoc = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  await call(router, 'fs.write', { root, path: 'src/main.ts', content: 'local edit\n', expectedRevision: allDoc.revision })
  const discardedAll = await call(router, 'git.discardAll', { root })
  check('discardAll reports removed untracked', Array.isArray(discardedAll.removed) && discardedAll.removed.includes('src/temp-all.ts'), JSON.stringify(discardedAll.removed))
  let allUntrackedGone = false
  try {
    await call(router, 'fs.read', { root, path: 'src/temp-all.ts' })
  } catch {
    allUntrackedGone = true
  }
  const restoredMain = await call(router, 'fs.read', { root, path: 'src/main.ts' })
  check('discardAll deletes untracked files', allUntrackedGone)
  check('discardAll restores tracked files', restoredMain.content === 'const answer = 42\n', JSON.stringify(restoredMain.content))

  /* 远端分支：列出远端分支，并能从远端分支切出本地跟踪分支 */
  const bareRemote = join(sandbox, 'origin.git')
  execFileSync('git', ['init', '--bare', '-q', bareRemote], { cwd: sandbox })
  execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: projectDir })
  const baseBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectDir, encoding: 'utf8' }).trim()
  execFileSync('git', ['push', '-q', 'origin', baseBranch], { cwd: projectDir })
  execFileSync('git', ['branch', 'feature-remote'], { cwd: projectDir })
  execFileSync('git', ['push', '-q', 'origin', 'feature-remote'], { cwd: projectDir })
  execFileSync('git', ['branch', '-D', 'feature-remote'], { cwd: projectDir })
  const branchList = await call(router, 'git.branches', { root })
  check('git.branches lists remote branches', branchList.remotes.some((branch) => branch.name === 'origin/feature-remote'), JSON.stringify(branchList.remotes.map((branch) => branch.name)))
  await call(router, 'git.checkout', { root, branch: 'origin/feature-remote', remote: true })
  const trackedBranches = await call(router, 'git.branches', { root })
  check('checkout remote creates tracking branch', trackedBranches.branches.some((branch) => branch.name === 'feature-remote' && branch.current === true), JSON.stringify(trackedBranches.branches))
  await call(router, 'git.checkout', { root, branch: baseBranch })

  const gitSearch = await call(router, 'fs.search', { root, query: 'answer' })
  check('search uses git file list', gitSearch.viaGit === true, String(gitSearch.viaGit))
  check('search finds committed file', gitSearch.files.some((file) => file.path === 'src/main.ts'))
  console.log('fs.replace')
  await call(router, 'fs.create', { root, path: 'replace.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'foo FOO foo\n' })
  const replaced = await call(router, 'fs.replace', { root, query: 'foo', replacement: 'bar', paths: ['replace.txt'] })
  check('replace count (case-insensitive)', replaced.replacedCount === 3, String(replaced.replacedCount))
  const replacedDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('replace wrote file', replacedDoc.content === 'bar bar bar\n', JSON.stringify(replacedDoc.content))
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'v1.2 v3.4\n', expectedRevision: replacedDoc.revision })
  const regexReplaced = await call(router, 'fs.replace', {
    root,
    query: 'v(\\d)\\.(\\d)',
    replacement: 'v$1-$2',
    options: { regex: true },
    paths: ['replace.txt'],
  })
  check('replace regex groups', regexReplaced.replacedCount === 2, String(regexReplaced.replacedCount))
  const regexDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('replace regex result', regexDoc.content === 'v1-2 v3-4\n', JSON.stringify(regexDoc.content))
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'abc\n', expectedRevision: regexDoc.revision })
  const literalDollar = await call(router, 'fs.replace', { root, query: 'abc', replacement: '$1', paths: ['replace.txt'] })
  const dollarDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('literal replacement keeps $', literalDollar.replacedCount === 1 && dollarDoc.content === '$1\n', JSON.stringify(dollarDoc.content))
  let emptyRegexRejected = false
  try {
    await call(router, 'fs.replace', { root, query: 'a*', replacement: 'x', options: { regex: true }, paths: ['replace.txt'] })
  } catch (error) {
    emptyRegexRejected = error.code === 'bad-regex'
  }
  check('replace rejects empty-matching regex', emptyRegexRejected)
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'foo FOO Foo\n', expectedRevision: dollarDoc.revision })
  const cased = await call(router, 'fs.replace', { root, query: 'foo', replacement: 'bar', options: { preserveCase: true }, paths: ['replace.txt'] })
  const casedDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('replace preserve case', cased.replacedCount === 3 && casedDoc.content === 'bar BAR Bar\n', JSON.stringify(casedDoc.content))
  await call(router, 'fs.write', { root, path: 'replace.txt', content: 'one two two\n', expectedRevision: casedDoc.revision })
  const single = await call(router, 'fs.replace', { root, query: 'two', replacement: 'X', target: { path: 'replace.txt', line: 1, column: 5 } })
  const singleDoc = await call(router, 'fs.read', { root, path: 'replace.txt' })
  check('replace single match by line/column', single.replacedCount === 1 && singleDoc.content === 'one X two\n', JSON.stringify(singleDoc.content))
  const stale = await call(router, 'fs.replace', { root, query: 'two', replacement: 'Y', target: { path: 'replace.txt', line: 1, column: 50 } })
  check('replace single stale target', stale.replacedCount === 0 && stale.stale === true)
  await call(router, 'fs.create', { root, path: 'inc.md', kind: 'file' })
  await call(router, 'fs.create', { root, path: 'inc.txt', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'inc.md', content: 'ZzIncToken here\n' })
  await call(router, 'fs.write', { root, path: 'inc.txt', content: 'ZzIncToken here\n' })
  const includeSearch = await call(router, 'fs.search', { root, query: 'ZzIncToken', options: { include: '*.md' } })
  check('search include filter', includeSearch.files.length === 1 && includeSearch.files[0].path === 'inc.md', JSON.stringify(includeSearch.files.map((file) => file.path)))
  const excludeSearch = await call(router, 'fs.search', { root, query: 'ZzIncToken', options: { exclude: '*.md' } })
  check('search exclude filter', excludeSearch.files.length === 1 && excludeSearch.files[0].path === 'inc.txt', JSON.stringify(excludeSearch.files.map((file) => file.path)))
  const includeReplace = await call(router, 'fs.replace', { root, query: 'ZzIncToken', replacement: 'Included', options: { include: '*.md' } })
  const incMd = await call(router, 'fs.read', { root, path: 'inc.md' })
  const incTxt = await call(router, 'fs.read', { root, path: 'inc.txt' })
  check('replace include filter', includeReplace.replacedCount === 1 && incMd.content === 'Included here\n' && incTxt.content === 'ZzIncToken here\n', JSON.stringify([incMd.content, incTxt.content]))
  await call(router, 'fs.delete', { root, path: 'inc.md' })
  await call(router, 'fs.delete', { root, path: 'inc.txt' })
  await call(router, 'fs.delete', { root, path: 'replace.txt' })
  writeFileSync(join(projectDir, 'src/main.ts'), 'const answer = 43\n')
  const diff = await call(router, 'git.diff', { root, path: 'src/main.ts' })
  check('diff contains change', diff.patch.includes('43'))

  console.log('code.definition')
  await call(router, 'fs.create', { root, path: 'nav', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'nav/defs.js', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'nav/defs.js', content: 'export function helperFn(){ return 1 }\n\nexport class WidgetBox {\n  render(){ return 2 }\n}\n' })
  await call(router, 'fs.create', { root, path: 'nav/use.js', kind: 'file' })
  const useContent = 'const value = helperFn()\nconst widget = new WidgetBox()\nwidget.render()\n'
  await call(router, 'fs.write', { root, path: 'nav/use.js', content: useContent })
  const defsResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 1, column: 15, word: 'helperFn', content: useContent })
  check('definition finds cross-file function', defsResult.matches.some((item) => item.path === 'nav/defs.js' && item.line === 1), JSON.stringify(defsResult.matches.slice(0, 2)))
  const classResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 2, column: 20, word: 'WidgetBox', content: useContent })
  check('definition finds class', classResult.matches.some((item) => item.path === 'nav/defs.js' && item.kind === 'class'), JSON.stringify(classResult.matches.slice(0, 2)))
  const methodResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 3, column: 9, word: 'render', content: useContent })
  check('definition finds method', methodResult.matches.some((item) => item.path === 'nav/defs.js' && item.kind === 'method'), JSON.stringify(methodResult.matches.slice(0, 2)))
  const derivedResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 1, column: 16, content: useContent })
  check('definition derives word from line/column', derivedResult.word === 'helperFn' && derivedResult.matches.length > 0, JSON.stringify(derivedResult.word))
  const emptyResult = await call(router, 'code.definition', { root, path: 'nav/use.js', line: 1, column: 7, content: useContent, word: 'x' })
  check('definition ignores too-short word', emptyResult.word === 'x' && emptyResult.matches.length === 0)
  await call(router, 'fs.delete', { root, path: 'nav' }).catch(() => {})

  console.log('code.definition PHP')
  const phpComposer = JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }, null, 2)
  await call(router, 'fs.create', { root, path: 'composer.json', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'composer.json', content: phpComposer })
  await call(router, 'fs.create', { root, path: 'app', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'app/Exception', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'app/Exception/AppException.php', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'app/Exception/AppException.php', content: '<?php\nnamespace App\\Exception;\n\nclass AppException extends \\RuntimeException\n{\n}\n' })
  await call(router, 'fs.create', { root, path: 'app/Helper', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'app/Helper/Functions.php', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'app/Helper/Functions.php', content: '<?php\n\nfunction get_return()\n{\n    return 1;\n}\n' })
  await call(router, 'fs.create', { root, path: 'app/Logic', kind: 'dir' })
  await call(router, 'fs.create', { root, path: 'app/Logic/ItemLogic.php', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'app/Logic/ItemLogic.php', content: '<?php\nnamespace App\\Logic;\n\nclass ItemLogic\n{\n    public function getItemData()\n    {\n        return [];\n    }\n}\n' })
  await call(router, 'fs.create', { root, path: 'app/Controller', kind: 'dir' })
  const phpUse = [
    '<?php',
    'namespace App\\Controller;',
    '',
    'use App\\Logic\\ItemLogic;',
    'use App\\Exception\\AppException;',
    '',
    'class Test',
    '{',
    '    public function run()',
    '    {',
    '        throw new AppException($msg, $code);',
    '        $x = get_return();',
    '        $y = ItemLogic::getItemData();',
    '    }',
    '}',
    '',
  ].join('\n')
  await call(router, 'fs.create', { root, path: 'app/Controller/Test.php', kind: 'file' })
  await call(router, 'fs.write', { root, path: 'app/Controller/Test.php', content: phpUse })
  const phpClassDef = await call(router, 'code.definition', { root, path: 'app/Controller/Test.php', line: 11, column: 22, word: 'AppException', content: phpUse })
  check('PHP finds use-imported class via PSR-4', phpClassDef.matches[0]?.path === 'app/Exception/AppException.php', JSON.stringify(phpClassDef.matches.slice(0, 3)))
  check('PHP throw call is not treated as definition', !phpClassDef.matches.some((item) => item.path === 'app/Controller/Test.php'), JSON.stringify(phpClassDef.matches.slice(0, 3)))
  const phpFnDef = await call(router, 'code.definition', { root, path: 'app/Controller/Test.php', line: 12, column: 14, word: 'get_return', content: phpUse })
  check('PHP finds global function', phpFnDef.matches[0]?.path === 'app/Helper/Functions.php', JSON.stringify(phpFnDef.matches.slice(0, 3)))
  const phpStaticClassDef = await call(router, 'code.definition', { root, path: 'app/Controller/Test.php', line: 13, column: 22, word: 'ItemLogic', content: phpUse })
  check('PHP static call class resolves via use', phpStaticClassDef.matches[0]?.path === 'app/Logic/ItemLogic.php', JSON.stringify(phpStaticClassDef.matches.slice(0, 3)))
  const phpStaticMethodDef = await call(router, 'code.definition', { root, path: 'app/Controller/Test.php', line: 13, column: 36, word: 'getItemData', content: phpUse })
  check('PHP static method resolves via qualified use', phpStaticMethodDef.matches[0]?.path === 'app/Logic/ItemLogic.php', JSON.stringify(phpStaticMethodDef.matches.slice(0, 3)))
  await call(router, 'fs.delete', { root, path: 'app' }).catch(() => {})
  await call(router, 'fs.delete', { root, path: 'composer.json' }).catch(() => {})

  console.log('workspaces')
  const fakeSessions = new Map([
    ['s1', { id: 's1', updatedAt: 20 }],
    ['s2', { id: 's2', updatedAt: 30 }],
  ])
  const wsRouter = makeRouter()
  const wsEnv = {
    ctx: {
      get(name) {
        if (name === 'workspaceRegistry') {
          return { list: () => [{ id: 'ws-1', path: '/tmp/project-a', title: 'Project A' }, { id: 'ws-2', path: '/tmp/project-b' }, { bad: true }] }
        }
        if (name === 'workingDirectory') return { defaultDirectory: '/tmp' }
        if (name === 'workspaceController') {
          return {
            async *follow() {
              yield {
                type: 'baseline',
                value: {
                  items: [
                    { workspaceId: 'ws-1', path: '/tmp/project-a', title: 'Project A', sessionIds: ['s1', 's2'] },
                    { workspaceId: 'ws-2', path: '/tmp/project-b', title: 'Project B', sessionIds: [] },
                  ],
                },
              }
            },
          }
        }
        if (name === 'sessions') return { get: (id) => fakeSessions.get(id) }
        if (name === 'sessionTitle') return { get: (session) => ({ title: session.id === 's1' ? 'Grafana 搭建' : '新增 RTA' }) }
        return undefined
      },
    },
    projects: new ProjectRegistry(),
  }
  project.register(wsRouter, wsEnv)
  const wsList = await wsRouter.methods.get('workspaces.list')({})
  check('workspaces.list maps registry', wsList.available === true && wsList.workspaces.length === 2 && wsList.workspaces[0].title === 'Project A')
  const wsSessions = await wsRouter.methods.get('workspaces.sessions')({ path: '/tmp/project-a' })
  check('workspaces.sessions returns workspace sessions', wsSessions.available === true && wsSessions.sessions.length === 2, JSON.stringify(wsSessions))
  check('workspaces.sessions membership', Array.isArray(wsSessions.sessionIds) && wsSessions.sessionIds.length === 2 && wsSessions.sessionIds[0] === 's1' && wsSessions.sessions.length === 2)
  const wsGroups = await wsRouter.methods.get('workspaces.sessions')({ path: '/tmp/project-a' })
  check('workspaces.sessions groups', Array.isArray(wsGroups.groups) && wsGroups.groups.length === 1 && wsGroups.groups[0].sessions.length === 2)
  const wsDefault = await wsRouter.methods.get('workspaces.defaultDirectory')({})
  check('workspaces.defaultDirectory', wsDefault.directory === '/tmp')
  const wsRouterUnavailable = makeRouter()
  project.register(wsRouterUnavailable, { ctx: {}, projects: new ProjectRegistry() })
  const wsNone = await wsRouterUnavailable.methods.get('workspaces.list')({})
  check('workspaces.list unavailable fallback', wsNone.available === false && wsNone.workspaces.length === 0)

  /* DSH 0.4：Workspace 不再有 path，改成 defaultEnvironmentId → environments.mainDirectory() */
  const ws04Router = makeRouter()
  const ws04Registry = {
    list: () => [
      { id: 'ws-a', title: 'Env Project A', defaultEnvironmentId: 'env-a', sessionIds: [] },
      { id: 'ws-b', title: 'Env Project B', defaultEnvironmentId: 'env-b', sessionIds: [] },
    ],
    environments: {
      mainDirectory: (id) => ({ 'env-a': '/tmp/env-project-a', 'env-b': '/tmp/env-project-b' }[id]),
    },
  }
  project.register(ws04Router, {
    ctx: {
      get(name) {
        if (name === 'workspaceRegistry') return ws04Registry
        return undefined
      },
    },
    projects: new ProjectRegistry(),
  })
  const ws04List = await ws04Router.methods.get('workspaces.list')({})
  check('workspaces.list resolves DSH 0.4 environment main directory', ws04List.available === true && ws04List.workspaces.length === 2 && ws04List.workspaces[0].path === '/tmp/env-project-a' && ws04List.workspaces[1].path === '/tmp/env-project-b' && ws04List.workspaces[0].title === 'Env Project A', JSON.stringify(ws04List))

  /* DSH 0.3：批量标题返回有序 SessionTitleObservationResult[]；0.2.2 返回按 id 映射的旧形态。 */
  const titleRouter = makeRouter()
  const titleCtx = {
    get(name) {
      if (name === 'workspaceController') {
        return {
          async *follow() {
            yield { type: 'baseline', value: { items: [{ workspaceId: 'ws-1', path: '/tmp/project-a', title: 'Project A', sessionIds: ['s1', 's2', 's3', 's4'] }], archivedSessionIds: [] } }
          },
        }
      }
      if (name === 'sessionQuery') {
        return {
          async listSessions() {
            return [
              { id: 's1', header: { id: 's1', createdAt: 1000 } },
              { id: 's2', header: { id: 's2', createdAt: 2000 } },
              { id: 's4', header: { id: 's4', origin: 'subagent', parentSession: 's1', createdAt: 4000 } },
            ]
          },
          async readTitleSnapshots(ids) {
            return ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { session: { id }, ...(id === 's1' ? { title: { title: 'Grafana 搭建', updatedAt: 1500 } } : id === 's2' ? { title: { title: '第二个会话', updatedAt: 1200 } } : {}) } }))
          },
        }
      }
      return undefined
    },
  }
  project.register(titleRouter, { ctx: titleCtx, projects: new ProjectRegistry() })
  const titleResult = await titleRouter.methods.get('workspaces.sessions')({ path: '/tmp/project-a' })
  const titleByName = Object.fromEntries(titleResult.sessions.map((item) => [item.id, item]))
  check('0.3 title snapshots: extracts nested title and updatedAt', titleByName.s1?.title === 'Grafana 搭建' && titleByName.s1?.updatedAt === 1500, JSON.stringify(titleResult))
  check('0.3 title snapshots: blank omitted and subagent excluded', titleByName.s3 === undefined && titleByName.s2?.title === '第二个会话' && titleByName.s4 === undefined, JSON.stringify(titleResult.sessions))
  /* 新版连接服务：没有 requestRejection，使用 admit() 或 WebServer 已传入的 peer。 */
  const allowed = requestRejection({}, { admit: () => ({ peer: { id: 'peer-1' } }) }, undefined)
  const denied = requestRejection({}, { admit: () => ({ rejection: 403 }) }, undefined)
  check('0.3 connection.admit peer allowed', allowed === undefined)
  check('0.3 connection.admit rejection propagated', denied === 403)
  check('0.3 WebServer-admitted peer passes without connection lookup', requestRejection({}, undefined, { id: 'peer-2' }) === undefined && requestRejection({}, undefined, undefined) === 503)
  check('0.2.2 requestRejection still used', requestRejection({}, { requestRejection: () => 401 }, undefined) === 401)
  /* 0.3 悬浮层登录 URL：connection 不再有 authenticatedUrl，改从 entry-url 事件收集带 token 的入口。 */
  const fakeWebServer = { name: 'webserver' }
  const fakeCtx = {
    get(name) { return name === 'webServer' ? fakeWebServer : name === 'connection' ? {} : undefined },
    emit(owner, event, base, entries) {
      check('entry-url dispatched on webServer subject', owner === fakeWebServer && event === 'webserver/entry-url' && base === 'http://127.0.0.1:8080/')
      entries.push({ label: 'other', url: 'http://127.0.0.1:8080/some-path', open: false }, { label: 'dsh web', url: 'http://127.0.0.1:8080/?token=signed', open: true })
    },
  }
  check('0.3 authenticatedUrl reads token entry from webserver/entry-url', authenticatedUrlOf(fakeCtx, 'http://127.0.0.1:8080/') === 'http://127.0.0.1:8080/?token=signed')
  const legacyCtx = { get(name) { return name === 'connection' ? { authenticatedUrl: (base) => base + '?token=legacy' } : undefined } }
  check('0.2.2 authenticatedUrl still preferred', authenticatedUrlOf(legacyCtx, 'http://127.0.0.1:8080/') === 'http://127.0.0.1:8080/?token=legacy')

  console.log('float 平台分支纯函数')
  const binRoot = '/plugin/desktop/float/bin'
  const macArm = floatPlatform.floatBinaryCandidates('darwin', 'arm64', binRoot)
  check('float binary candidates darwin arm64 顺序', macArm[0].endsWith('gufa-float-macos-arm64') && macArm[1].endsWith('gufa-float-macos-universal'), JSON.stringify(macArm))
  const macX64 = floatPlatform.floatBinaryCandidates('darwin', 'x64', binRoot)
  check('float binary candidates darwin x64 顺序', macX64[0].endsWith('gufa-float-macos-x64'), JSON.stringify(macX64))
  const winBins = floatPlatform.floatBinaryCandidates('win32', 'x64', binRoot)
  check('float binary candidates win32', winBins[0] === '/plugin/desktop/float/bin/win-x64/gufa-float-win.exe' && winBins[1].endsWith('gufa-float-win.exe'), JSON.stringify(winBins))
  const linuxBins = floatPlatform.floatBinaryCandidates('linux', 'x64', binRoot)
  check('float binary candidates linux', linuxBins[0] === '/plugin/desktop/float/bin/linux-x64/gufa-float-linux', JSON.stringify(linuxBins))
  check('float binary candidates 未知平台为空', floatPlatform.floatBinaryCandidates('aix', 'x64', binRoot).length === 0)

  const tasklistOut = [
    '"gufa-float-win.exe","1234","Console","1","10,000 K"',
    '"gufa-float-win.exe","5678","Console","1","10,000 K"',
    'INFO: No tasks are running which match the specified criteria.',
    '',
  ].join('\n')
  check('parseTasklistPids 解析 CSV', JSON.stringify(floatPlatform.parseTasklistPids(tasklistOut)) === '[1234,5678]', JSON.stringify(floatPlatform.parseTasklistPids(tasklistOut)))
  check('parseTasklistPids 空输入', floatPlatform.parseTasklistPids('').length === 0)

  const psArray = JSON.stringify({ ok: true, accessibility: true, apps: [
    { pid: 10, owner: 'chrome', title: 'Chrome', bundleId: '', windowNumber: 1, frontmost: 0 },
    { pid: 11, owner: 'wechat', title: 'WeChat', bundleId: '', windowNumber: 2, frontmost: 1 },
  ] })
  const psParsed = floatPlatform.parsePowerShellWindowList(psArray)
  check('parsePowerShellWindowList 数组 + name 回填', psParsed !== null && psParsed.apps.length === 2 && psParsed.apps[0].name === 'chrome', JSON.stringify(psParsed))
  const psSingle = floatPlatform.parsePowerShellWindowList(JSON.stringify({ ok: true, accessibility: true, apps: { pid: 12, owner: 'code', title: 'VS Code' } }))
  check('parsePowerShellWindowList 单对象转数组', psSingle !== null && psSingle.apps.length === 1 && psSingle.apps[0].name === 'code', JSON.stringify(psSingle))
  check('parsePowerShellWindowList ok:false', floatPlatform.parsePowerShellWindowList(JSON.stringify({ ok: false })) === null)
  check('parsePowerShellWindowList 非法 JSON', floatPlatform.parsePowerShellWindowList('not-json') === null)
  const psFiltered = floatPlatform.parsePowerShellWindowList(JSON.stringify({ ok: true, apps: [
    { pid: 1, owner: 'a', title: '' },
    { pid: 0, owner: 'b', title: 'B' },
    { pid: 2, owner: 'c', title: 'C' },
  ] }))
  check('parsePowerShellWindowList 过滤空标题/非法 pid', psFiltered !== null && psFiltered.apps.length === 1 && psFiltered.apps[0].pid === 2, JSON.stringify(psFiltered))

  const wmctrlOut = [
    '0x03e00007  0 1234 host One Title With Spaces',
    '0x03e00008  0 1234 host One Title With Spaces',
    '0x03e00009  1 4321 host Another',
    'malformed line',
  ].join('\n')
  const wmApps = floatPlatform.parseWmctrlWindowList(wmctrlOut, (pid) => (pid === 1234 ? 'chrome' : 'wechat'))
  check('parseWmctrlWindowList 解析/去重/owner', wmApps.length === 2 && wmApps[0].owner === 'chrome' && wmApps[0].title === 'One Title With Spaces' && wmApps[1].owner === 'wechat', JSON.stringify(wmApps))
  const wmFallback = floatPlatform.parseWmctrlWindowList('0x1 0 999 host T', () => { throw new Error('gone') })
  check('parseWmctrlWindowList comm 失败回退 pid', wmFallback.length === 1 && wmFallback[0].owner === '999', JSON.stringify(wmFallback))

  console.log('ssh / assets / placeholders')
  const sshHosts = await call(router, 'ssh.hosts')
  check('ssh.hosts shape', Array.isArray(sshHosts.hosts))
  const monaco = await router.assets.find((item) => item.prefix === 'monaco').resolver('loader.js')
  check('monaco loader asset resolves', monaco !== undefined && monaco.type.includes('javascript'), JSON.stringify(monaco))
  const xterm = await router.assets.find((item) => item.prefix === 'xterm').resolver('xterm.js')
  check('xterm asset resolves', xterm !== undefined)
  check('ws channel registered', router.sockets.some((item) => item.channel === 'terminal'))
  check('chat stream registered', router.streams.has('chat.stream'))
  check('api method count', router.methods.size >= 20, String(router.methods.size))
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
