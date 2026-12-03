import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { GitHubApiError, type Artifact, type WorkflowRun } from './githubApi.ts';
import type { PreviewContext } from './preview.ts';
import { zipEntries } from './zip.ts';

const POLL_MS = 15_000;
/** Both workflows start on one event, so the build's run can be created a little before this one. */
const SAME_EVENT_SLACK_MS = 120_000;

/** Why a preview has no build to deploy, as opposed to a deploy that failed. */
export class BuildError extends Error {
	name = 'BuildError';
}

export interface BuildCommit {
	sha: string;
	branch: string;
}

const short = (sha: string) => sha.slice(0, 7);

/** The token cannot read Actions, which waiting cannot fix. */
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

/** Waits for the newest build of the commit to finish, and fails unless it succeeded. */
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
		await sleep(POLL_MS);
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
	return topLevel === '.git' || topLevel === '.npmrc' || topLevel.startsWith('.env');
}

function entryPath(name: string): string[] {
	const segments = name.replace(/\/$/, '').split('/');
	if (name.includes('\\') || name.includes('\0') || segments.some((segment) => ['', '.', '..'].includes(segment))) {
		throw new BuildError(`The artifact holds a path this action does not unpack: ${JSON.stringify(name)}`);
	}
	return segments;
}

/** Runs nothing from the archive, and writes only regular files and directories, inside `directory`. */
async function unpack(context: PreviewContext, archive: Buffer, directory: string): Promise<void> {
	const leftOut = new Set<string>();
	for (const entry of zipEntries(archive)) {
		const segments = entryPath(entry.name);
		if (isLeftOut(segments[0])) {
			leftOut.add(segments[0]);
			continue;
		}
		if (entry.symbolicLink) {
			throw new BuildError(`The artifact holds a symbolic link, which this action does not deploy: ${entry.name}`);
		}
		const target = join(directory, ...segments);
		if (entry.directory) {
			await mkdir(target, { recursive: true });
			continue;
		}
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, entry.read(), { flag: 'wx', mode: entry.executable ? 0o755 : 0o644 });
	}
	if (leftOut.size > 0) context.log.info(`Left out of the deploy: ${[...leftOut].sort().join(', ')}`);
}

/** Waits for the commit's build and unpacks its artifact into a new directory, which the caller removes. */
export async function downloadBuild(context: PreviewContext, commit: BuildCommit): Promise<string> {
	const run = await waitForBuild(context, commit);
	const artifact = await findArtifact(context, run);
	const name = context.inputs.buildArtifact;
	if (!artifact) throw new BuildError(`${run.html_url} has no artifact named ${name}: it uploaded none, or it expired`);
	if (artifact.expired) throw new BuildError(`The ${name} artifact of ${run.html_url} has expired: rerun that build`);
	let archive: Buffer;
	try {
		archive = await context.github.artifactArchive(artifact.id);
	} catch (error) {
		throw isPermissionError(error) ? permissionError(error) : error;
	}
	const directory = await mkdtemp(join(context.scratch, 'harper-build-'));
	try {
		await unpack(context, archive, directory);
	} catch (error) {
		await rm(directory, { recursive: true, force: true });
		throw error;
	}
	return directory;
}
