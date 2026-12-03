import { deepStrictEqual, match, ok, rejects, strictEqual } from 'node:assert';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { after, afterEach, before, beforeEach, suite, test } from 'node:test';
import { GitHubApi } from '../src/githubApi.ts';
import type { HarperOptions, HarperResult } from '../src/harperCli.ts';
import { readInputs } from '../src/inputs.ts';
import { runPreview, type PreviewContext } from '../src/preview.ts';
import { FakeGitHub, type FakeWorkflowRun } from './support/fakeGitHub.ts';
import { makeZip, type ZipFile } from './support/zip.ts';

const REPOSITORY = 'acme/shop';
const SHA = 'a'.repeat(40);
const NEWER_SHA = 'b'.repeat(40);
const URL = 'https://fix-cart.app.cluster.example.com/';
const RUN_URL = 'https://github.com/acme/shop/actions/runs/1';
const DEPLOY_OUTPUT = `message: done\nPreview: ${URL}\n`;
const MARKER = '<!-- harper-deploy-action:preview:shop -->';
const THIS_RUN = 1;
const THIS_RUN_CREATED = '2026-12-01T10:00:00Z';

function pullRequestEvent(action: string, overrides: Record<string, unknown> = {}) {
	return {
		action,
		pull_request: {
			number: 12,
			head: { ref: 'fix/cart', sha: SHA, repo: { full_name: REPOSITORY } },
			...overrides,
		},
	};
}

type HarperScript = (args: string[], options?: HarperOptions) => Partial<HarperResult>;

const APP: ZipFile[] = [
	{ name: '.next/' },
	{ name: '.next/BUILD_ID', contents: 'build-1' },
	{ name: 'package.json', contents: '{"name":"shop"}' },
	{ name: 'bin/start', contents: '#!/bin/sh\n', mode: 0o100755 },
	{ name: 'config/.env', contents: 'NESTED=1' },
	{ name: '.env', contents: 'SECRET=1' },
	{ name: '.env.local', contents: 'SECRET=2' },
	{ name: '.npmrc', contents: 'registry=https://registry.example.com/' },
	{ name: '.git/config', contents: '[core]' },
	{ name: '.ENV.production', contents: 'SECRET=3' },
	{ name: '.Env.local', contents: 'SECRET=4' },
	{ name: '.NPMRC', contents: 'registry=https://registry.example.com/' },
	{ name: '.GIT/config', contents: '[core]' },
];
const GIB = 1024 ** 3;

/** Every regular file under `directory`, with its contents. */
function snapshot(directory: string): Record<string, string> {
	const files: Record<string, string> = {};
	for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		files[relative(directory, path)] = readFileSync(path, 'utf8');
	}
	return files;
}

