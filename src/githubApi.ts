const GET_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;
const REQUEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export class GitHubApiError extends Error {
	status: number;

	constructor(method: string, url: string, status: number, body: string) {
		super(`${method} ${new URL(url).pathname} answered ${status}: ${body.slice(0, 300)}`);
		this.name = 'GitHubApiError';
		this.status = status;
	}
}

export interface PullRequest {
	state: string;
	head: { sha: string };
}

export interface IssueComment {
	id: number;
	body?: string;
	author_association?: string;
	user?: { login?: string; type?: string };
}

export interface Deployment {
	id: number;
}

export interface DeploymentStatus {
	state: string;
}

export interface NewDeployment {
	ref: string;
	task: string;
	environment: string;
	description: string;
	payload: Record<string, unknown>;
}

export interface NewDeploymentStatus {
	state: string;
	description: string;
	log_url: string;
	environment_url?: string;
}

export interface WorkflowRun {
	id: number;
	run_number: number;
	event: string;
	status: string;
	conclusion: string | null;
	head_sha: string;
	head_branch: string | null;
	head_repository?: { full_name?: string } | null;
	html_url: string;
	created_at: string;
}

export interface Artifact {
	id: number;
	name: string;
	expired: boolean;
	size_in_bytes?: number;
}

export interface GitHubApiOptions {
	apiUrl: string;
	token: string;
	repository: string;
	sleep?: (milliseconds: number) => Promise<void>;
}

function nextPage(link: string | null): string | undefined {
	return link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
}

class ArchiveTooLargeError extends Error {
	name = 'ArchiveTooLargeError';
}

/** An error closing an unread body says nothing about the request, so it must not replace the reason for closing it. */
async function discard(response: Response): Promise<void> {
	await response.body?.cancel().catch(() => {});
}

async function readArchive(response: Response, maxBytes: number): Promise<Buffer> {
	const tooLarge = () => new ArchiveTooLargeError(`The artifact's archive is larger than ${maxBytes} bytes`);
	if (Number(response.headers.get('content-length')) > maxBytes) {
		await discard(response);
		throw tooLarge();
	}
	const chunks: Uint8Array[] = [];
	let length = 0;
	for await (const chunk of response.body ?? []) {
		length += chunk.length;
		if (length > maxBytes) throw tooLarge();
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, length);
}

export class GitHubApi {
	#apiUrl: string;
	#token: string;
	#repository: string;
	#sleep: (milliseconds: number) => Promise<void>;

	constructor({
		apiUrl,
		token,
		repository,
		sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
	}: GitHubApiOptions) {
		this.#apiUrl = apiUrl.replace(/\/+$/, '');
		this.#token = token;
		this.#repository = repository;
		this.#sleep = sleep;
	}

