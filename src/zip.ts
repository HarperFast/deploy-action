import { crc32, inflateRawSync } from 'node:zlib';

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP64_END_LOCATOR = 0x07064b50;
const ZIP64_END = 0x06064b50;
const CENTRAL_HEADER = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const ZIP64_EXTRA = 0x0001;
const ZIP64_MARKER = 0xffffffff;
const END_RECORD_SIZE = 22;
const MADE_ON_UNIX = 3;
const FILE_TYPE = 0o170000;
const SYMBOLIC_LINK = 0o120000;
const STORED = 0;
const DEFLATED = 8;

export interface ZipEntry {
	name: string;
	directory: boolean;
	symbolicLink: boolean;
	executable: boolean;
	/** As the archive declares it, which `read` holds the contents to. */
	size: number;
	/** The contents, checked against the archive's size and CRC-32. */
	read(): Buffer;
}

interface EntryLocation {
	name: string;
	method: number;
	crc: number;
	compressedSize: number;
	size: number;
	localOffset: number;
}

function invalid(reason: string): Error {
	return new Error(`The artifact is not a zip archive this action can read: ${reason}`);
}

function u16(archive: Buffer, offset: number): number {
	if (offset < 0 || offset + 2 > archive.length) throw invalid('it ends early');
	return archive.readUInt16LE(offset);
}

function u32(archive: Buffer, offset: number): number {
	if (offset < 0 || offset + 4 > archive.length) throw invalid('it ends early');
	return archive.readUInt32LE(offset);
}

function u64(archive: Buffer, offset: number): number {
	if (offset < 0 || offset + 8 > archive.length) throw invalid('it ends early');
	const value = archive.readBigUInt64LE(offset);
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid('a size or offset is out of range');
	return Number(value);
}

/** The record ends the archive, after a comment of the length it states; a comment can hold its signature too. */
function findEndRecord(archive: Buffer): number {
	const earliest = Math.max(0, archive.length - END_RECORD_SIZE - 0xffff);
	for (let offset = archive.length - END_RECORD_SIZE; offset >= earliest; offset--) {
		if (archive.readUInt32LE(offset) !== END_OF_CENTRAL_DIRECTORY) continue;
		if (offset + END_RECORD_SIZE + archive.readUInt16LE(offset + 20) === archive.length) return offset;
	}
	throw invalid('it has no end of central directory record');
}

function centralDirectory(archive: Buffer): { entries: number; start: number; end: number } {
	const end = findEndRecord(archive);
	if (u16(archive, end + 4) !== 0 || u16(archive, end + 6) !== 0) throw invalid('it spans several disks');
	const locator = end - 20;
	let directory: { entries: number; size: number; start: number };
	if (locator >= 0 && archive.readUInt32LE(locator) === ZIP64_END_LOCATOR) {
		const record = u64(archive, locator + 8);
		if (u32(archive, record) !== ZIP64_END) throw invalid('its ZIP64 end record is missing');
		directory = {
			entries: u64(archive, record + 32),
			size: u64(archive, record + 40),
			start: u64(archive, record + 48),
		};
	} else {
		directory = { entries: u16(archive, end + 10), size: u32(archive, end + 12), start: u32(archive, end + 16) };
	}
	const directoryEnd = directory.start + directory.size;
	if (directoryEnd > archive.length) throw invalid('its central directory ends past the archive');
	return { entries: directory.entries, start: directory.start, end: directoryEnd };
}

/** A ZIP64 extra field holds, in this order, only the values its header marks as too large. */
function readZip64Extra(archive: Buffer, start: number, length: number, entry: EntryLocation): void {
	const extraEnd = start + length;
	for (let offset = start; offset + 4 <= extraEnd;) {
		const id = u16(archive, offset);
		let field = offset + 4;
		offset = field + u16(archive, offset + 2);
		if (offset > extraEnd) break;
		if (id !== ZIP64_EXTRA) continue;
		const fieldEnd = offset;
		const next = () => {
			if (field + 8 > fieldEnd) throw invalid(`${entry.name} has a short ZIP64 field`);
			const value = u64(archive, field);
			field += 8;
			return value;
		};
		if (entry.size === ZIP64_MARKER) entry.size = next();
		if (entry.compressedSize === ZIP64_MARKER) entry.compressedSize = next();
		if (entry.localOffset === ZIP64_MARKER) entry.localOffset = next();
		return;
	}
	throw invalid(`${entry.name} has no ZIP64 sizes`);
}

function readEntry(archive: Buffer, { name, method, crc, compressedSize, size, localOffset }: EntryLocation): Buffer {
	if (u32(archive, localOffset) !== LOCAL_HEADER) throw invalid(`${name} has no local header`);
	const start = localOffset + 30 + u16(archive, localOffset + 26) + u16(archive, localOffset + 28);
	if (start + compressedSize > archive.length) throw invalid(`${name} ends past the archive`);
	const compressed = archive.subarray(start, start + compressedSize);
	let contents: Buffer;
	if (method === STORED) {
		contents = compressed;
	} else if (method === DEFLATED) {
		try {
			contents = inflateRawSync(compressed, { maxOutputLength: Math.max(size, 1) });
		} catch (cause) {
			throw new Error(`The artifact's ${name} does not inflate`, { cause });
		}
	} else {
		throw invalid(`${name} uses compression method ${method}`);
	}
	if (contents.length !== size || crc32(contents) !== crc) throw invalid(`${name} fails its size or CRC-32 check`);
	return contents;
}

/** Reads the central directory, which is where an archive streamed with data descriptors keeps its sizes. */
export function* zipEntries(archive: Buffer): Generator<ZipEntry> {
	const directory = centralDirectory(archive);
	let offset = directory.start;
	for (let index = 0; index < directory.entries; index++) {
		if (offset + 46 > directory.end || u32(archive, offset) !== CENTRAL_HEADER) {
			throw invalid('its central directory is damaged');
		}
		const madeOn = u16(archive, offset + 4) >> 8;
		const flags = u16(archive, offset + 8);
		const nameLength = u16(archive, offset + 28);
		const extraLength = u16(archive, offset + 30);
		const commentLength = u16(archive, offset + 32);
		const external = u32(archive, offset + 38);
		const nameStart = offset + 46;
		const extraStart = nameStart + nameLength;
		if (extraStart + extraLength + commentLength > directory.end) throw invalid('its central directory is damaged');
		const entry: EntryLocation = {
			name: archive.toString('utf8', nameStart, extraStart),
			method: u16(archive, offset + 10),
			crc: u32(archive, offset + 16),
			compressedSize: u32(archive, offset + 20),
			size: u32(archive, offset + 24),
			localOffset: u32(archive, offset + 42),
		};
		if ([entry.size, entry.compressedSize, entry.localOffset].includes(ZIP64_MARKER)) {
			readZip64Extra(archive, extraStart, extraLength, entry);
		}
		offset = extraStart + extraLength + commentLength;
		if (flags & 1) throw invalid(`${entry.name} is encrypted`);
		const mode = madeOn === MADE_ON_UNIX ? external >>> 16 : 0;
		yield {
			name: entry.name,
			directory: entry.name.endsWith('/'),
			symbolicLink: (mode & FILE_TYPE) === SYMBOLIC_LINK,
			executable: (mode & 0o111) !== 0,
			size: entry.size,
			read: () => readEntry(archive, entry),
		};
	}
}