suite('runPreview', () => {
	const fake = new FakeGitHub();
	let calls: { args: string[]; options?: HarperOptions }[];
	let infos: string[];
	let notices: string[];
	let warnings: string[];
	let delays: number[];
	let events: string[];
	let clock: number;
	let onSleep: (() => void) | undefined;
	let scratch: string;

	before(() => fake.start());
	after(() => fake.stop());
	beforeEach(() => {
		calls = [];
		infos = [];
		notices = [];
		warnings = [];
		delays = [];
		events = [];
		clock = Date.parse(THIS_RUN_CREATED);
		onSleep = undefined;
		scratch = mkdtempSync(join(tmpdir(), 'preview-test-'));
		fake.comments.length = 0;
		fake.deployments.length = 0;
		fake.requests.length = 0;
		fake.setPullRequest(12, { state: 'open', sha: SHA });
	});
	afterEach(() => {
		fake.pageSize = 100;
	});

	function context(script: HarperScript = () => ({ stdout: DEPLOY_OUTPUT }), env = {}): PreviewContext {
		const sleep = async (milliseconds: number) => {
			delays.push(milliseconds);
			clock += milliseconds;
			onSleep?.();
		};
		return {
			inputs: readInputs({
				INPUT_TARGET: 'https://cluster.example.com:9925/',
				INPUT_APP: 'shop',
				INPUT_PREVIEW: 'true',
				INPUT_GITHUB_TOKEN: 'token',
				...env,
			}),
			harper: async (args, options) => {
				calls.push({ args, options });
				events.push(`harper ${args[1] ?? args[0]}`);
				return { exitCode: 0, stdout: '', ...script(args, options) };
			},
			prepareHarper: async () => {
				events.push('prepare');
			},
			github: new GitHubApi({ apiUrl: fake.url, token: 'token', repository: REPOSITORY, sleep }),
			log: {
				info: (message) => infos.push(message),
				notice: (message) => notices.push(message),
				warning: (message) => warnings.push(message),
			},
			repository: REPOSITORY,
			run: { id: String(THIS_RUN), attempt: 1 },
			runUrl: RUN_URL,
			sleep,
			now: () => clock,
			scratch,
		};
	}

	const statesOf = (index = 0) => fake.deployments[index].statuses.map((status) => status.state);
	const dropsIn = () => calls.filter(({ args }) => args[1] === 'drop').length;

	suite('deploying', () => {
		for (const action of ['opened', 'reopened', 'synchronize']) {
			test(`${action} deploys the head commit by reference`, async () => {
				const result = await runPreview(context(), 'pull_request_target', pullRequestEvent(action));
				deepStrictEqual(result, { outcome: 'deployed', url: URL });
				deepStrictEqual(calls[0].args, [
					'preview',
					'deploy',
					'app=shop',
					'pr=12',
					'branch=fix/cart',
					'by_ref=true',
					`ref=${SHA}`,
				]);
				strictEqual(calls[0].options?.cwd, undefined);
			});
		}

		test('posts one comment and one Deployment with the URL', async () => {
			await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(fake.comments.length, 1);
			ok(fake.comments[0].body.startsWith(MARKER));
			match(fake.comments[0].body, /fix-cart\.app\.cluster\.example\.com/);
			match(fake.comments[0].body, new RegExp(`\`${SHA.slice(0, 7)}\``));

			strictEqual(fake.deployments.length, 1);
			const [deployment] = fake.deployments;
			strictEqual(deployment.ref, SHA);
			strictEqual(deployment.environment, 'shop-preview');
			strictEqual(deployment.task, 'preview:shop:pr-12');
			strictEqual(deployment.auto_merge, false);
			deepStrictEqual(deployment.required_contexts, []);
			strictEqual(deployment.transient_environment, true);
			strictEqual(deployment.production_environment, false);
			deepStrictEqual(statesOf(), ['in_progress', 'success']);
			const success = deployment.statuses[1];
			strictEqual(success.environment_url, URL);
			strictEqual(success.log_url, RUN_URL);
			strictEqual(success.auto_inactive, false);
		});

		test('a new push updates the comment in place and retires the earlier Deployment', async () => {
			await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			fake.setPullRequest(12, { state: 'open', sha: NEWER_SHA });
			const synchronize = pullRequestEvent('synchronize', {
				head: { ref: 'fix/cart', sha: NEWER_SHA, repo: { full_name: REPOSITORY } },
			});
			await runPreview(context(), 'pull_request_target', synchronize);

			strictEqual(fake.comments.length, 1);
			match(fake.comments[0].body, new RegExp(`\`${NEWER_SHA.slice(0, 7)}\``));
			deepStrictEqual(statesOf(0), ['in_progress', 'success', 'inactive']);
			deepStrictEqual(statesOf(1), ['in_progress', 'success']);
		});

		test('a retirement that failed partway is finished by the next run', async () => {
			const push = async (sha: string) => {
				fake.setPullRequest(12, { state: 'open', sha });
				const event = pullRequestEvent('synchronize', {
					head: { ref: 'fix/cart', sha, repo: { full_name: REPOSITORY } },
				});
				await runPreview(context(), 'pull_request_target', event);
			};
			const latestStates = () => fake.deployments.map((deployment) => deployment.statuses.at(-1)?.state);
			for (const sha of [SHA, NEWER_SHA, 'c'.repeat(40)]) await push(sha);
			fake.deployments[0].statuses.push({ state: 'success' });
			fake.deployments[1].statuses.push({ state: 'success' });

			fake.failNext(new RegExp(`POST /deployments/${fake.deployments[0].id}/statuses`), 500);
			await push('d'.repeat(40));
			match(warnings.at(-1) ?? '', /Could not retire earlier GitHub Deployments/);
			deepStrictEqual(latestStates(), ['success', 'success', 'success', 'success']);

			await push('e'.repeat(40));
			deepStrictEqual(latestStates(), ['inactive', 'inactive', 'inactive', 'inactive', 'success']);
		});

		test("leaves another PR's Deployment alone", async () => {
			await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			fake.setPullRequest(13, { state: 'open', sha: NEWER_SHA });
			const other = pullRequestEvent('opened', {
				number: 13,
				head: { ref: 'other', sha: NEWER_SHA, repo: { full_name: REPOSITORY } },
			});
			await runPreview(context(), 'pull_request_target', other);
			deepStrictEqual(statesOf(0), ['in_progress', 'success']);
			strictEqual(fake.comments.length, 2);
		});

		test('finds its comment past the first page', async () => {
			fake.pageSize = 2;
			for (let index = 0; index < 5; index++) fake.addComment(12, `chatter ${index}`, 'someone', 'MEMBER');
			fake.addComment(12, `${MARKER}\nold`, 'github-actions[bot]');
			await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(fake.comments.length, 6);
			match(fake.comments[5].body, /fix-cart/);
		});

		test('adopts its comment when an App token wrote it', async () => {
			fake.addComment(12, `${MARKER}\nold`, 'acme-ci[bot]');
			await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(fake.comments.length, 1);
			match(fake.comments[0].body, /fix-cart/);
		});

		test("does not adopt a stranger's comment that carries the marker", async () => {
			const planted = fake.addComment(12, `${MARKER}\nplanted`, 'stranger');
			await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(planted.body, `${MARKER}\nplanted`);
			strictEqual(fake.comments.length, 2);
		});

		test('two applications in one repository keep apart', async () => {
			await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			await runPreview(context(undefined, { INPUT_APP: 'admin' }), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(fake.comments.length, 2);
			strictEqual(fake.deployments[1].environment, 'admin-preview');
			deepStrictEqual(statesOf(0), ['in_progress', 'success']);
		});

		test('passes every preview option', async () => {
			await runPreview(
				context(undefined, {
					INPUT_DOMAIN: 'preview.example.com',
					INPUT_LABEL: 'shop',
					INPUT_TTL: '3',
					INPUT_CREDENTIAL: 'true',
					INPUT_BRANCHED_DATABASES: 'false',
					INPUT_ARGS: 'package=npm:shop@1.2.3',
				}),
				'pull_request_target',
				pullRequestEvent('opened')
			);
			deepStrictEqual(calls[0].args.slice(5), [
				'by_ref=true',
				`ref=${SHA}`,
				'domain=preview.example.com',
				'label=shop',
				'ttl=3',
				'credential=true',
				'branchedDatabases=false',
				'package=npm:shop@1.2.3',
			]);
		});

		test('by_ref false deploys the path as a payload, still recording the commit', async () => {
			await runPreview(
				context(undefined, { INPUT_BY_REF: 'false', INPUT_PATH: 'dist' }),
				'pull_request_target',
				pullRequestEvent('opened')
			);
			deepStrictEqual(calls[0].args.slice(5), [`sha=${SHA}`]);
			strictEqual(calls[0].options?.cwd, resolve('dist'));
		});

		test('url_path points the comment, the Deployment and the url output at the application', async () => {
			const result = await runPreview(
				context(undefined, { INPUT_URL_PATH: '/shop/?from=preview' }),
				'pull_request_target',
				pullRequestEvent('opened')
			);
			const url = `${URL}shop/?from=preview`;
			deepStrictEqual(result, { outcome: 'deployed', url });
			ok(fake.comments[0].body.includes(`preview:** ${url}\n`));
			strictEqual(fake.deployments[0].statuses.at(-1)?.environment_url, url);
		});

		test('url_path leaves alone a URL it cannot resolve against, or would take to another host', async () => {
			const result = await runPreview(
				context(() => ({ stdout: 'Preview: fix-cart\n' }), { INPUT_URL_PATH: '/shop' }),
				'pull_request_target',
				pullRequestEvent('opened')
			);
			strictEqual(result.url, 'fix-cart');
			match(warnings[0], /printed fix-cart, which url_path cannot be added to/);
			const elsewhere = context(undefined, { INPUT_URL_PATH: '/shop' });
			elsewhere.inputs.urlPath = '/\\evil.example.com/';
			strictEqual((await runPreview(elsewhere, 'pull_request_target', pullRequestEvent('opened'))).url, URL);
		});

		test('comment and github_deployment turn those surfaces off', async () => {
			await runPreview(
				context(undefined, { INPUT_COMMENT: 'false', INPUT_GITHUB_DEPLOYMENT: 'false' }),
				'pull_request_target',
				pullRequestEvent('opened')
			);
			strictEqual(calls.length, 1);
			strictEqual(fake.comments.length, 0);
			strictEqual(fake.deployments.length, 0);
		});
	});

	suite('deploy guards', () => {
		test('skips a commit that is no longer the head of the PR', async () => {
			fake.setPullRequest(12, { state: 'open', sha: NEWER_SHA });
			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('synchronize'));
			strictEqual(result.outcome, 'skipped');
			strictEqual(calls.length, 0);
			strictEqual(fake.deployments.length, 0);
		});

		test('skips a PR that closed before the job started', async () => {
			fake.setPullRequest(12, { state: 'closed', sha: SHA });
			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(result.outcome, 'skipped');
			strictEqual(calls.length, 0);
		});

		test('does not deploy when the open check itself fails', async () => {
			for (let attempt = 0; attempt < 3; attempt++) fake.failNext(/GET \/pulls\/12/, 500);
			await rejects(runPreview(context(), 'pull_request_target', pullRequestEvent('opened')), /answered 500/);
			strictEqual(calls.length, 0);
		});

		test('drops what it deployed when the PR closed meanwhile', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA }, { state: 'closed', sha: SHA });
			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(result.outcome, 'dropped');
			deepStrictEqual(
				calls.map(({ args }) => args[1]),
				['deploy', 'drop']
			);
			deepStrictEqual(statesOf(), ['in_progress', 'inactive']);
			strictEqual(fake.comments.length, 0);
		});

		test('a failed deploy of a PR that closed meanwhile is still dropped, and still fails', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA }, { state: 'closed', sha: SHA });
			const script: HarperScript = (args) => ({ exitCode: args[1] === 'deploy' ? 1 : 0 });
			await rejects(
				runPreview(context(script), 'pull_request_target', pullRequestEvent('opened')),
				/harper preview deploy exited with 1/
			);
			strictEqual(dropsIn(), 1);
		});

		test('keeps what it deployed when the PR closed and reopened meanwhile', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA }, { state: 'closed', sha: SHA }, { state: 'open', sha: SHA });
			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(result.outcome, 'deployed');
			strictEqual(dropsIn(), 0);
		});

		test('a failed check after deploying leaves the preview and warns', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA });
			const harper = context();
			const original = harper.harper;
			harper.harper = async (args, options) => {
				for (let attempt = 0; attempt < 3; attempt++) fake.failNext(/GET \/pulls\/12/, 500);
				return original(args, options);
			};
			const result = await runPreview(harper, 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(result.outcome, 'deployed');
			match(warnings[0], /Could not check PR #12/);
		});

		test("a run that finishes after a newer commit's run leaves that run's report alone", async () => {
			const newer = pullRequestEvent('synchronize', {
				head: { ref: 'fix/cart', sha: NEWER_SHA, repo: { full_name: REPOSITORY } },
			});
			const older = context();
			const deploy = older.harper;
			older.harper = async (args, options) => {
				fake.setPullRequest(12, { state: 'open', sha: NEWER_SHA });
				await runPreview(context(), 'pull_request_target', newer);
				return deploy(args, options);
			};
			const result = await runPreview(older, 'pull_request_target', pullRequestEvent('synchronize'));
			strictEqual(result.outcome, 'skipped');
			match(fake.comments[0].body, new RegExp(`\`${NEWER_SHA.slice(0, 7)}\``));
			strictEqual(statesOf(0).at(-1), 'inactive');
			deepStrictEqual(statesOf(1), ['in_progress', 'success']);
			match(notices.at(-1) ?? '', /has moved on/);
		});

		test('a superseded run retires the Deployments before it, so none is stranded', async () => {
			const push = async (sha: string, ...afterwards: string[]) => {
				fake.setPullRequest(12, ...[sha, ...afterwards].map((head) => ({ state: 'open', sha: head })));
				const event = pullRequestEvent('synchronize', {
					head: { ref: 'fix/cart', sha, repo: { full_name: REPOSITORY } },
				});
				await runPreview(context(), 'pull_request_target', event);
			};
			await push(SHA);
			await push(NEWER_SHA, 'c'.repeat(40));
			await push('c'.repeat(40));
			deepStrictEqual(
				fake.deployments.map((deployment) => deployment.statuses.at(-1)?.state),
				['inactive', 'inactive', 'success']
			);
		});

		test('a superseded run that failed still fails, without touching the comment', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA }, { state: 'open', sha: NEWER_SHA });
			await rejects(
				runPreview(
					context(() => ({ exitCode: 1 })),
					'pull_request_target',
					pullRequestEvent('opened')
				),
				/harper preview deploy exited with 1/
			);
			deepStrictEqual(statesOf(), ['in_progress', 'failure']);
			strictEqual(fake.comments.length, 0);
		});

		test('a cleanup that finished while the success was being reported still has the last word', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA }, { state: 'open', sha: SHA }, { state: 'closed', sha: SHA });
			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(result.outcome, 'dropped');
			strictEqual(dropsIn(), 1);
			deepStrictEqual(statesOf(), ['in_progress', 'success', 'inactive']);
			match(fake.comments[0].body, /preview removed/);
		});

		test('a failed deploy reports on the Deployment and the comment, and fails the run', async () => {
			await rejects(
				runPreview(
					context(() => ({ exitCode: 1 })),
					'pull_request_target',
					pullRequestEvent('opened')
				),
				/harper preview deploy exited with 1/
			);
			deepStrictEqual(statesOf(), ['in_progress', 'failure']);
			match(fake.comments[0].body, /preview failed/);
			match(fake.comments[0].body, new RegExp(RUN_URL));
		});

		test('a CLI that cannot run at all still fails the Deployment and the run', async () => {
			const preview = context();
			preview.harper = async () => {
				throw new Error('npm could not install harper');
			};
			await rejects(
				runPreview(preview, 'pull_request_target', pullRequestEvent('opened')),
				/npm could not install harper/
			);
			deepStrictEqual(statesOf(), ['in_progress', 'failure']);
			match(fake.comments[0].body, /preview failed/);
		});

		test('a failed deploy whose cleanup also fails leaves no Deployment in progress', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA }, { state: 'closed', sha: SHA });
			await rejects(
				runPreview(
					context(() => ({ exitCode: 1 })),
					'pull_request_target',
					pullRequestEvent('opened')
				),
				/harper preview deploy exited with 1/
			);
			deepStrictEqual(statesOf(), ['in_progress', 'failure']);
			strictEqual(dropsIn(), 5);
			match(warnings.at(-1) ?? '', /not dropped after 5 attempts/);
		});

		test('a GitHub surface that fails does not fail the deploy', async () => {
			fake.failNext(/POST \/deployments$/, 403);
			fake.failNext(/GET \/issues\/12\/comments/, 403);
			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			deepStrictEqual(result, { outcome: 'deployed', url: URL });
			strictEqual(warnings.length, 2);
			match(warnings[0], /Could not create the GitHub Deployment/);
			match(warnings[1], /Could not update the PR comment/);
		});

		test('a Deployment whose first status failed is still the live one', async () => {
			fake.failNext(/POST \/deployments\/\d+\/statuses/, 500);
			await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			match(warnings[0], /Could not update the GitHub Deployment/);
			deepStrictEqual(statesOf(), ['success']);
		});

		test('warns when the CLI prints no URL', async () => {
			const result = await runPreview(
				context(() => ({ stdout: 'message: done\n' })),
				'pull_request_target',
				pullRequestEvent('opened')
			);
			strictEqual(result.url, undefined);
			match(warnings[0], /no preview URL/);
		});

		test('never deploys a fork', async () => {
			for (const action of ['opened', 'synchronize', 'closed']) {
				const fork = pullRequestEvent(action, {
					head: { ref: 'main', sha: SHA, repo: { full_name: 'stranger/shop' } },
				});
				const result = await runPreview(context(), 'pull_request_target', fork);
				strictEqual(result.outcome, 'skipped');
			}
			strictEqual(calls.length, 0);
			strictEqual(fake.requests.length, 0);
		});

		test('treats a deleted head repository as a fork', async () => {
			const deleted = pullRequestEvent('opened', { head: { ref: 'main', sha: SHA, repo: null } });
			strictEqual((await runPreview(context(), 'pull_request_target', deleted)).outcome, 'skipped');
			strictEqual(calls.length, 0);
		});

		test('ignores an action it has no part in', async () => {
			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('labeled'));
			strictEqual(result.outcome, 'skipped');
			strictEqual(calls.length, 0);
		});

		test('refuses pull_request, whose runs execute the PR’s own workflow', async () => {
			await rejects(
				runPreview(context(), 'pull_request', pullRequestEvent('opened')),
				/preview: true runs on pull_request_target/
			);
			strictEqual(calls.length, 0);
		});
	});

	suite('with build_workflow', () => {
		const BUILD = { INPUT_BUILD_WORKFLOW: 'preview-build.yaml' };
		const QUICK = { ...BUILD, INPUT_BUILD_TIMEOUT: '1' };
		let nextRun: number;

		beforeEach(() => {
			nextRun = 100;
			fake.workflowRuns = [
				{
					id: THIS_RUN,
					path: '.github/workflows/preview.yaml',
					head_sha: SHA,
					head_branch: 'fix/cart',
					event: 'pull_request_target',
					status: 'in_progress',
					conclusion: null,
					created_at: THIS_RUN_CREATED,
				},
			];
			fake.artifacts = [];
			fake.archiveAuthorizations = [];
		});

		/** A successful build of the PR's head commit on its branch here, unless `overrides` say otherwise. */
		function build(overrides: Partial<FakeWorkflowRun> = {}, files: ZipFile[] = APP): FakeWorkflowRun {
			const id = nextRun++;
			const run: FakeWorkflowRun = {
				id,
				path: '.github/workflows/preview-build.yaml',
				head_sha: SHA,
				head_branch: 'fix/cart',
				event: 'pull_request',
				status: 'completed',
				conclusion: 'success',
				run_number: id,
				created_at: THIS_RUN_CREATED,
				html_url: `https://github.com/acme/shop/actions/runs/${id}`,
				head_repository: { full_name: REPOSITORY },
				...overrides,
			};
			fake.workflowRuns.push(run);
			fake.artifacts.push({ id: id + 1000, run: id, name: 'preview-app', expired: false, archive: makeZip(files) });
			return run;
		}

		/** Records what the CLI found in its working directory, which the action removes afterwards. */
		function deployedFiles(): { script: HarperScript; files: () => Record<string, string> } {
			let files: Record<string, string> = {};
			return {
				script: (args, options) => {
					if (options?.cwd) files = snapshot(options.cwd);
					return { stdout: DEPLOY_OUTPUT };
				},
				files: () => files,
			};
		}

		async function failedPreview(env: Record<string, string>, error: RegExp): Promise<void> {
			await rejects(runPreview(context(undefined, env), 'pull_request_target', pullRequestEvent('opened')), error);
			strictEqual(calls.length, 0);
			deepStrictEqual(statesOf(), ['in_progress', 'failure']);
			match(fake.comments[0].body, /preview failed/);
			deepStrictEqual(readdirSync(scratch), []);
		}

		test('deploys the build as a payload, without what could steer the CLI, and removes it after', async () => {
			build();
			let files: Record<string, string> = {};
			let mode = 0;
			const script: HarperScript = (args, options) => {
				files = snapshot(options!.cwd!);
				mode = statSync(join(options!.cwd!, 'bin/start')).mode;
				return { stdout: DEPLOY_OUTPUT };
			};
			const result = await runPreview(context(script, BUILD), 'pull_request_target', pullRequestEvent('opened'));
			deepStrictEqual(result, { outcome: 'deployed', url: URL });
			deepStrictEqual(calls[0].args.slice(5), [`sha=${SHA}`]);
			const cwd = calls[0].options!.cwd!;
			deepStrictEqual(files, {
				'.next/BUILD_ID': 'build-1',
				'package.json': '{"name":"shop"}',
				'bin/start': '#!/bin/sh\n',
				'config/.env': 'NESTED=1',
			});
			strictEqual(mode & 0o100, 0o100);
			strictEqual(cwd.startsWith(join(scratch, 'harper-build-')), true);
			strictEqual(existsSync(cwd), false);
			deepStrictEqual(fake.archiveAuthorizations, [undefined]);
			ok(
				infos.includes(
					'Left out of the deploy: .ENV.production, .Env.local, .GIT, .NPMRC, .env, .env.local, .git, .npmrc'
				)
			);
			ok(infos.includes('Deploying the build from https://github.com/acme/shop/actions/runs/100'));
		});

		test("takes the newest run of this repository's own branch at the PR's head, never a fork's", async () => {
			const only = (contents: string): ZipFile[] => [{ name: 'built-by', contents }];
			build({ conclusion: 'failure' }, only('an older build'));
			build({}, only('the newest of this branch'));
			build({ head_repository: { full_name: 'mallory/shop' } }, only("a fork's branch"));
			build({ head_branch: 'other' }, only('another branch'));
			build({ head_sha: NEWER_SHA }, only('another commit'));
			build({ event: 'push' }, only('another event'));
			build({ created_at: '2026-12-01T09:50:00Z' }, only('an earlier event, such as before a reopen'));
			const recorded = deployedFiles();
			await runPreview(context(recorded.script, BUILD), 'pull_request_target', pullRequestEvent('opened'));
			deepStrictEqual(recorded.files(), { 'built-by': 'the newest of this branch' });
		});

		test("never deploys a fork's build of the same commit", async () => {
			build({ head_repository: { full_name: 'mallory/shop' } });
			await failedPreview(QUICK, /No preview-build\.yaml run for aaaaaaa after 1 minutes/);
		});

		test('a first attempt counts a build created just before it, and a rerun any build of the commit', async () => {
			build({ created_at: '2026-12-01T09:59:00Z' });
			strictEqual(
				(await runPreview(context(undefined, BUILD), 'pull_request_target', pullRequestEvent('opened'))).outcome,
				'deployed'
			);
			fake.workflowRuns[1].created_at = '2026-12-01T09:57:00Z';
			const rerun = { ...context(undefined, BUILD), run: { id: String(THIS_RUN), attempt: 2 } };
			strictEqual(
				(await runPreview(rerun, 'pull_request_target', pullRequestEvent('synchronize'))).outcome,
				'deployed'
			);
		});

		test('waits for a build that has not started, then while it is queued and in progress', async () => {
			let run: FakeWorkflowRun | undefined;
			onSleep = () => {
				if (!run) run = build({ status: 'queued', conclusion: null });
				else if (run.status === 'queued') run.status = 'in_progress';
				else Object.assign(run, { status: 'completed', conclusion: 'success' });
			};
			const result = await runPreview(context(undefined, BUILD), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(result.outcome, 'deployed');
			deepStrictEqual(delays, [15_000, 15_000, 15_000]);
			deepStrictEqual(infos.slice(0, 3), [
				'Waiting for a preview-build.yaml run for aaaaaaa',
				'The preview-build.yaml run for aaaaaaa is queued: https://github.com/acme/shop/actions/runs/100',
				'The preview-build.yaml run for aaaaaaa is in_progress: https://github.com/acme/shop/actions/runs/100',
			]);
		});

		test('gives up on a build that does not finish within build_timeout', async () => {
			build({ status: 'in_progress', conclusion: null });
			await failedPreview(
				QUICK,
				/preview-build\.yaml run for aaaaaaa is still in_progress after 1 minutes: https:\/\/github\.com\/acme\/shop\/actions\/runs\/100/
			);
			deepStrictEqual(delays, [15_000, 15_000, 15_000, 15_000]);
		});

		test('looks one last time at build_timeout, and not after it', async () => {
			build({ status: 'in_progress', conclusion: null });
			await failedPreview({ ...BUILD, INPUT_BUILD_TIMEOUT: '0.1' }, /still in_progress after 0\.1 minutes/);
			deepStrictEqual(delays, [6000]);
		});

		test('stops waiting when the PR moves on, leaving the newer commit to report', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA }, { state: 'open', sha: NEWER_SHA });
			const result = await runPreview(
				context(undefined, BUILD),
				'pull_request_target',
				pullRequestEvent('synchronize')
			);
			strictEqual(result.outcome, 'skipped');
			deepStrictEqual(delays, [15_000]);
			strictEqual(calls.length, 0);
			match(
				warnings[0],
				/Stopped before deploying the preview-build\.yaml build of aaaaaaa: PR #12 is open at bbbbbbb/
			);
			deepStrictEqual(statesOf(), ['in_progress', 'inactive']);
			strictEqual(fake.comments.length, 0);
		});

		test('does not deploy a build whose PR closed while it downloaded', async () => {
			build();
			fake.setPullRequest(12, { state: 'open', sha: SHA }, { state: 'closed', sha: SHA });
			const result = await runPreview(context(undefined, BUILD), 'pull_request_target', pullRequestEvent('opened'));
			strictEqual(result.outcome, 'dropped');
			deepStrictEqual(
				calls.map(({ args }) => args[1]),
				['drop']
			);
			match(warnings[0], /PR #12 is closed at aaaaaaa/);
			deepStrictEqual(readdirSync(scratch), []);
		});

		test('keeps waiting when the PR cannot be read meanwhile', async () => {
			let run: FakeWorkflowRun | undefined;
			onSleep = () => {
				fake.failNext(/GET \/pulls\/12$/, 404);
				run ??= build();
			};
			strictEqual(
				(await runPreview(context(undefined, BUILD), 'pull_request_target', pullRequestEvent('opened'))).outcome,
				'deployed'
			);
			match(warnings[0], /Could not check PR #12: GET .* answered 404/);
		});

		test('warns, and still reports, when it cannot remove the build', { skip: process.getuid?.() === 0 }, async () => {
			build();
			const script: HarperScript = () => {
				chmodSync(scratch, 0o500);
				return { stdout: DEPLOY_OUTPUT };
			};
			try {
				const result = await runPreview(context(script, BUILD), 'pull_request_target', pullRequestEvent('opened'));
				strictEqual(result.outcome, 'deployed');
				match(warnings[0], /Could not remove the downloaded build/);
			} finally {
				chmodSync(scratch, 0o700);
			}
		});

		test('refuses an artifact larger than it downloads', async () => {
			build();
			fake.artifacts[0].size = 2 * GIB + 1;
			await failedPreview(BUILD, /runs\/100 is larger than the 2 GiB this action downloads/);
			deepStrictEqual(fake.archiveAuthorizations, []);
		});

		for (const [what, files] of [
			['a file', [{ name: 'big', contents: 'x', declaredSize: GIB + 1 }]],
			['in all', [1, 2, 3, 4, 5].map((index) => ({ name: `part-${index}`, contents: 'x', declaredSize: GIB }))],
		] as [string, ZipFile[]][]) {
			test(`refuses a build larger than it deploys, ${what}`, async () => {
				build({}, files);
				await failedPreview(BUILD, /unpacks to more than this action deploys \(1 GiB a file, 4 GiB in all\)/);
			});
		}

		for (const conclusion of ['failure', 'cancelled', 'skipped']) {
			test(`a build that finished as ${conclusion} fails the preview, with a link to it`, async () => {
				build({ conclusion });
				await failedPreview(
					BUILD,
					new RegExp(
						`finished as ${conclusion}, so there is nothing to deploy: https://github.com/acme/shop/actions/runs/100`
					)
				);
			});
		}

		test("a superseded commit's cancelled build leaves the newer commit's run to report", async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA }, { state: 'open', sha: NEWER_SHA });
			build({ conclusion: 'cancelled' });
			const result = await runPreview(
				context(undefined, BUILD),
				'pull_request_target',
				pullRequestEvent('synchronize')
			);
			strictEqual(result.outcome, 'skipped');
			match(warnings[0], /finished as cancelled/);
			strictEqual(fake.comments.length, 0);
		});

		test('fails at once, naming the permission, when the token cannot read Actions', async () => {
			build();
			fake.failNext(/GET \/actions\/workflows\//, 403);
			await failedPreview(BUILD, /answered 403.*permissions: actions: read/s);
			deepStrictEqual(delays, []);
		});

		test('keeps waiting through a listing that fails', async () => {
			build();
			for (let attempt = 0; attempt < 3; attempt++) fake.failNext(/GET \/actions\/workflows\//, 502);
			strictEqual(
				(await runPreview(context(undefined, BUILD), 'pull_request_target', pullRequestEvent('opened'))).outcome,
				'deployed'
			);
			deepStrictEqual(delays, [1000, 2000, 15_000]);
			match(warnings[0], /Could not list the preview-build\.yaml runs for aaaaaaa, so retrying/);
		});

		test('build_artifact names the artifact to deploy', async () => {
			build();
			fake.artifacts[0].name = 'site';
			await failedPreview(BUILD, /runs\/100 has no artifact named preview-app: it uploaded none, or it expired/);
			const recorded = deployedFiles();
			await runPreview(
				context(recorded.script, { ...BUILD, INPUT_BUILD_ARTIFACT: 'site' }),
				'pull_request_target',
				pullRequestEvent('opened')
			);
			strictEqual(recorded.files()['package.json'], '{"name":"shop"}');
		});

		test('an expired artifact fails clearly', async () => {
			build();
			fake.artifacts[0].expired = true;
			await failedPreview(BUILD, /The preview-app artifact of .*runs\/100 has expired: rerun that build/);
		});

		for (const [what, files, error] of [
			[
				'a symbolic link',
				[{ name: 'environ', contents: '/proc/self/environ', mode: 0o120777 }],
				/symbolic link.*environ/,
			],
			[
				'a path out of the directory',
				[{ name: '../escape', contents: 'x' }],
				/path this action does not unpack: "\.\.\/escape"/,
			],
			['an absolute path', [{ name: '/etc/cron.d/x', contents: 'x' }], /path this action does not unpack/],
			['a backslash path', [{ name: '..\\escape', contents: 'x' }], /path this action does not unpack/],
			[
				'a control character in a name',
				[{ name: '.env\n::stop-commands::x', contents: 'x' }],
				/does not unpack: "\.env\\n::stop-commands::x"/,
			],
			[
				'a legacy workflow command in a name',
				[{ name: '.env##[warning]spoofed', contents: 'x' }],
				/does not unpack: "\.env##\[warning\]spoofed"/,
			],
			[
				'one file twice',
				[
					{ name: 'a', contents: '1' },
					{ name: 'a', contents: '2' },
				],
				/EEXIST/,
			],
		] as [string, ZipFile[], RegExp][]) {
			test(`refuses an artifact with ${what}, and leaves nothing behind`, async () => {
				build({}, [{ name: 'package.json', contents: '{}' }, ...files]);
				await failedPreview(BUILD, error);
			});
		}

		test('a closed PR is dropped without looking for a build', async () => {
			fake.setPullRequest(12, { state: 'closed', sha: SHA });
			const result = await runPreview(context(undefined, BUILD), 'pull_request_target', pullRequestEvent('closed'));
			strictEqual(result.outcome, 'dropped');
			ok(!fake.requests.some((request) => request.includes('/actions/')));
		});
	});

	suite('closing', () => {
		beforeEach(() => fake.setPullRequest(12, { state: 'closed', sha: SHA }));

		test('drops the preview, retires its Deployment and says so in the comment', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA });
			await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			fake.setPullRequest(12, { state: 'closed', sha: SHA });
			calls.length = 0;

			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('closed'));
			strictEqual(result.outcome, 'dropped');
			deepStrictEqual(calls[0].args, ['preview', 'drop', 'app=shop', 'pr=12']);
			deepStrictEqual(statesOf(), ['in_progress', 'success', 'inactive']);
			strictEqual(fake.comments.length, 1);
			match(fake.comments[0].body, /preview removed/);
		});

		test('adds no comment to a PR that never had one', async () => {
			await runPreview(context(), 'pull_request_target', pullRequestEvent('closed'));
			strictEqual(fake.comments.length, 0);
		});

		test('installs the CLI before reading the PR, so the drop follows the read at once', async () => {
			await runPreview(context(), 'pull_request_target', pullRequestEvent('closed'));
			deepStrictEqual(events, ['prepare', 'harper drop']);
		});

		test("leaves a reopened PR's report alone when it reopened during the drop", async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA });
			await runPreview(context(), 'pull_request_target', pullRequestEvent('reopened'));
			const report = fake.comments[0].body;
			fake.setPullRequest(12, { state: 'closed', sha: SHA }, { state: 'open', sha: SHA });
			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('closed'));
			strictEqual(result.outcome, 'dropped');
			match(warnings[0], /reopened while its preview was dropped/);
			strictEqual(fake.comments[0].body, report);
			deepStrictEqual(statesOf(), ['in_progress', 'success']);
		});

		test('a reopened PR keeps its preview', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA });
			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('closed'));
			strictEqual(result.outcome, 'kept');
			strictEqual(calls.length, 0);
		});

		test('retries while a deploy still holds the preview', async () => {
			let attempts = 0;
			const script: HarperScript = () => ({ exitCode: ++attempts < 3 ? 1 : 0 });
			const result = await runPreview(context(script), 'pull_request_target', pullRequestEvent('closed'));
			strictEqual(result.outcome, 'dropped');
			strictEqual(attempts, 3);
			deepStrictEqual(delays, [30_000, 30_000]);
		});

		test('stops retrying if the PR reopens', async () => {
			fake.setPullRequest(12, { state: 'closed', sha: SHA }, { state: 'open', sha: SHA });
			const result = await runPreview(
				context(() => ({ exitCode: 1 })),
				'pull_request_target',
				pullRequestEvent('closed')
			);
			strictEqual(result.outcome, 'kept');
			strictEqual(calls.length, 1);
		});

		test('fails after five attempts', async () => {
			await rejects(
				runPreview(
					context(() => ({ exitCode: 1 })),
					'pull_request_target',
					pullRequestEvent('closed')
				),
				/not dropped after 5 attempts; last, harper preview drop exited with 1/
			);
			strictEqual(calls.length, 5);
			strictEqual(delays.length, 4);
		});

		test('never drops blind when GitHub cannot say, and says why it gave up', async () => {
			for (let attempt = 0; attempt < 15; attempt++) fake.failNext(/GET \/pulls\/12/, 500);
			await rejects(
				runPreview(context(), 'pull_request_target', pullRequestEvent('closed')),
				/not dropped after 5 attempts; last, the PR could not be read: GET .* answered 500/
			);
			strictEqual(calls.length, 0);
		});

		test('retries through a GitHub failure rather than dropping blind', async () => {
			for (let attempt = 0; attempt < 3; attempt++) fake.failNext(/GET \/pulls\/12/, 500);
			const result = await runPreview(context(), 'pull_request_target', pullRequestEvent('closed'));
			strictEqual(result.outcome, 'dropped');
			strictEqual(calls.length, 1);
			match(warnings[0], /Could not read PR #12/);
		});
	});

	suite('sweeping', () => {
		function entry(pr: number, overrides: Record<string, unknown> = {}) {
			return {
				name: `shop-pr-${pr}`,
				preview: { app: 'shop', pr, repository: REPOSITORY },
				...overrides,
			};
		}

		function listing(...entries: unknown[]): HarperScript {
			return (args) => (args[0] === 'get_components' ? { stdout: JSON.stringify({ entries }) } : {});
		}

		for (const eventName of ['schedule', 'workflow_dispatch']) {
			test(`${eventName} drops the previews of closed PRs and keeps the open ones`, async () => {
				fake.setPullRequest(21, { state: 'closed', sha: SHA });
				fake.setPullRequest(22, { state: 'open', sha: SHA });
				const result = await runPreview(context(listing(entry(21), entry(22))), eventName, {});
				strictEqual(result.outcome, 'swept');
				deepStrictEqual(calls[0], { args: ['get_components', 'json=true'], options: { quiet: true } });
				deepStrictEqual(
					calls.slice(1).map(({ args }) => args),
					[['preview', 'drop', 'app=shop', 'pr=21']]
				);
				match(notices[0], /Dropped 1 preview of closed PRs/);
			});
		}

		test('retires the Deployment and updates the comment of a swept preview', async () => {
			fake.setPullRequest(12, { state: 'open', sha: SHA });
			await runPreview(context(), 'pull_request_target', pullRequestEvent('opened'));
			fake.setPullRequest(12, { state: 'closed', sha: SHA });
			await runPreview(context(listing(entry(12))), 'schedule', {});
			deepStrictEqual(statesOf(), ['in_progress', 'success', 'inactive']);
			match(fake.comments[0].body, /preview removed/);
		});

		test("leaves other applications', other or unrecorded repositories' and misnamed components alone", async () => {
			fake.setPullRequest(31, { state: 'closed', sha: SHA });
			const script = listing(
				{ name: 'shop' },
				entry(31, { preview: { app: 'docs', pr: 31, repository: REPOSITORY } }),
				entry(31, { preview: { app: 'shop', pr: 31, repository: 'acme/other' } }),
				entry(31, { preview: { app: 'shop', pr: 31 } }),
				entry(31, { name: 'shop-pr-32' })
			);
			await runPreview(context(script), 'schedule', {});
			strictEqual(dropsIn(), 0);
		});

		test('leaves a preview to expire when its PR cannot be found', async () => {
			const result = await runPreview(context(listing(entry(404))), 'schedule', {});
			strictEqual(result.outcome, 'swept');
			strictEqual(dropsIn(), 0);
			match(warnings[0], /left to expire/);
		});

		test('stops rather than guessing when GitHub cannot say', async () => {
			fake.setPullRequest(41, { state: 'closed', sha: SHA });
			fake.failNext(/GET \/pulls\/41/, 403);
			await rejects(runPreview(context(listing(entry(41))), 'schedule', {}), /answered 403/);
			strictEqual(dropsIn(), 0);
		});

		test('a drop that fails does not stop the others, and fails the run', async () => {
			fake.setPullRequest(51, { state: 'closed', sha: SHA });
			fake.setPullRequest(52, { state: 'closed', sha: SHA });
			const listed = listing(entry(51), entry(52));
			const script: HarperScript = (args) => ({
				...listed(args),
				...(args.at(-1) === 'pr=51' && { exitCode: 1 }),
			});
			await rejects(runPreview(context(script), 'schedule', {}), /Could not drop shop-pr-51/);
			strictEqual(dropsIn(), 2);
		});

		test('fails clearly when the listing is not JSON', async () => {
			await rejects(
				runPreview(
					context(() => ({ stdout: 'name: components' })),
					'schedule',
					{}
				),
				/printed no JSON/
			);
		});

		test('fails when the cluster cannot list', async () => {
			await rejects(
				runPreview(
					context(() => ({ exitCode: 1 })),
					'schedule',
					{}
				),
				/harper get_components exited with 1/
			);
		});
	});
});