	get #repositoryUrl(): string {
		return `${this.#apiUrl}/repos/${this.#repository}`;
	}

	async #send(
		method: string,
		url: string,
		body?: unknown,
		redirect: 'follow' | 'manual' = 'follow'
	): Promise<Response> {
		const attempts = method === 'GET' ? GET_ATTEMPTS : 1;
		for (let attempt = 1; ; attempt++) {
			try {
				const response = await fetch(url, {
					method,
					headers: {
						'Accept': 'application/vnd.github+json',
						'Authorization': `Bearer ${this.#token}`,
						'Content-Type': 'application/json',
						'User-Agent': 'HarperFast/deploy-action',
						'X-GitHub-Api-Version': '2022-11-28',
					},
					body: body === undefined ? undefined : JSON.stringify(body),
					redirect,
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				});
				if (response.ok || (redirect === 'manual' && response.status >= 300 && response.status < 400)) {
					return response;
				}
				const failure = new GitHubApiError(method, url, response.status, await response.text());
				if (response.status < 500 || attempt >= attempts) throw failure;
			} catch (error) {
				if (error instanceof GitHubApiError && error.status < 500) throw error;
				if (attempt >= attempts) throw error;
			}
			await this.#sleep(attempt * RETRY_DELAY_MS);
		}
	}

	async #json<T>(method: string, path: string, body?: unknown): Promise<T> {
		const response = await this.#send(method, `${this.#repositoryUrl}${path}`, body);
		return response.json() as Promise<T>;
	}

	/** `field` names the list in an object-wrapped page, as the Actions endpoints answer. */
	async *#pages<T>(path: string, field?: string): AsyncGenerator<T> {
		let url: string | undefined = `${this.#repositoryUrl}${path}`;
		while (url) {
			const response: Response = await this.#send('GET', url);
			const page: any = await response.json();
			yield* (field ? page[field] : page) as T[];
			url = nextPage(response.headers.get('link'));
		}
	}

	pullRequest(number: number): Promise<PullRequest> {
		return this.#json('GET', `/pulls/${number}`);
	}

	comments(pullRequest: number): AsyncGenerator<IssueComment> {
		return this.#pages(`/issues/${pullRequest}/comments?per_page=100`);
	}

	createComment(pullRequest: number, body: string): Promise<IssueComment> {
		return this.#json('POST', `/issues/${pullRequest}/comments`, { body });
	}

	updateComment(id: number, body: string): Promise<IssueComment> {
		return this.#json('PATCH', `/issues/comments/${id}`, { body });
	}

	/** Newest first. */
	deployments(task: string, environment: string): AsyncGenerator<Deployment> {
		const query = new URLSearchParams({ task, environment, per_page: '100' });
		return this.#pages(`/deployments?${query}`);
	}

	createDeployment(deployment: NewDeployment): Promise<Deployment> {
		return this.#json('POST', '/deployments', {
			...deployment,
			auto_merge: false,
			required_contexts: [],
			production_environment: false,
			transient_environment: true,
		});
	}

	async latestDeploymentStatus(id: number): Promise<DeploymentStatus | undefined> {
		const statuses = await this.#json<DeploymentStatus[]>('GET', `/deployments/${id}/statuses?per_page=1`);
		return statuses[0];
	}

	setDeploymentStatus(id: number, status: NewDeploymentStatus): Promise<DeploymentStatus> {
		// Every PR shares one environment, so GitHub's automatic retirement would take down the other PRs' previews.
		return this.#json('POST', `/deployments/${id}/statuses`, { ...status, auto_inactive: false });
	}

	/** Newest first. */
	workflowRuns(workflow: string, { event, headSha }: { event: string; headSha: string }): AsyncGenerator<WorkflowRun> {
		const query = new URLSearchParams({ event, head_sha: headSha, per_page: '100' });
		return this.#pages(`/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}`, 'workflow_runs');
	}

	workflowRun(id: string): Promise<WorkflowRun> {
		return this.#json('GET', `/actions/runs/${encodeURIComponent(id)}`);
	}

	runArtifacts(runId: number, name: string): AsyncGenerator<Artifact> {
		const query = new URLSearchParams({ name, per_page: '100' });
		return this.#pages(`/actions/runs/${runId}/artifacts?${query}`, 'artifacts');
	}

	/**
	 * GitHub answers with a signed URL that lasts about a minute, so each attempt asks for a new one. It is fetched
	 * without the token, which stays with GitHub's API.
	 */
	async artifactArchive(id: number, maxBytes: number): Promise<Buffer> {
		const url = `${this.#repositoryUrl}/actions/artifacts/${id}/zip`;
		for (let attempt = 1; ; attempt++) {
			const redirect = await this.#send('GET', url, undefined, 'manual');
			try {
				if (redirect.ok) return await readArchive(redirect, maxBytes);
				await discard(redirect);
				const location = redirect.headers.get('location');
				if (!location) throw new Error(`GitHub gave no download URL for artifact ${id}`);
				const response = await fetch(new URL(location, url), { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
				if (!response.ok) {
					await discard(response);
					throw new Error(`The download of artifact ${id} answered ${response.status}`);
				}
				return await readArchive(response, maxBytes);
			} catch (error) {
				if (error instanceof ArchiveTooLargeError || attempt >= GET_ATTEMPTS) throw error;
			}
			await this.#sleep(attempt * RETRY_DELAY_MS);
		}
	}
}
