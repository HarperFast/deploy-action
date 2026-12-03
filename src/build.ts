import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { GitHubApiError, type Artifact, type PullRequest, type WorkflowRun } from './githubApi.ts';
import type { PreviewContext } from './preview.ts';
import { zipEntries, type ZipEntry } from './zip.ts';

const POLL_MS = 15_000;
/** Both workflows start on one event, so the build's run can be created a little before this one. */
const SAME_EVENT_SLACK_MS = 120_000;
const GIB = 1024 ** 3;
// The archive and each file are held in memory whole.
const MAX_ARCHIVE_BYTES = 2 * GIB;
const MAX_FILE_BYTES = GIB;
const MAX_BUILD_BYTES = 4 * GIB;
// A logged name could start a workflow command: a control character ends the line, and the runner reads `##[` anywhere.
const UNSAFE_NAME = /[\x00-\x1f\x7f]|##\[/;

export class BuildError extends Error {
	name = 'BuildError';
}

interface BuildCommit {
	number: number;
	sha: string;
	branch: string;
}

const short = (sha: string) => sha.slice(0, 7);

function isPermissionError(error: unknown): boolean {
	return error instanceof GitHubApiError && (error.status === 401 || error.status === 403);
}

function permissionError(error: unknown): Error {
	return new Error(`${(error as Error).message}. build_workflow needs the job to have permissions: actions: read`, {
		cause: error,
	});
}

/** A first attempt takes no build from before its own event, such as a reopened PR's earlier build. */
async function earliestBuild({ github, run }: PreviewContext): Promise<number> {
	// A rerun's own start can be later than the build it is meant to deploy.
	if (run.attempt > 1) return -Infinity;
	try {
		return Date.parse((await github.workflowRun(run.id)).created_at) - SAME_EVENT_SLACK_MS;
	} catch (error) {
		throw isPermissionError(error) ? permissionError(error) : error;
	}
}

/** Only this repository's own branch counts: a fork's PR can build the same commit, and must never be deployed. */
async function newestBuild(
	context: PreviewContext,
	commit: BuildCommit,
	since: number
): Promise<WorkflowRun | undefined> {
	const { github, inputs, repository } = context;
	let newest: WorkflowRun | undefined;
	for await (const run of github.workflowRuns(inputs.buildWorkflow!, { event: 'pull_request', headSha: commit.sha })) {
		if (run.event !== 'pull_request' || run.head_sha !== commit.sha || run.head_branch !== commit.branch) continue;
		if (run.head_repository?.full_name !== repository) continue;
		const created = Date.parse(run.created_at);
		if (!(created >= since)) continue;
		if (
			!newest ||
			run.run_number > newest.run_number ||
			(run.run_number === newest.run_number && created > Date.parse(newest.created_at))
		) {
			newest = run;
		}
	}
	return newest;
}

/** A PR that closed or moved on no longer wants this commit's build. One that cannot be read is checked after the deploy. */
async function stopIfSuperseded(
	{ github, inputs }: PreviewContext,
	commit: BuildCommit,
	warn: (message: string) => void
): Promise<void> {
	let pullRequest: PullRequest;
	try {
		pullRequest = await github.pullRequest(commit.number);
	} catch (error) {
		warn(`Could not check PR #${commit.number}: ${(error as Error).message}`);
		return;
	}
	const { state, head } = pullRequest;
	if (state !== 'open' || head.sha !== commit.sha) {
		throw new BuildError(
			`Stopped before deploying the ${inputs.buildWorkflow} build of ${short(commit.sha)}: PR #${commit.number} is ${state} at ${short(head.sha)}`
		);
	}
}

async function waitForBuild(context: PreviewContext, commit: BuildCommit): Promise<WorkflowRun> {
	const { inputs, log, now, sleep } = context;
	const workflow = inputs.buildWorkflow!;
	const deadline = now() + inputs.buildTimeoutMinutes * 60_000;
	const since = await earliestBuild(context);
	let said = '';
	const say = (message: string, warn = false) => {
		if (message === said) return;
		said = message;
		if (warn) log.warning(message);
		else log.info(message);
	};
	for (;;) {
		let run: WorkflowRun | undefined;
		try {
			run = await newestBuild(context, commit, since);
		} catch (error) {
			if (isPermissionError(error)) throw permissionError(error);
			say(
				`Could not list the ${workflow} runs for ${short(commit.sha)}, so retrying: ${(error as Error).message}`,
				true
			);
		}
		if (run?.status === 'completed') {
			if (run.conclusion !== 'success') {
				throw new BuildError(
					`The ${workflow} run for ${short(commit.sha)} finished as ${run.conclusion}, so there is nothing to deploy: ${run.html_url}`
				);
			}
			log.info(`Deploying the build from ${run.html_url}`);
			return run;
		}
		if (run) say(`The ${workflow} run for ${short(commit.sha)} is ${run.status}: ${run.html_url}`);
		else if (!said) say(`Waiting for a ${workflow} run for ${short(commit.sha)}`);
		if (now() >= deadline) {
			throw new BuildError(
				run
					? `The ${workflow} run for ${short(commit.sha)} is still ${run.status} after ${inputs.buildTimeoutMinutes} minutes: ${run.html_url}`
					: `No ${workflow} run for ${short(commit.sha)} after ${inputs.buildTimeoutMinutes} minutes. ` +
							`build_workflow has to name a workflow that runs on pull_request for this repository's branches.`
			);
		}
		await sleep(Math.min(POLL_MS, deadline - now()));
		// A superseded run would otherwise hold the PR's concurrency group until build_timeout.
		await stopIfSuperseded(context, commit, (message) => say(message, true));
	}
}

