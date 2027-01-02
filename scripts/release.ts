import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const GIT_BIN = '/usr/bin/git';
const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const TAG_REGEX = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function assertValidTag(name: string): string {
  if (!TAG_REGEX.test(name)) {
    throw new Error(`Invalid release tag "${name}".`);
  }
  return name;
}

function git(args: string[]): string {
  return execFileSync(GIT_BIN, args, { // NOSONAR: fixed git binary, argv only, no shell, version arg is semver-validated
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitInherit(args: string[]): void {
  execFileSync(GIT_BIN, args, { stdio: 'inherit' }); // NOSONAR: fixed git binary, argv only, no shell
}

function tagExists(name: string): boolean {
  const validatedTag = assertValidTag(name);
  try {
    execFileSync(GIT_BIN, ['rev-parse', '--verify', '--quiet', `refs/tags/${validatedTag}`], { // NOSONAR: fixed git binary, argv only, no shell, tag is regex-validated
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function remoteTagExists(name: string): boolean {
  const validatedTag = assertValidTag(name);
  try {
    const out = git(['ls-remote', '--tags', 'origin', '--', `refs/tags/${validatedTag}`]);
    return out.length > 0;
  } catch {
    return false;
  }
}

// 1. Parse args
let dryRun = false;
let rawVersion: string | undefined;
for (const arg of process.argv.slice(2)) {
  if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg.startsWith('-')) {
    console.error(`\x1b[31mError:\x1b[0m Unknown flag: ${arg}`);
    process.exit(1);
  } else if (rawVersion === undefined) {
    rawVersion = arg;
  } else {
    console.error(`\x1b[31mError:\x1b[0m Unexpected extra argument: ${arg}`);
    process.exit(1);
  }
}

if (!rawVersion) {
  console.error('\x1b[31mError:\x1b[0m Please provide a version number (e.g., bun release 1.0.5)');
  process.exit(1);
}

const version = rawVersion.replace(/^v/, '').trim();
if (!SEMVER_REGEX.test(version)) {
  console.error(`\x1b[31mError:\x1b[0m "${version}" is not a valid semver string (format: X.Y.Z)`);
  process.exit(1);
}

const tag = assertValidTag(`v${version}`);
const rootDir = resolve(__dirname, '..');

// 2. Pre-flight Git Checks
let preflightIssues: string[] = [];
try {
  const branch = git(['branch', '--show-current']);
  if (branch !== 'main') {
    preflightIssues.push(`Releases must be cut from "main" (currently on "${branch}").`);
  }

  const status = git(['status', '--porcelain']);
  if (status) {
    preflightIssues.push(`Working directory has uncommitted or unstaged changes:\n${status}`);
  }
} catch (err: unknown) {
  preflightIssues.push(`Git pre-check failed: ${err}`);
}

if (tagExists(tag)) preflightIssues.push(`Local tag "${tag}" already exists. Bump the version.`);
try {
  if (remoteTagExists(tag)) preflightIssues.push(`Remote tag "${tag}" already exists on origin.`);
} catch (err: unknown) {
  preflightIssues.push(`Could not check remote tag "${tag}": ${err}`);
}

if (preflightIssues.length > 0) {
  if (dryRun) {
    console.log('\x1b[33mPre-flight warnings (ignored for --dry-run):\x1b[0m');
    for (const issue of preflightIssues) console.log(`  ⚠ ${issue}`);
    console.log('');
  } else {
    for (const issue of preflightIssues) console.error(`\x1b[31mError:\x1b[0m ${issue}`);
    process.exit(1);
  }
}

// 3. Paths to target files
const pkgPath = resolve(rootDir, 'package.json');
const tauriPath = resolve(rootDir, 'src-tauri/tauri.conf.json');
const cargoPath = resolve(rootDir, 'src-tauri/Cargo.toml');

const targetFiles = [pkgPath, tauriPath, cargoPath].filter((p) => existsSync(p));

console.log(`\n\x1b[36m🚀 Preparing release ${tag}...${dryRun ? ' (dry run)' : ''}\x1b[0m\n`);

// 4. Dry-run: show planned bumps and exit
if (dryRun) {
  for (const file of targetFiles) {
    console.log(`  • ${file.replace(rootDir + '/', '')}: -> ${version}`);
  }
  console.log('\nPlanned git actions:');
  console.log(`  git add ${targetFiles.map((f) => f.replace(rootDir + '/', '')).join(' ')}`);
  console.log(`  git commit -m "chore(release): bump version to ${tag}"`);
  console.log('  git push origin main');
  console.log(`  git tag -a ${tag} -m "Release ${tag}"`);
  console.log(`  git push origin ${tag}`);
  console.log('\n\x1b[32m✔ Dry run complete — no files modified, no git writes.\x1b[0m\n');
  process.exit(0);
}

// 5. Update version files
if (existsSync(pkgPath)) {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.version = version;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  console.log(`  ✓ Synced package.json (${version})`);
}

if (existsSync(tauriPath)) {
  const tauri = JSON.parse(readFileSync(tauriPath, 'utf8'));
  tauri.version = version;
  writeFileSync(tauriPath, JSON.stringify(tauri, null, 2) + '\n');
  console.log(`  ✓ Synced src-tauri/tauri.conf.json (${version})`);
}

if (existsSync(cargoPath)) {
  let cargoContent = readFileSync(cargoPath, 'utf8');
  cargoContent = cargoContent.replace(/^version = ".*?"/m, `version = "${version}"`);
  writeFileSync(cargoPath, cargoContent);
  console.log(`  ✓ Synced src-tauri/Cargo.toml (${version})`);
}

// 6. Git commit, tag, and push
try {
  console.log('\n\x1b[36m📦 Committing and pushing to GitHub...\x1b[0m\n');

  gitInherit(['add', pkgPath, tauriPath, cargoPath]);

  const stagedChanges = git(['diff', '--staged', '--name-only']);
  if (stagedChanges.length > 0) {
    gitInherit(['commit', '-m', `chore(release): bump version to ${tag}`]);
    console.log(`  ✓ Created commit for ${tag}`);
  } else {
    console.log('  ℹ Version files were already up-to-date in HEAD (no new commit needed).');
  }

  gitInherit(['push', 'origin', 'main']);

  gitInherit(['tag', '-a', tag, '-m', `Release ${tag}`]);
  gitInherit(['push', 'origin', tag]);

  console.log(`\n\x1b[32m✔ Successfully tagged and published ${tag}!\x1b[0m`);
  console.log('GitHub Actions is now compiling the release bundle.\n');
} catch (error) {
  console.error('\n\x1b[31mRelease process failed:\x1b[0m', error);
  process.exit(1);
}
