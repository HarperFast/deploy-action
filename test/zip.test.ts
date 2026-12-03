import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { suite, test } from 'node:test';
import { zipEntries } from '../src/zip.ts';
import { makeZip, type ZipFile } from './support/zip.ts';

const FILES: ZipFile[] = [
	{ name: 'app/' },
	{ name: 'app/index.js', contents: 'export default 1;\n'.repeat(50) },
	{ name: 'app/data.bin', contents: Buffer.from([0, 1, 2, 255]), stored: true },
	{ name: 'bin/run', contents: '#!/bin/sh\n', mode: 0o100755 },
	{ name: 'link', contents: '/etc/passwd', mode: 0o120777 },
];

function read(archive: Buffer) {
	return [...zipEntries(archive)].map(({ name, directory, symbolicLink, executable, read }) => ({
		name,
		directory,
		symbolicLink,
		executable,
		contents: directory ? '' : read().toString('latin1'),
	}));
}

const EXPECTED = [
	{ name: 'app/', directory: true, symbolicLink: false, executable: true, contents: '' },
	{
		name: 'app/index.js',
		directory: false,
		symbolicLink: false,
		executable: false,
		contents: 'export default 1;\n'.repeat(50),
	},
	{
		name: 'app/data.bin',
		directory: false,
		symbolicLink: false,
		executable: false,
		contents: '\x00\x01\x02\xff',
	},
	{ name: 'bin/run', directory: false, symbolicLink: false, executable: true, contents: '#!/bin/sh\n' },
	{ name: 'link', directory: false, symbolicLink: true, executable: true, contents: '/etc/passwd' },
];

suite('zipEntries', () => {
	test('reads stored and deflated entries, with their Unix file types', () => {
		deepStrictEqual(read(makeZip(FILES)), EXPECTED);
	});

	test('reads a ZIP64 archive', () => {
		deepStrictEqual(read(makeZip(FILES, { zip64: true })), EXPECTED);
	});

	test('finds the end record past a comment that holds its signature', () => {
		const comment = Buffer.from([0x50, 0x4b, 0x05, 0x06]).toString('latin1') + 'x'.repeat(30);
		deepStrictEqual(read(makeZip(FILES, { comment })), EXPECTED);
	});

	test('refuses what is not a zip archive', () => {
		throws(() => [...zipEntries(Buffer.from('<html>not found</html>'))], /no end of central directory record/);
		const archive = makeZip(FILES);
		throws(() => [...zipEntries(archive.subarray(0, archive.length - 40))], /not a zip archive this action can read/);
	});

	test('refuses an entry that inflates past its declared size', () => {
		const [entry] = zipEntries(makeZip([{ name: 'bomb', contents: '0'.repeat(100_000), declaredSize: 10 }]));
		throws(() => entry.read(), /bomb does not inflate/);
	});

	test('refuses an entry whose contents fail the CRC-32 check', () => {
		const [entry] = zipEntries(makeZip([{ name: 'a.js', contents: 'one', declaredCrc: 1 }]));
		throws(() => entry.read(), /a\.js fails its size or CRC-32 check/);
	});

	test('refuses an encrypted entry', () => {
		throws(() => [...zipEntries(makeZip([{ name: 'secret', contents: 'x', flags: 1 }]))], /secret is encrypted/);
	});

	test('refuses a ZIP64 field too short for the sizes its header marks', () => {
		const archive = makeZip([{ name: 'a.js', contents: 'one' }], { zip64: true });
		const central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
		archive.writeUInt16LE(8, central + 46 + 'a.js'.length + 2);
		throws(() => [...zipEntries(archive)], /a\.js has a short ZIP64 field/);
	});

	test('refuses an entry that runs past its central directory', () => {
		const archive = makeZip(FILES);
		archive.writeUInt32LE(50, archive.length - 22 + 12);
		throws(() => [...zipEntries(archive)], /central directory is damaged/);
	});

	test('reads no Unix mode from an archive made elsewhere', () => {
		const archive = makeZip([{ name: 'link', contents: 'x', mode: 0o120777 }]);
		archive.writeUInt8(0, archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 5);
		strictEqual([...zipEntries(archive)][0].symbolicLink, false);
	});
});
