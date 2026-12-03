import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipFile {
	name: string;
	contents?: string | Buffer;
	/** The Unix mode, file type included; 0o100644 by default. */
	mode?: number;
	stored?: boolean;
	/** Overrides what the central directory declares, to describe an entry falsely. */
	declaredSize?: number;
	declaredCrc?: number;
	flags?: number;
}

const MARKER = 0xffffffff;

function header(size: number, write: (buffer: Buffer) => void): Buffer {
	const buffer = Buffer.alloc(size);
	write(buffer);
	return buffer;
}

function zip64Extra(values: number[]): Buffer {
	return header(4 + values.length * 8, (buffer) => {
		buffer.writeUInt16LE(0x0001, 0);
		buffer.writeUInt16LE(values.length * 8, 2);
		values.forEach((value, index) => buffer.writeBigUInt64LE(BigInt(value), 4 + index * 8));
	});
}

/** Writes an archive as upload-artifact does, with Unix modes; `zip64` writes every size and offset in ZIP64 form. */
export function makeZip(files: ZipFile[], { zip64 = false, comment = '' } = {}): Buffer {
	const parts: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const file of files) {
		const name = Buffer.from(file.name);
		const contents = Buffer.from(file.contents ?? '');
		const method = file.stored || file.name.endsWith('/') ? 0 : 8;
		const compressed = method === 0 ? contents : deflateRawSync(contents);
		const crc = file.declaredCrc ?? crc32(contents);
		const size = file.declaredSize ?? contents.length;
		const localExtra = zip64 ? zip64Extra([size, compressed.length]) : Buffer.alloc(0);
		const local = header(30, (buffer) => {
			buffer.writeUInt32LE(0x04034b50, 0);
			buffer.writeUInt16LE(zip64 ? 45 : 20, 4);
			buffer.writeUInt16LE(file.flags ?? 0, 6);
			buffer.writeUInt16LE(method, 8);
			buffer.writeUInt32LE(crc, 14);
			buffer.writeUInt32LE(zip64 ? MARKER : compressed.length, 18);
			buffer.writeUInt32LE(zip64 ? MARKER : size, 22);
			buffer.writeUInt16LE(name.length, 26);
			buffer.writeUInt16LE(localExtra.length, 28);
		});
		const centralExtra = zip64 ? zip64Extra([size, compressed.length, offset]) : Buffer.alloc(0);
		central.push(
			header(46, (buffer) => {
				buffer.writeUInt32LE(0x02014b50, 0);
				buffer.writeUInt16LE((3 << 8) | 45, 4);
				buffer.writeUInt16LE(zip64 ? 45 : 20, 6);
				buffer.writeUInt16LE(file.flags ?? 0, 8);
				buffer.writeUInt16LE(method, 10);
				buffer.writeUInt32LE(crc, 16);
				buffer.writeUInt32LE(zip64 ? MARKER : compressed.length, 20);
				buffer.writeUInt32LE(zip64 ? MARKER : size, 24);
				buffer.writeUInt16LE(name.length, 28);
				buffer.writeUInt16LE(centralExtra.length, 30);
				const mode = file.mode ?? (file.name.endsWith('/') ? 0o40755 : 0o100644);
				buffer.writeUInt32LE((mode << 16) >>> 0, 38);
				buffer.writeUInt32LE(zip64 ? MARKER : offset, 42);
			}),
			name,
			centralExtra
		);
		const entry = Buffer.concat([local, name, localExtra, compressed]);
		parts.push(entry);
		offset += entry.length;
	}
	const directory = Buffer.concat(central);
	const directoryOffset = offset;
	const zip64End = zip64
		? header(56, (buffer) => {
				buffer.writeUInt32LE(0x06064b50, 0);
				buffer.writeBigUInt64LE(44n, 4);
				buffer.writeUInt16LE(45, 12);
				buffer.writeUInt16LE(45, 14);
				buffer.writeBigUInt64LE(BigInt(files.length), 24);
				buffer.writeBigUInt64LE(BigInt(files.length), 32);
				buffer.writeBigUInt64LE(BigInt(directory.length), 40);
				buffer.writeBigUInt64LE(BigInt(directoryOffset), 48);
			})
		: Buffer.alloc(0);
	const locator = zip64
		? header(20, (buffer) => {
				buffer.writeUInt32LE(0x07064b50, 0);
				buffer.writeBigUInt64LE(BigInt(directoryOffset + directory.length), 8);
				buffer.writeUInt32LE(1, 16);
			})
		: Buffer.alloc(0);
	const commentBytes = Buffer.from(comment);
	const end = header(22, (buffer) => {
		buffer.writeUInt32LE(0x06054b50, 0);
		buffer.writeUInt16LE(zip64 ? 0xffff : files.length, 8);
		buffer.writeUInt16LE(zip64 ? 0xffff : files.length, 10);
		buffer.writeUInt32LE(zip64 ? MARKER : directory.length, 12);
		buffer.writeUInt32LE(zip64 ? MARKER : directoryOffset, 16);
		buffer.writeUInt16LE(commentBytes.length, 20);
	});
	return Buffer.concat([...parts, directory, zip64End, locator, end, commentBytes]);
}