async function findArtifact(context: PreviewContext, run: WorkflowRun): Promise<Artifact | undefined> {
	const name = context.inputs.buildArtifact;
	try {
		for await (const artifact of context.github.runArtifacts(run.id, name)) {
			if (artifact.name === name) return artifact;
		}
	} catch (error) {
		throw isPermissionError(error) ? permissionError(error) : error;
	}
	return undefined;
}

/** The CLI runs in this directory with the identity token and loads `.env` there; npm reads `.npmrc`; `.git` is no part of an app. */
function isLeftOut(topLevel: string): boolean {
	// A macOS runner's file system ignores case, so `.ENV` is the `.env` the CLI loads.
	const name = topLevel.toLowerCase();
	return name === '.git' || name === '.npmrc' || name.startsWith('.env');
}

function entryPath(name: string): string[] {
	const segments = name.replace(/\/$/, '').split('/');
	if (name.includes('\\') || UNSAFE_NAME.test(name) || segments.some((segment) => ['', '.', '..'].includes(segment))) {
		throw new BuildError(`The artifact holds a path this action does not unpack: ${JSON.stringify(name)}`);
	}
	return segments;
}

async function unpack(context: PreviewContext, archive: Buffer, directory: string): Promise<void> {
	const leftOut = new Set<string>();
	const kept: { entry: ZipEntry; target: string }[] = [];
	let total = 0;
	for (const entry of zipEntries(archive)) {
		const segments = entryPath(entry.name);
		if (isLeftOut(segments[0])) {
			leftOut.add(segments[0]);
			continue;
		}
		if (entry.symbolicLink) {
			throw new BuildError(`The artifact holds a symbolic link, which this action does not deploy: ${entry.name}`);
		}
		total += entry.size;
		if (entry.size > MAX_FILE_BYTES || total > MAX_BUILD_BYTES) {
			throw new BuildError(
				`The artifact unpacks to more than this action deploys (${MAX_FILE_BYTES / GIB} GiB a file, ${MAX_BUILD_BYTES / GIB} GiB in all), at ${entry.name}`
			);
		}
		kept.push({ entry, target: join(directory, ...segments) });
	}
	for (const { entry, target } of kept) {
		if (entry.directory) {
			await mkdir(target, { recursive: true });
			continue;
		}
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, entry.read(), { flag: 'wx', mode: entry.executable ? 0o755 : 0o644 });
	}
	if (leftOut.size > 0) context.log.info(`Left out of the deploy: ${[...leftOut].sort().join(', ')}`);
}

/** The caller removes the directory it returns. */
export async function downloadBuild(context: PreviewContext, commit: BuildCommit): Promise<string> {
	const run = await waitForBuild(context, commit);
	const artifact = await findArtifact(context, run);
	const name = context.inputs.buildArtifact;
	if (!artifact) throw new BuildError(`${run.html_url} has no artifact named ${name}: it uploaded none, or it expired`);
	if (artifact.expired) throw new BuildError(`The ${name} artifact of ${run.html_url} has expired: rerun that build`);
	if ((artifact.size_in_bytes ?? 0) > MAX_ARCHIVE_BYTES) {
		throw new BuildError(
			`The ${name} artifact of ${run.html_url} is larger than the ${MAX_ARCHIVE_BYTES / GIB} GiB this action downloads`
		);
	}
	let archive: Buffer;
	try {
		archive = await context.github.artifactArchive(artifact.id, MAX_ARCHIVE_BYTES);
	} catch (error) {
		throw isPermissionError(error) ? permissionError(error) : error;
	}
	const directory = await mkdtemp(join(context.scratch, 'harper-build-'));
	try {
		await unpack(context, archive, directory);
		await stopIfSuperseded(context, commit, (message) => context.log.warning(message));
	} catch (error) {
		await rm(directory, { recursive: true, force: true }).catch((removal) =>
			context.log.warning(`Could not remove the downloaded build: ${removal.message}`)
		);
		throw error;
	}
	return directory;
}
