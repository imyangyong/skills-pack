#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SKILLS_BIN = createRequire(import.meta.url).resolve('skills/bin/cli.mjs')

const CLI_OPTIONS = {
  'global': { type: 'boolean', short: 'g' },
  'local': { type: 'boolean', short: 'l' },
  'agent': { type: 'string', short: 'a', multiple: true },
  'include': { type: 'string', short: 's', multiple: true },
  'exclude': { type: 'string', short: 'e', multiple: true },
  'category': { type: 'string', short: 'c', multiple: true },
  'copy': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  'help': { type: 'boolean', short: 'h' },
  'version': { type: 'boolean', short: 'v' },
}

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(PACKAGE_ROOT, relativePath), 'utf8'))
}

function splitList(values = []) {
  return values.flatMap(v => v.split(',')).map(s => s.trim()).filter(Boolean)
}

function resolveScope(flagScope, posScope) {
  if (flagScope && posScope && flagScope !== posScope)
    throw new Error(`Conflicting scopes: ${flagScope} and ${posScope}.`)
  return posScope ?? flagScope
}

function resolveCommand(positionals, flagScope) {
  const [first, second, ...extra] = positionals
  if (extra.length > 0)
    throw new Error(`Unexpected argument(s): ${extra.join(' ')}`)

  if (!first) {
    return {
      action: flagScope ? 'install' : 'help',
      scope: flagScope,
    }
  }

  if (first === 'global' || first === 'local') {
    if (second)
      throw new Error(`Unexpected argument: ${second}`)
    return {
      action: 'install',
      scope: resolveScope(flagScope, first),
    }
  }

  if (first === 'list') {
    if (second)
      throw new Error(`Unexpected argument: ${second}`)
    return { action: 'list', scope: flagScope }
  }

  if (first === 'clean') {
    if (second && second !== 'global' && second !== 'local')
      throw new Error(`Invalid clean scope: ${second}`)
    return {
      action: 'clean',
      scope: resolveScope(flagScope, second),
    }
  }

  throw new Error(`Unknown command: ${first}`)
}

function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: CLI_OPTIONS,
    allowPositionals: true,
    strict: true,
  })

  if (values.global && values.local)
    throw new Error('Cannot combine --global and --local.')

  const flagScope = values.global
    ? 'global'
    : (values.local ? 'local' : undefined)

  const command = values.version || values.help
    ? { action: 'help', scope: flagScope }
    : resolveCommand(positionals, flagScope)

  return {
    ...command,
    agents: splitList(values.agent),
    include: splitList(values.include),
    exclude: splitList(values.exclude),
    categories: splitList(values.category),
    copy: Boolean(values.copy),
    dryRun: Boolean(values['dry-run']),
    help: Boolean(values.help),
    version: Boolean(values.version),
  }
}

function matchAny(patterns, candidates) {
  return patterns.some((pattern) => {
    const escaped = pattern
      .replaceAll(/[.+^${}()|[\]\\]/g, '\\$&')
      .replaceAll('*', '.*')
      .replaceAll('?', '.')
    const re = new RegExp(`^${escaped}$`, 'i')
    return candidates.some(value => re.test(value))
  })
}

function filterCatalog(catalog, { categories, include, exclude }) {
  return catalog.flatMap((entry) => {
    if (categories.length > 0 && !matchAny(categories, [entry.category]))
      return []

    const skills = entry.skills.filter((name) => {
      const candidates = [name, entry.source, `${entry.source}#${name}`]
      const included = include.length === 0 || matchAny(include, candidates)
      const excluded = exclude.length > 0 && matchAny(exclude, candidates)
      return included && !excluded
    })

    if (skills.length === 0)
      return []

    return [
      {
        ...entry,
        skills,
        useWildcard: Boolean(entry.whole && skills.length === entry.skills.length),
      },
    ]
  })
}

function scopeLabel(scope) {
  return scope === 'global'
    ? 'global (~/.agents)'
    : `local (${process.cwd()})`
}

function scopeFlags(opts) {
  return [
    ...(opts.scope === 'global'
      ? ['-g']
      : []),
    ...(opts.agents.length > 0
      ? ['-a', ...opts.agents]
      : []),
  ]
}

function runSkills(args, dryRun) {
  if (dryRun) {
    console.log(`[dry-run] skills ${args.join(' ')}`)
    return { ok: true, interrupted: false }
  }

  console.log(`\n$ skills ${args.join(' ')}`)
  const { error, signal, status } = spawnSync(process.execPath, [SKILLS_BIN, ...args], { stdio: 'inherit' })
  if (error) {
    console.error(`Failed to run skills CLI: ${error.message}`)
    return { ok: false, interrupted: false }
  }
  if (signal === 'SIGINT' || signal === 'SIGTERM')
    return { ok: false, interrupted: true }
  return { ok: status === 0, interrupted: false }
}

