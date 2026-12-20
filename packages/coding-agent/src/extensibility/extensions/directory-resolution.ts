import * as fs from "node:fs";
import * as path from "node:path";
import { hasFsCode, isEacces, isEnoent, isRecord } from "@oh-my-pi/pi-utils";

/** Resolved extension entry file paired with optional package manifest metadata. */
export interface ExtensionDirectoryEntry {
	/** Resolved absolute path to the extension entry file. */
	path: string;
	/** Package display name from a declared manifest (`omp.name` / `pi.name`, else `package.json` `name`). */
	packageName?: string;
	/** Optional description from a declared manifest (`omp.description` / `pi.description`). */
	description?: string;
	/** Number of extension files resolved from the owning package manifest. */
	packageEntryCount?: number;
}

/** Selected extension files and whether a manifest suppresses convention fallback. */
export interface ExtensionDirectoryResolution {
	/** Whether package.json declares a non-empty omp/pi extensions array. */
	declared: boolean;
	/** Existing files selected by the authoritative manifest or directory conventions. */
	files: string[];
	/** Per-file metadata preserving declared package manifest names and descriptions. */
	entries?: ExtensionDirectoryEntry[];
}

/** Source-specific suffix, ordering, and error policies for extension discovery. */
export interface ExtensionDirectoryResolutionOptions {
	/** Ordered index filenames accepted for convention-based directory resolution. */
	indexNames: readonly string[];
	/** Selects direct child files during a one-level scan. */
	isScanFile(name: string): boolean;
	/** Preserve callers whose public ordering requires a sorted directory scan. */
	sortChildren?: boolean;
	/** Preserve callers that surface unexpected stat failures instead of skipping them. */
	throwUnexpectedStatErrors?: boolean;
	/** Receives malformed/unreadable manifest and directory scan diagnostics. */
	onReadError?: (filePath: string, error: unknown) => void;
}

function isUnavailable(error: unknown): boolean {
	return isEnoent(error) || isEacces(error) || hasFsCode(error, "EPERM") || hasFsCode(error, "ENOTDIR");
}

/** Select the first loadable index file using the caller's suffix and error policy. */
export function findExtensionDirectoryIndex(
	dir: string,
	indexNames: readonly string[],
	options: { throwUnexpectedStatErrors?: boolean } = {},
): string | null {
	for (const name of indexNames) {
		const candidate = path.join(dir, name);
		try {
			if (fs.statSync(candidate).isFile()) return candidate;
		} catch (error) {
			if (options.throwUnexpectedStatErrors && !isUnavailable(error)) throw error;
		}
	}
	return null;
}

function readDeclaredManifestEntries(
	dir: string,
	options: ExtensionDirectoryResolutionOptions,
): ExtensionDirectoryResolution {
	const packageJsonPath = path.join(dir, "package.json");
	let raw: string;
	try {
		raw = fs.readFileSync(packageJsonPath, "utf8");
	} catch (error) {
		if (!isUnavailable(error)) options.onReadError?.(packageJsonPath, error);
		return { declared: false, files: [] };
	}

	let pkg: unknown;
	try {
		pkg = JSON.parse(raw);
	} catch (error) {
		options.onReadError?.(packageJsonPath, error);
		return { declared: false, files: [] };
	}

	const manifest = isRecord(pkg) ? (pkg.omp ?? pkg.pi) : undefined;
	const entries = isRecord(manifest) ? manifest.extensions : undefined;
	if (!Array.isArray(entries) || entries.length === 0) {
		return { declared: false, files: [], entries: [] };
	}

	const manifestName = isRecord(manifest) && typeof manifest.name === "string" ? manifest.name.trim() : "";
	const pkgName = isRecord(pkg) && typeof pkg.name === "string" ? pkg.name.trim() : "";
	const packageName = manifestName || pkgName || undefined;
	const manifestDesc =
		isRecord(manifest) && typeof manifest.description === "string" ? manifest.description.trim() : "";
	const description = manifestDesc || undefined;

	const files: string[] = [];
	for (const entry of entries) {
		if (typeof entry !== "string") continue;
		const candidate = path.resolve(dir, entry);
		let stats: fs.Stats;
		try {
			stats = fs.statSync(candidate);
		} catch (error) {
			if (options.throwUnexpectedStatErrors && !isUnavailable(error)) throw error;
			continue;
		}
		if (stats.isDirectory()) {
			const index = findExtensionDirectoryIndex(candidate, options.indexNames, options);
			if (index) files.push(index);
		} else {
			// Manifest paths are explicit, so they are not restricted by scan suffix policy.
			files.push(candidate);
		}
	}
	const packageEntryCount = files.length;
	return {
		declared: true,
		files,
		entries: files.map(file => ({
			path: file,
			...(packageName ? { packageName } : {}),
			...(description ? { description } : {}),
			packageEntryCount,
		})),
	};
}

/**
 * Resolve an extension directory using manifest, index, then one-level scan
 * precedence. A declared manifest is authoritative even when none of its
 * entries resolve, so convention fallback never hides stale or missing entries.
 */
export function resolveExtensionDirectory(
	dir: string,
	options: ExtensionDirectoryResolutionOptions,
): ExtensionDirectoryResolution {
	const manifest = readDeclaredManifestEntries(dir, options);
	if (manifest.declared) return manifest;

	const directIndex = findExtensionDirectoryIndex(dir, options.indexNames, options);
	if (directIndex) return { declared: false, files: [directIndex], entries: [{ path: directIndex }] };

	let children: string[];
	try {
		children = fs.readdirSync(dir);
	} catch (error) {
		if (!isUnavailable(error)) options.onReadError?.(dir, error);
		return { declared: false, files: [], entries: [] };
	}
	if (options.sortChildren) children.sort();

	const files: string[] = [];
	const resolvedEntries: ExtensionDirectoryEntry[] = [];
	for (const child of children) {
		const childPath = path.join(dir, child);
		let stats: fs.Stats;
		try {
			// stat follows symlinks, preserving configured and installed package behavior.
			stats = fs.statSync(childPath);
		} catch (error) {
			if (options.throwUnexpectedStatErrors && !isUnavailable(error)) throw error;
			continue;
		}
		if (stats.isDirectory()) {
			const childManifest = readDeclaredManifestEntries(childPath, options);
			if (childManifest.declared) {
				files.push(...childManifest.files);
				resolvedEntries.push(...(childManifest.entries ?? childManifest.files.map(file => ({ path: file }))));
				continue;
			}
			const index = findExtensionDirectoryIndex(childPath, options.indexNames, options);
			if (index) {
				files.push(index);
				resolvedEntries.push({ path: index });
			}
		} else if (options.isScanFile(child)) {
			files.push(childPath);
			resolvedEntries.push({ path: childPath });
		}
	}
	return { declared: false, files, entries: resolvedEntries };
}
