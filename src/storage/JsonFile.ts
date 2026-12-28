import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import {ArchiveLock, ensurePrivateDirectory, syncDirectory} from "../server/ArchiveLock.js";

/** Small local settings files. The caller owns the schema and the missing-file default. */
export class JsonFile<T> {
    constructor(
        readonly file: string,
        private readonly label: string,
        private readonly decode: (value: unknown) => T,
        private readonly absentValue: () => T,
        /** Snapshot files are size-bounded and published by rename instead of updating links in place. */
        private readonly snapshot?: {maxBytes: number},
    ) {}

    load(): T {
        let bytes: Buffer;
        try {
            bytes = this.read();
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return this.absentValue();
            throw new Error(`Unable to read ${this.label} from ${this.file}.`, {cause: error});
        }
        try {
            if (this.snapshot && bytes.length > this.snapshot.maxBytes) throw new Error("File too large.");
            const text = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
            return this.decode(JSON.parse(text));
        } catch (error) {
            throw new Error(`Invalid ${this.label} in ${this.file}.`, {cause: error});
        }
    }

    /** Pass the displayed snapshot for catalogs: never keep a lock while the editor is open. */
    save(value: T, expected?: T): void {
        if (expected === undefined) {
            // Catalog locks already check their directory. An unlocked snapshot must do so before rename.
            if (this.snapshot) ensurePrivateDirectory(path.dirname(this.file));
            return this.write(value);
        }
        this.withLock(() => {
            if (!isDeepStrictEqual(this.load(), expected)) throw new Error(`The ${this.label} changed. Review it and retry.`);
            this.write(value);
        });
    }

    withLock<R>(operation: () => R): R {
        const {dir, name} = path.parse(this.file);
        const lock = new ArchiveLock(path.join(dir, `${name}.lock`));
        if (!lock.acquire(250)) throw new Error(`The ${this.label} is busy. Try again.`);
        try {
            return operation();
        } finally {
            lock.release();
        }
    }

    private read(): Buffer {
        // Ordinary defaults may be linked. Catalogs are replaced by name, never through links.
        if (!this.snapshot) return fs.readFileSync(this.file);
        const fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
        try {
            if (!fs.fstatSync(fd).isFile()) throw new Error("Expected a regular file.");
            const bytes = Buffer.allocUnsafe(this.snapshot.maxBytes + 1);
            let length = 0;
            while (length < bytes.length) {
                const read = fs.readSync(fd, bytes, length, bytes.length - length, null);
                if (!read) break;
                length += read;
            }
            return bytes.subarray(0, length);
        } finally {
            fs.closeSync(fd);
        }
    }

    private write(value: T): void {
        const json = this.snapshot ? JSON.stringify(value) : `${JSON.stringify(value, null, 2)}\n`;
        if (this.snapshot && Buffer.byteLength(json) > this.snapshot.maxBytes) throw new Error(`The ${this.label} is too large.`);
        const directory = path.dirname(this.file);
        if (!this.snapshot) fs.mkdirSync(directory, {recursive: true, mode: 0o700});
        const temporary = this.snapshot ? `${this.file}.${randomUUID()}.tmp` : undefined;
        try {
            fs.writeFileSync(temporary ?? this.file, json, {mode: 0o600, flag: temporary ? "wx" : "w", flush: true});
            if (temporary) {
                fs.renameSync(temporary, this.file);
                syncDirectory(directory);
            }
        } catch (error) {
            if (temporary) fs.rmSync(temporary, {force: true});
            throw new Error(`Unable to save ${this.label} to ${this.file}.`, {cause: error});
        }
    }
}