function handleInstall(entries, opts) {
  const total = entries.reduce((sum, e) => sum + e.skills.length, 0)
  if (total === 0) {
    console.log('No skills matched the provided filters.')
    return
  }

  const label = scopeLabel(opts.scope)
  console.log(`Installing ${total} skills from ${entries.length} sources to ${label}...`)

  const failed = []
  for (const entry of entries) {
    const args = [
      'add',
      entry.source,
      ...scopeFlags(opts),
      ...(opts.copy
        ? ['--copy']
        : []),
      '--skill',
      ...(entry.useWildcard
        ? ['*']
        : entry.skills),
      '-y',
    ]
    const res = runSkills(args, opts.dryRun)
    if (res.interrupted) {
      process.exitCode = 130
      return
    }
    if (!res.ok)
      failed.push(entry.source)
  }

  if (failed.length > 0) {
    console.error(`\nFailed sources (${failed.length}): ${failed.join(', ')}`)
    process.exitCode = 1
    return
  }

  console.log(`\nDone! Synced ${total} skills to ${label}.`)
}

function handleClean(entries, opts) {
  const names = [
    ...new Set(entries.flatMap(e => e.skills)),
  ]
  if (names.length === 0) {
    console.log('No skills matched the provided filters.')
    return
  }

  console.log(`Cleaning up to ${names.length} skill(s) from ${scopeLabel(opts.scope)}...`)
  const res = runSkills([
    'remove',
    ...names,
    ...scopeFlags(opts),
    '-y',
  ], opts.dryRun)
  if (!res.ok)
    process.exitCode = res.interrupted ? 130 : 1
}

function handleList(entries) {
  const skills = entries.flatMap(e => e.skills.map(name => ({ name, source: e.source, category: e.category })))
  if (skills.length === 0) {
    console.log('No skills matched.')
    return
  }

  for (const [category, items] of Map.groupBy(skills, s => s.category)) {
    console.log(`\n[${category}] (${items.length})`)
    for (const item of items)
      console.log(`  - ${item.name}  (${item.source})`)
  }
  console.log(`\nTotal: ${skills.length} skills`)
}

function printHelp(pkg) {
  console.log(`
${pkg.name} v${pkg.version} - Install, filter, and clean curated agent skills

Usage:
  pnpm dlx ${pkg.name} <command> [options]

Commands:
  global                 Install skills globally (~/.agents/skills + global agents)
  local                  Install skills locally (./.agents/skills + project agents)
  clean <global|local>   Remove skills belonging to this pack (safe for other skills)
  list                   List skills in this pack (supports filter options)

Options:
  -g, --global           Target global user directory (~/)
  -l, --local            Target current project directory (./)
  -a, --agent <names>    Target specific agent(s) (comma-separated or repeated)
  -s, --include <globs>  Include matching skill names or sources (comma-separated or repeated)
  -e, --exclude <globs>  Exclude matching skill names or sources (comma-separated or repeated)
  -c, --category <names> Filter by category (comma-separated or repeated)
  --copy                 Copy files instead of symlinking
  --dry-run              Preview commands without executing them
  -h, --help             Show this help message
  -v, --version          Show version

Examples:
  pnpm dlx ${pkg.name} global
  pnpm dlx ${pkg.name} global -a claude-code -e "vue-*,lark-*"
  pnpm dlx ${pkg.name} local -c Workflow,Writing -a claude-code,cursor
  pnpm dlx ${pkg.name} clean global -s "lark-*"
  pnpm dlx ${pkg.name} clean local
  pnpm dlx ${pkg.name} list -c Workflow
`.trim())
}

function main() {
  const pkg = readJson('package.json')
  let opts
  try {
    opts = parseCliArgs(process.argv.slice(2))
  }
  catch (err) {
    console.error(err instanceof Error
      ? err.message
      : String(err))
    console.error('Run with --help for usage.')
    process.exitCode = 1
    return
  }

  if (opts.version) {
    console.log(pkg.version)
    return
  }
  if (opts.help || opts.action === 'help') {
    printHelp(pkg)
    return
  }

  const entries = filterCatalog(readJson('bin/catalog.json'), opts)
  if (opts.action === 'list') {
    handleList(entries)
    return
  }
  if (!opts.scope) {
    console.error('Please specify a scope: "global" (-g) or "local" (-l).')
    process.exitCode = 1
    return
  }

  if (opts.action === 'clean')
    handleClean(entries, opts)
  else
    handleInstall(entries, opts)
}

main()
