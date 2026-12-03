import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { suite, test } from 'node:test';
import { DEFAULT_HARPER_VERSION, readInputs } from '../src/inputs.ts';

const required = { INPUT_TARGET: 'https://cluster.example.com:9925/', INPUT_APP: 'shop' };

suite('readInputs', () => {
	test('a normal deploy defaults to a payload of the workspace, restarted rolling', () => {
		const inputs = readInputs(required);
		strictEqual(inputs.preview, false);
		strictEqual(inputs.byRef, false);
		strictEqual(inputs.path, '.');
		strictEqual(inputs.restart, 'rolling');
		strictEqual(inputs.harperVersion, DEFAULT_HARPER_VERSION);
	});

	test('a preview defaults to by_ref, branched data, a comment and a Deployment', () => {
		const inputs = readInputs({ ...required, INPUT_PREVIEW: 'true' });
		strictEqual(inputs.byRef, true);
		strictEqual(inputs.branchedDatabases, true);
		strictEqual(inputs.comment, true);
		strictEqual(inputs.githubDeployment, true);
		strictEqual(inputs.deploymentEnvironment, 'shop-preview');
	});

	test('a ref implies by_ref, and an explicit by_ref wins', () => {
		strictEqual(readInputs({ ...required, INPUT_REF: 'abc' }).byRef, true);
		strictEqual(readInputs({ ...required, INPUT_REF: 'abc', INPUT_BY_REF: 'false' }).byRef, false);
		strictEqual(readInputs({ ...required, INPUT_PREVIEW: 'true', INPUT_BY_REF: 'false' }).byRef, false);
	});

	test('blank optional inputs read as unset', () => {
		const inputs = readInputs({ ...required, INPUT_DOMAIN: ' ', INPUT_PATH: '', INPUT_DEPLOYMENT_ENVIRONMENT: '' });
		strictEqual(inputs.domain, undefined);
		strictEqual(inputs.path, '.');
		strictEqual(inputs.deploymentEnvironment, 'shop-preview');
	});

	test('names the missing target, which is usually an unset repository variable', () => {
		throws(() => readInputs({ INPUT_APP: 'shop' }), /target is empty.*HARPER_PREVIEW_TARGET/);
	});

	test('refuses a target that is not a URL, or carries credentials', () => {
		throws(() => readInputs({ ...required, INPUT_TARGET: 'cluster.example.com' }), /must be a URL/);
		throws(() => readInputs({ ...required, INPUT_TARGET: 'ftp://cluster.example.com/' }), /http or https/);
		throws(() => readInputs({ ...required, INPUT_TARGET: 'https://me:pw@cluster.example.com/' }), /OIDC only/);
	});

	test('refuses plaintext http to anything but a loopback address', () => {
		throws(() => readInputs({ ...required, INPUT_TARGET: 'http://cluster.example.com:9925/' }), /must use https/);
		throws(() => readInputs({ ...required, INPUT_TARGET: 'http://10.0.0.5:9925/' }), /must use https/);
		for (const target of ['http://127.0.0.1:9925', 'http://localhost:9925/', 'http://[::1]:9925/']) {
			strictEqual(readInputs({ ...required, INPUT_TARGET: target }).target, target);
		}
	});

	test('timeout_minutes defaults to 30 and must be positive', () => {
		strictEqual(readInputs(required).timeoutMinutes, 30);
		strictEqual(readInputs({ ...required, INPUT_TIMEOUT_MINUTES: '2.5' }).timeoutMinutes, 2.5);
		for (const value of ['0', '-1', 'soon']) {
			throws(
				() => readInputs({ ...required, INPUT_TIMEOUT_MINUTES: value }),
				/timeout_minutes must be a positive number/
			);
		}
	});

	test('refuses an app name the cluster would', () => {
		throws(() => readInputs({ ...required, INPUT_APP: 'shop/one' }), /component name/);
		throws(() => readInputs({ ...required, INPUT_APP: '' }), /component name/);
	});

	test('refuses a boolean it cannot read', () => {
		throws(() => readInputs({ ...required, INPUT_PREVIEW: 'yes' }), /preview must be true or false/);
	});

	test('args are one key=value per line, kept verbatim', () => {
		const inputs = readInputs({ ...required, INPUT_ARGS: 'package=npm:shop@1.2.3\n\n  keepBranches=true \n' });
		deepStrictEqual(inputs.args, ['package=npm:shop@1.2.3', 'keepBranches=true']);
	});

	test('args cannot bring in a credential or another target', () => {
		for (const argument of [
			'auth_password=x',
			'auth_username=x',
			'username=x',
			'password=x',
			'operation_token=x',
			'refresh_token=x',
			'target=https://x/',
		]) {
			throws(() => readInputs({ ...required, INPUT_ARGS: argument }), /OIDC only/);
		}
		for (const argument of ['deploy', '--ref=main', 'ref =main', '=x']) {
			throws(() => readInputs({ ...required, INPUT_ARGS: argument }), /one key=value per line/);
		}
	});

	test('args cannot override what the action sets, such as the commit or the preview', () => {
		for (const key of [
			'project',
			'app',
			'pr',
			'branch',
			'by_ref',
			'ref',
			'sha',
			'restart',
			'domain',
			'ttl',
			'repository',
		]) {
			throws(
				() => readInputs({ ...required, INPUT_ARGS: `${key}=x` }),
				new RegExp(`cannot set ${key}: the action sets it`)
			);
		}
	});
	suite('build_workflow', () => {
		const preview = { ...required, INPUT_PREVIEW: 'true', INPUT_BUILD_WORKFLOW: 'preview-build.yaml' };

		test('deploys a payload, from preview-app, waiting up to 20 minutes', () => {
			const inputs = readInputs(preview);
			strictEqual(inputs.buildWorkflow, 'preview-build.yaml');
			strictEqual(inputs.byRef, false);
			strictEqual(inputs.buildArtifact, 'preview-app');
			strictEqual(inputs.buildTimeoutMinutes, 20);
			strictEqual(readInputs({ ...preview, INPUT_BY_REF: 'false', INPUT_REF: 'abc' }).byRef, false);
			strictEqual(
				readInputs({ ...preview, INPUT_BUILD_ARTIFACT: 'site', INPUT_BUILD_TIMEOUT: '5' }).buildArtifact,
				'site'
			);
			strictEqual(readInputs({ ...preview, INPUT_BUILD_TIMEOUT: '5' }).buildTimeoutMinutes, 5);
		});

		test('is for previews only', () => {
			throws(
				() => readInputs({ ...required, INPUT_BUILD_WORKFLOW: 'preview-build.yaml' }),
				/build_workflow is for previews/
			);
		});

		test('refuses an explicit path, by_ref: true, or args that would deploy something else', () => {
			throws(() => readInputs({ ...preview, INPUT_PATH: '.' }), /leave path unset/);
			throws(() => readInputs({ ...preview, INPUT_BY_REF: 'true' }), /by_ref cannot be true/);
			for (const key of ['package', 'deployment_id']) {
				throws(
					() => readInputs({ ...preview, INPUT_ARGS: `install_command=npm ci\n${key}=x` }),
					new RegExp(`args cannot set ${key} with build_workflow`)
				);
				strictEqual(readInputs({ ...required, INPUT_ARGS: `${key}=x` }).args[0], `${key}=x`);
			}
		});

		test('takes only a workflow file name', () => {
			for (const workflow of ['../preview-build.yaml', '.github/workflows/build.yaml', 'build', '123', 'a b.yml']) {
				throws(() => readInputs({ ...preview, INPUT_BUILD_WORKFLOW: workflow }), /workflow file name/, workflow);
			}
			strictEqual(
				readInputs({ ...preview, INPUT_BUILD_WORKFLOW: 'build_app.v2.yml' }).buildWorkflow,
				'build_app.v2.yml'
			);
		});

		test('refuses an artifact name GitHub would refuse, and a timeout that is not positive', () => {
			for (const name of ['a/b', 'a:b', 'a\\b']) {
				throws(() => readInputs({ ...preview, INPUT_BUILD_ARTIFACT: name }), /not an artifact name/, name);
			}
			throws(() => readInputs({ ...preview, INPUT_BUILD_TIMEOUT: '0' }), /build_timeout must be a positive number/);
		});
	});

	suite('url_path', () => {
		const preview = { ...required, INPUT_PREVIEW: 'true' };

		test('takes a path on the preview host', () => {
			for (const path of ['/shop', '/shop/', '/docs/en?tab=1#top', '/']) {
				strictEqual(readInputs({ ...preview, INPUT_URL_PATH: path }).urlPath, path);
			}
			strictEqual(readInputs(preview).urlPath, undefined);
		});

		test('refuses anything that could leave the host', () => {
			for (const path of [
				'shop',
				'//evil.example.com/',
				'/\\evil.example.com',
				'/\\preview.invalid/x',
				'/\t/evil.example.com',
				'/x\n/y',
				'https://evil.example.com/',
				'javascript:alert(1)',
			]) {
				throws(() => readInputs({ ...preview, INPUT_URL_PATH: path }), /path on the preview's host/, path);
			}
		});

		test('is for previews only', () => {
			throws(() => readInputs({ ...required, INPUT_URL_PATH: '/shop' }), /url_path applies to the preview URL/);
		});
	});
});
