import { afterEach, describe, expect, it, vi } from "bun:test";
import { installRelayEvents, nameDownload, nameOwnDownload, setDownloadNaming } from "../extension/worker/relay-events";

type DeterminingListener = (
	item: chrome.downloads.DownloadItem,
	suggest: (suggestion?: chrome.downloads.FilenameSuggestion) => void,
) => boolean | undefined;

describe("relay-events download filename listener (#23116)", () => {
	const originalChrome = globalThis.chrome;

	function installMockChrome() {
		const listeners = new Set<DeterminingListener>();
		const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
		(globalThis as unknown as { chrome: unknown }).chrome = {
			runtime: { id: "omp-ext-id" },
			downloads: {
				onCreated: noopEvent(),
				onChanged: noopEvent(),
				onDeterminingFilename: {
					addListener: vi.fn((fn: DeterminingListener) => listeners.add(fn)),
					removeListener: vi.fn((fn: DeterminingListener) => listeners.delete(fn)),
				},
			},
			debugger: { onEvent: noopEvent(), onDetach: noopEvent() },
			tabs: { onCreated: noopEvent(), onUpdated: noopEvent(), onActivated: noopEvent(), onRemoved: noopEvent() },
			tabGroups: { onCreated: noopEvent(), onUpdated: noopEvent(), onRemoved: noopEvent() },
		};
		return listeners;
	}

	afterEach(() => {
		setDownloadNaming(false);
		(globalThis as unknown as { chrome: unknown }).chrome = originalChrome;
	});

	it("does not register onDeterminingFilename at startup and attaches it only while naming or exporting", () => {
		const listeners = installMockChrome();
		installRelayEvents();
		expect(listeners.size).toBe(0);

		// Enabling download naming attaches the listener; naming + disabling detaches it.
		setDownloadNaming(true);
		expect(listeners.size).toBe(1);
		const listener = [...listeners][0]!;
		const suggest = vi.fn();
		const asyncResult = listener(
			{ id: 42, url: "https://example.com/report.pdf", filename: "report.pdf", byExtensionId: undefined } as any,
			suggest,
		);
		expect(asyncResult).toBe(true);
		nameDownload(42, "custom.pdf");
		expect(suggest).toHaveBeenCalledWith({ filename: "custom.pdf", conflictAction: "overwrite" });
		setDownloadNaming(false);
		expect(listeners.size).toBe(0);

		// Naming the extension's own GIF export attaches the listener and detaches once consumed.
		nameOwnDownload("blob:omp-gif", "omp-run.gif");
		expect(listeners.size).toBe(1);
		const ownSuggest = vi.fn();
		const ownListener = [...listeners][0]!;
		ownListener({ id: 43, url: "blob:omp-gif", filename: "blob", byExtensionId: "omp-ext-id" } as any, ownSuggest);
		expect(ownSuggest).toHaveBeenCalledWith({ filename: "omp-run.gif" });
		expect(listeners.size).toBe(0);
	});
});
