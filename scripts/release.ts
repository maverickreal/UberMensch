import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const GIT_BIN = '/usr/bin/git';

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
  try {
    execFileSync(GIT_BIN, ['rev-parse', '--verify', '--quiet', `refs/tags/${name}`], { // NOSONAR: fixed git binary, argv only, no shell
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

// 1. Validate version argument
const rawVersion = process.argv[2];
if (!rawVersion) {
  console.error('\x1b[31mError:\x1b[0m Please provide a version number (e.g., bun release 1.0.5)');
  process.exit(1);
}

const version = rawVersion.replace(/^v/, '').trim();
const semverRegex = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
if (!semverRegex.test(version)) {
  console.error(`\x1b[31mError:\x1b[0m "${version}" is not a valid semver string (format: X.Y.Z)`);
  process.exit(1);
}

const tag = `v${version}`;
const rootDir = resolve(__dirname, '..');

// 2. Pre-flight Git Checks
try {
  // Ensure we are on the main branch
  const branch = git(['branch', '--show-current']);
  if (branch !== 'main') {
    console.error(`\x1b[31mError:\x1b[0m Releases must be cut from "main" (currently on "${branch}").`);
    process.exit(1);
  }

  // Ensure working directory is clean
  const status = git(['status', '--porcelain']);
  if (status) {
    console.error('\n\x1b[31mError: Working directory has uncommitted or unstaged changes:\x1b[0m');
    console.error(status);
    console.error('\n\x1b[33mCommit or stash changes before running a release.\x1b[0m\n');
    process.exit(1);
  }
} catch (err: unknown) {
  console.error('\x1b[31mGit pre-check failed:\x1b[0m', err);
  process.exit(1);
}

// Check if tag already exists locally or remotely
if (tagExists(tag)) {
  console.error(`\x1b[31mError:\x1b[0m Local tag "${tag}" already exists. Bump the version.`);
  process.exit(1);
}

// 3. Paths to target files
const pkgPath = resolve(rootDir, 'package.json');
const tauriPath = resolve(rootDir, 'src-tauri/tauri.conf.json');
const cargoPath = resolve(rootDir, 'src-tauri/Cargo.toml');

console.log(`\n\x1b[36m🚀 Preparing release ${tag}...\x1b[0m\n`);

// 4. Update package.json
if (existsSync(pkgPath)) {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.version = version;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  console.log(`  ✓ Synced package.json (${version})`);
}

// 5. Update src-tauri/tauri.conf.json
if (existsSync(tauriPath)) {
  const tauri = JSON.parse(readFileSync(tauriPath, 'utf8'));
  tauri.version = version;
  writeFileSync(tauriPath, JSON.stringify(tauri, null, 2) + '\n');
  console.log(`  ✓ Synced src-tauri/tauri.conf.json (${version})`);
}

// 6. Update src-tauri/Cargo.toml
if (existsSync(cargoPath)) {
  let cargoContent = readFileSync(cargoPath, 'utf8');
  cargoContent = cargoContent.replace(/^version = ".*?"/m, `version = "${version}"`);
  writeFileSync(cargoPath, cargoContent);
  console.log(`  ✓ Synced src-tauri/Cargo.toml (${version})`);
}

// 7. Git commit, tag, and push
try {
  console.log('\n\x1b[36m📦 Committing and pushing to GitHub...\x1b[0m\n');

  gitInherit(['add', pkgPath, tauriPath, cargoPath]);

  // Check if anything was staged before committing
  const stagedChanges = git(['diff', '--staged', '--name-only']);
  if (stagedChanges.length > 0) {
    gitInherit(['commit', '-m', `chore(release): bump version to ${tag}`]);
    console.log(`  ✓ Created commit for ${tag}`);
  } else {
    console.log(`  ℹ Version files were already up-to-date in HEAD (no new commit needed).`);
  }

  // Push main branch if there are any unpushed commits
  gitInherit(['push', 'origin', 'main']);

  // Create annotated tag and push
  gitInherit(['tag', '-a', tag, '-m', `Release ${tag}`]);
  gitInherit(['push', 'origin', tag]);

  console.log(`\n\x1b[32m✔ Successfully tagged and published ${tag}!\x1b[0m`);
  console.log('GitHub Actions is now compiling the release bundle.\n');
} catch (error) {
  console.error('\n\x1b[31mRelease process failed:\x1b[0m', error);
  process.exit(1);
}
